#include "MoshClient.h"
#include "MoshControl.h"
#include "stmclient.h"

#include <atomic>
#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <locale.h>
#include <memory>
#include <stdexcept>
#include <string>
#include <sys/socket.h>
#include <thread>
#include <unistd.h>
#include <xlocale.h>

namespace {
bool valid_size(int cols, int rows) {
    return cols > 0 && cols <= 500 && rows > 0 && rows <= 500;
}

class TestCLocale {
    locale_t value = nullptr;
    locale_t previous = nullptr;
public:
    TestCLocale() {
        // The test switch selects C for this thread without changing the App locale.
        const char *enabled = std::getenv("STEWARD_MOSH_TEST_C_LOCALE");
        if (!enabled || std::strcmp(enabled, "1") != 0) return;
        value = newlocale(LC_CTYPE_MASK, "C", nullptr);
        if (!value) throw std::runtime_error("Unable to create test C locale");
        previous = uselocale(value);
        if (!previous) {
            freelocale(value);
            value = nullptr;
            throw std::runtime_error("Unable to select test C locale");
        }
    }
    ~TestCLocale() {
        if (value) {
            uselocale(previous);
            freelocale(value);
        }
    }
};

struct Client {
    int input[2] = {-1, -1};
    int output[2] = {-1, -1};
    int control[2] = {-1, -1};
    std::string host, port, key;
    int cols, rows;
    mosh_output_cb on_output;
    mosh_state_cb on_state;
    void *context;
    std::atomic<bool> stopping{false};
    std::atomic<bool> failed{false};
    std::thread engine, reader;

    ~Client() {
        for (int *pair : {input, output, control}) {
            for (int i = 0; i < 2; ++i) {
                if (pair[i] >= 0) close(pair[i]);
            }
        }
    }

    void read_output() {
        if (!stopping.load() && on_state) {
            on_state(context, MOSH_STATE_RUNNING, "Mosh client started");
        }
        char buffer[16384];
        while (!stopping.load()) {
            ssize_t count = recv(output[0], buffer, sizeof buffer, 0);
            if (count < 0 && errno == EINTR) continue;
            if (count <= 0) break;
            if (!stopping.load() && on_output) {
                on_output(context, buffer, static_cast<size_t>(count));
            }
        }
        if (!stopping.load() && on_state) {
            if (failed.load()) {
                on_state(context, MOSH_STATE_FAILED, "Mosh client failed");
            } else {
                on_state(context, MOSH_STATE_STOPPED, "Mosh client stopped");
            }
        }
    }

    void run() {
        try {
            TestCLocale locale;
            STMClient session(host.c_str(), port.c_str(), key.c_str(),
                              input[1], output[1], control[1], cols, rows, stopping);
            session.on_connected = [this] {
                if (!stopping.load() && on_state) {
                    on_state(context, MOSH_STATE_CONNECTED, "Mosh server connected");
                }
            };
            session.init();
            if (!session.main() && !stopping.load()) failed.store(true);
            session.shutdown();
        } catch (...) {
            failed.store(true);
        }
        shutdown(input[1], SHUT_RD);
        shutdown(output[1], SHUT_WR);
    }

    void stop() {
        stopping.store(true);
        shutdown(input[0], SHUT_WR);
        shutdown(output[0], SHUT_RD);
        MoshControl command = {MoshControl::Stop, 0, 0};
        send(control[0], &command, sizeof command, MSG_DONTWAIT);
        if (engine.joinable()) engine.join();
        if (reader.joinable()) reader.join();
    }
};

bool open_pair(int type, int pair[2]) {
    if (socketpair(AF_UNIX, type, 0, pair) != 0) return false;
    int enabled = 1;
    for (int i = 0; i < 2; ++i) {
        if (setsockopt(pair[i], SOL_SOCKET, SO_NOSIGPIPE,
                       &enabled, sizeof enabled) != 0) return false;
    }
    return true;
}
}

extern "C" void *mosh_client_start(const char *host, const char *port,
                                   const char *key, int cols, int rows,
                                   mosh_output_cb output, mosh_state_cb state,
                                   void *context) {
    if (!host || !*host || !port || !*port || !key || strlen(key) != 22 ||
        !valid_size(cols, rows)) return nullptr;
    unsigned long service = 0;
    for (const char *c = port; *c; ++c) {
        if (*c < '0' || *c > '9' || service > 6553) return nullptr;
        service = service * 10 + static_cast<unsigned>(*c - '0');
    }
    if (service == 0 || service > 65535) return nullptr;

    std::unique_ptr<Client> client;
    try {
        client.reset(new Client());
        client->host = host;
        client->port = port;
        client->key = key;
        client->cols = cols;
        client->rows = rows;
        client->on_output = output;
        client->on_state = state;
        client->context = context;
        if (!open_pair(SOCK_STREAM, client->input) ||
            !open_pair(SOCK_STREAM, client->output) ||
            !open_pair(SOCK_DGRAM, client->control)) return nullptr;

        Client *raw = client.get();
        client->reader = std::thread([raw] { raw->read_output(); });
        client->engine = std::thread([raw] { raw->run(); });
        return client.release();
    } catch (...) {
        if (client) client->stop();
        return nullptr;
    }
}

extern "C" int mosh_client_input(void *handle, const char *bytes, size_t len) {
    if (!handle || (!bytes && len != 0)) return -1;
    Client *client = static_cast<Client *>(handle);
    if (client->stopping.load()) return -1;
    size_t offset = 0;
    while (offset < len) {
        ssize_t count = send(client->input[0], bytes + offset, len - offset, 0);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return -1;
        offset += static_cast<size_t>(count);
    }
    return 0;
}

extern "C" int mosh_client_resize(void *handle, int cols, int rows) {
    if (!handle || !valid_size(cols, rows)) return -1;
    Client *client = static_cast<Client *>(handle);
    if (client->stopping.load()) return -1;
    MoshControl command = {MoshControl::Resize, cols, rows};
    return send(client->control[0], &command, sizeof command, MSG_DONTWAIT) ==
           sizeof command ? 0 : -1;
}

extern "C" void mosh_client_stop(void *handle) {
    if (!handle) return;
    Client *client = static_cast<Client *>(handle);
    client->stop();
    delete client;
}
