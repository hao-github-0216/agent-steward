import Foundation
import Mosh

final class MoshSession {
    enum State: Int32 {
        case running = 1
        case stopped = 2
        case failed = 3
        case connected = 4
    }

    enum SessionError: Error {
        case couldNotStart
    }

    private let lock = NSLock()
    private let callbacks: MoshCallbacks
    private var client: UnsafeMutableRawPointer?

    init(
        host: String,
        port: String,
        key: String,
        cols: Int = 80,
        rows: Int = 24,
        onOutput: @escaping (Data) -> Void,
        onState: @escaping (State, String) -> Void = { _, _ in }
    ) throws {
        callbacks = MoshCallbacks(output: onOutput, state: onState)
        guard let columns = Int32(exactly: cols), let lines = Int32(exactly: rows) else {
            throw SessionError.couldNotStart
        }
        let context = Unmanaged.passUnretained(callbacks).toOpaque()
        client = host.withCString { host in
            port.withCString { port in
                key.withCString { key in
                    mosh_client_start(
                        host, port, key, columns, lines,
                        moshOutputCallback, moshStateCallback, context
                    )
                }
            }
        }
        guard client != nil else {
            callbacks.deactivate()
            throw SessionError.couldNotStart
        }
    }

    @discardableResult
    func send(_ text: String) -> Bool {
        send(Data(text.utf8))
    }

    @discardableResult
    func send(_ bytes: Data) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let client else { return false }
        return bytes.withUnsafeBytes { buffer in
            mosh_client_input(
                client,
                buffer.baseAddress?.assumingMemoryBound(to: CChar.self),
                buffer.count
            ) == 0
        }
    }

    @discardableResult
    func resize(cols: Int, rows: Int) -> Bool {
        guard let columns = Int32(exactly: cols), let lines = Int32(exactly: rows) else {
            return false
        }
        lock.lock()
        defer { lock.unlock() }
        guard let client else { return false }
        return mosh_client_resize(client, columns, lines) == 0
    }

    func stop() {
        callbacks.deactivate()
        lock.lock()
        defer { lock.unlock() }
        guard let handle = client else { return }
        client = nil
        mosh_client_stop(handle)
    }

    deinit {
        stop()
    }
}

private final class MoshCallbacks {
    private let gate = NSRecursiveLock()
    private var active = true
    private let output: (Data) -> Void
    private let state: (MoshSession.State, String) -> Void

    init(
        output: @escaping (Data) -> Void,
        state: @escaping (MoshSession.State, String) -> Void
    ) {
        self.output = output
        self.state = state
    }

    func enqueueOutput(_ bytes: Data) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.gate.lock()
            defer { self.gate.unlock() }
            guard self.active else { return }
            self.output(bytes)
        }
    }

    func enqueueState(_ value: Int32, message: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.gate.lock()
            defer { self.gate.unlock() }
            guard self.active else { return }
            self.state(MoshSession.State(rawValue: value) ?? .failed, message)
        }
    }

    func deactivate() {
        gate.lock()
        active = false
        gate.unlock()
    }
}

private let moshOutputCallback: mosh_output_cb = { context, bytes, length in
    guard let context, let bytes, length > 0 else { return }
    let callbacks = Unmanaged<MoshCallbacks>.fromOpaque(context).takeUnretainedValue()
    callbacks.enqueueOutput(Data(bytes: bytes, count: length))
}

private let moshStateCallback: mosh_state_cb = { context, state, message in
    guard let context else { return }
    let callbacks = Unmanaged<MoshCallbacks>.fromOpaque(context).takeUnretainedValue()
    callbacks.enqueueState(state, message: message.map { String(cString: $0) } ?? "")
}
