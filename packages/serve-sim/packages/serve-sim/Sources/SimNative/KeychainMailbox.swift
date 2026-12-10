import Darwin
import Foundation

/// Opens the app-owned directories relative to their parents. Validating a pathname before
/// using it would let the app replace a checked directory between the two operations.
enum KeychainMailboxIO {
    static let maxBytes = 1024 * 1024

    private static let maxOrder: Int64 = 999_999_999_999_999
    private static let staleAfterMs = 3_600_000.0

    private static let nonce = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"
    private static let requestName = "[0-9]{15}-" + nonce + #"\.json"#
    private static let pendingRequest = try! NSRegularExpression(
        pattern: "^" + requestName + "$"
    )
    private static let requestEntry = try! NSRegularExpression(
        pattern: "^(?:" + requestName + #"(?:\.[0-9]+\.claimed)?|\."# + requestName + #"\.pending)$"#
    )
    private static let responseEntry = try! NSRegularExpression(
        pattern: "^(?:" + nonce + #"\.json|\."# + nonce + #"\.[0-9]+\.pending)$"#
    )
    private static let validNonce = try! NSRegularExpression(pattern: "^" + nonce + "$")

    enum Failure: Error, CustomStringConvertible {
        case unsafeDirectory, unsafeLock, unreadableAnswer, invalidFilename, requestTooLarge, invalidOrder, startupWindowMissed

        var description: String {
            switch self {
            case .unsafeDirectory:
                return "The app's Keychain mailbox must use real directories owned by this user."
            case .unsafeLock:
                return "The Keychain lock must be a private file owned by this user."
            case .unreadableAnswer:
                return "The app sent an unreadable keychain answer. Update serve-sim and restart the app."
            case .invalidFilename:
                return "Invalid Keychain mailbox filename."
            case .invalidOrder:
                return "The keychain mailbox has an invalid request order."
            case .requestTooLarge:
                return "Keychain request exceeds 1 MiB. Send fewer or smaller items."
            case .startupWindowMissed:
                return "The app started before the queued Keychain write could be delivered ahead of its first read. Retry with the app open or use --relaunch."
            }
        }
    }

    /// Serializes startup deadline/cancellation updates against the final `renameat`.
    final class PublishGate: @unchecked Sendable {
        private let lock = NSLock()
        private var deadline: Double?
        private var cancelled = false
        private var published = false

        private func combinedDeadline(_ fallbackDeadline: Double?) -> Double? {
            switch (deadline, fallbackDeadline) {
            case let (.some(a), .some(b)): return min(a, b)
            case let (.some(a), .none): return a
            case let (.none, .some(b)): return b
            case (.none, .none): return nil
            }
        }

        func setDeadline(_ value: Double) {
            lock.lock()
            defer { lock.unlock() }
            deadline = deadline.map { min($0, value) } ?? value
        }

        func cancel() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if published { return true }
            cancelled = true
            return false
        }

        func checkBeforeWork(_ fallbackDeadline: Double?) throws {
            let (isCancelled, cutoff): (Bool, Double?) = {
                lock.lock()
                defer { lock.unlock() }
                return (cancelled, combinedDeadline(fallbackDeadline))
            }()
            if isCancelled { throw Failure.startupWindowMissed }
            if let cutoff, Date().timeIntervalSince1970 * 1000 >= cutoff {
                throw Failure.startupWindowMissed
            }
        }

        func commitRename(_ fallbackDeadline: Double?, rename: () throws -> Void) throws {
            lock.lock()
            defer { lock.unlock() }
            if cancelled { throw Failure.startupWindowMissed }
            if let cutoff = combinedDeadline(fallbackDeadline),
               Date().timeIntervalSince1970 * 1000 >= cutoff {
                throw Failure.startupWindowMissed
            }
            try rename()
            published = true
        }
    }

    // Keep the lock file in place. Removing it could make two writers lock different inodes.
    static func tryLock(_ path: String) throws -> Int32? {
        let fd = open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw posixError() }
        var info = stat()
        if fstat(fd, &info) != 0 || !regular(info) || info.st_nlink != 1 || (info.st_mode & 0o777) != 0o600 {
            close(fd)
            throw Failure.unsafeLock
        }
        if flock(fd, LOCK_EX | LOCK_NB) == 0 { return fd }
        let error = posixError()
        close(fd)
        if error.code == .EWOULDBLOCK { return nil }
        throw error
    }

    static func publish(
        _ container: String,
        nonce: String,
        body: String,
        now: Double,
        deadline: Double? = nil,
        gate: PublishGate? = nil
    ) throws -> String {
        if let gate {
            try gate.checkBeforeWork(deadline)
        } else if let deadline, Date().timeIntervalSince1970 * 1000 >= deadline {
            throw Failure.startupWindowMissed
        }
        guard matches(validNonce, nonce) else { throw Failure.invalidFilename }
        let data = Data(body.utf8)
        guard data.count <= maxBytes else { throw Failure.requestTooLarge }
        return try withMailbox(container, create: true) { mailbox in
            _ = try withChild(mailbox, "responses", create: true) { replies in
                try scan(replies, names: responseEntry, cutoff: now - staleAfterMs)
            }
            return try withChild(mailbox, "requests", create: true) { requests in
                let latest = try scan(requests, names: requestEntry, cutoff: now - staleAfterMs)
                guard let clock = Int64(exactly: now), clock >= 0,
                      clock <= maxOrder, latest < maxOrder else { throw Failure.invalidOrder }
                let order = max(clock, latest + 1)
                let name = String(format: "%015lld", order) + "-" + nonce + ".json"
                let pending = "." + name + ".pending"
                let fd = openat(requests, pending, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
                guard fd >= 0 else { throw posixError() }
                defer {
                    close(fd)
                    unlinkat(requests, pending, 0)
                }
                try data.withUnsafeBytes { buffer in
                    var written = 0
                    while written < buffer.count {
                        let count = Darwin.write(fd, buffer.baseAddress!.advanced(by: written), buffer.count - written)
                        if count < 0 && errno == EINTR { continue }
                        guard count > 0 else { throw posixError() }
                        written += count
                    }
                }
                if let gate {
                    try gate.commitRename(deadline) {
                        guard renameat(requests, pending, requests, name) == 0 else { throw posixError() }
                    }
                } else {
                    if let deadline, Date().timeIntervalSince1970 * 1000 >= deadline {
                        throw Failure.startupWindowMissed
                    }
                    guard renameat(requests, pending, requests, name) == 0 else { throw posixError() }
                }
                return name
            }
        }
    }

    static func read(_ container: String, nonce: String) throws -> String? {
        guard matches(validNonce, nonce) else { throw Failure.invalidFilename }
        let name = nonce + ".json"
        do {
            return try withMailbox(container, create: false) { mailbox in
                try withChild(mailbox, "responses", create: false) { replies in
                    let fd = openat(replies, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
                    if fd < 0 {
                        if errno == ENOENT { return nil }
                        throw Failure.unreadableAnswer
                    }
                    defer {
                        close(fd)
                        unlinkat(replies, name, 0)
                    }
                    var info = stat()
                    guard fstat(fd, &info) == 0, regular(info), info.st_nlink == 1,
                          info.st_size >= 0, info.st_size <= maxBytes else {
                        throw Failure.unreadableAnswer
                    }
                    var data = Data(count: Int(info.st_size) + 1)
                    let count = try data.withUnsafeMutableBytes { buffer in
                        var received = 0
                        while received < buffer.count {
                            let size = Darwin.read(fd, buffer.baseAddress!.advanced(by: received), buffer.count - received)
                            if size < 0 && errno == EINTR { continue }
                            guard size >= 0 else { throw Failure.unreadableAnswer }
                            if size == 0 { break }
                            received += size
                        }
                        return received
                    }
                    guard count == info.st_size else { throw Failure.unreadableAnswer }
                    return String(decoding: data.prefix(count), as: UTF8.self)
                }
            }
        } catch let error as POSIXError where error.code == .ENOENT {
            // The app may have cleared tmp. A later poll can read from the replacement mailbox.
            return nil
        }
    }

    /// Returns true if an unclaimed request was removed.
    static func withdraw(_ container: String, name: String) throws -> Bool {
        guard matches(pendingRequest, name) else { throw Failure.invalidFilename }
        do {
            return try withMailbox(container, create: false) { mailbox in
                try withChild(mailbox, "requests", create: false) { requests in
                    if unlinkat(requests, name, 0) == 0 { return true }
                    if errno == ENOENT { return false }
                    throw posixError()
                }
            }
        } catch let error as POSIXError where error.code == .ENOENT {
            return false
        }
    }

    private static func withMailbox<T>(_ root: String, create: Bool, _ use: (Int32) throws -> T) throws -> T {
        let fd = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw directoryError() }
        defer { close(fd) }
        try checkDirectory(fd)
        return try withChild(fd, "tmp", create: create) { temp in
            try withChild(temp, "serve-sim-keychain", create: create, use)
        }
    }

    private static func withChild<T>(
        _ parent: Int32, _ name: String, create: Bool, _ use: (Int32) throws -> T
    ) throws -> T {
        if create, mkdirat(parent, name, 0o700) != 0, errno != EEXIST { throw directoryError() }
        let fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw directoryError() }
        defer { close(fd) }
        try checkDirectory(fd)
        return try use(fd)
    }

    private static func checkDirectory(_ fd: Int32) throws {
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == getuid() else { throw Failure.unsafeDirectory }
    }

    @discardableResult
    private static func scan(_ fd: Int32, names: NSRegularExpression, cutoff: Double) throws -> Int64 {
        let copy = dup(fd)
        guard copy >= 0 else { throw posixError() }
        guard let directory = fdopendir(copy) else {
            let error = posixError()
            close(copy)
            throw error
        }
        defer { closedir(directory) }
        var latest: Int64 = 0
        while let entry = readdir(directory) {
            let name = withUnsafePointer(to: &entry.pointee.d_name) {
                $0.withMemoryRebound(to: CChar.self, capacity: Int(MAXNAMLEN) + 1) { String(cString: $0) }
            }
            guard matches(names, name) else { continue }
            var info = stat()
            guard fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0, regular(info) else { continue }
            let modified = Double(info.st_mtimespec.tv_sec) * 1000 + Double(info.st_mtimespec.tv_nsec) / 1_000_000
            if modified < cutoff {
                unlinkat(fd, name, 0)
            } else if matches(pendingRequest, name), let order = Int64(name.prefix(15)) {
                latest = max(latest, order)
            }
        }
        return latest
    }

    private static func matches(_ expression: NSRegularExpression, _ name: String) -> Bool {
        let range = NSRange(name.startIndex..<name.endIndex, in: name)
        return expression.firstMatch(in: name, range: range)?.range == range
    }

    private static func regular(_ info: stat) -> Bool {
        (info.st_mode & S_IFMT) == S_IFREG && info.st_uid == getuid()
    }

    private static func directoryError() -> Error {
        if errno == ELOOP || errno == ENOTDIR { return Failure.unsafeDirectory }
        return posixError()
    }

    private static func posixError() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}
