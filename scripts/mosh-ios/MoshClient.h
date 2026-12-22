#ifndef MOSH_CLIENT_H
#define MOSH_CLIENT_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    MOSH_STATE_RUNNING = 1,
    MOSH_STATE_STOPPED = 2,
    MOSH_STATE_FAILED = 3,
    MOSH_STATE_CONNECTED = 4
};

typedef void (*mosh_output_cb)(void *ctx, const char *bytes, size_t len);
typedef void (*mosh_state_cb)(void *ctx, int state, const char *message);

/* Callbacks run on background threads. Copy bytes before returning.
   Serialize calls for each handle; do not stop a handle from its callbacks. */
void *mosh_client_start(const char *host, const char *port, const char *key,
                        int cols, int rows, mosh_output_cb output,
                        mosh_state_cb state, void *ctx);

/* Return zero on success, or -1 for invalid input or a closed/full channel. */
int mosh_client_input(void *client, const char *bytes, size_t len);
int mosh_client_resize(void *client, int cols, int rows);

/* Consumes the handle, joins both workers, and prevents further callbacks.
   A null handle is allowed. A consumed handle must not be reused. */
void mosh_client_stop(void *client);

#ifdef __cplusplus
}
#endif

#endif
