import Foundation

typealias DeviceStateDelivery = LatestValueDelivery<DeviceStateSnapshot>

/// Delivers values one at a time, in order, and keeps only the latest one while a delivery runs.
final class LatestValueDelivery<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var active = true
    private var pending: Value?
    private var task: Task<Void, Never>?
    private let deliver: @Sendable (Value, LatestValueDelivery<Value>) async -> Void

    init(deliver: @escaping @Sendable (Value, LatestValueDelivery<Value>) async -> Void) {
        self.deliver = deliver
    }

    var isActive: Bool { lock.withLock { active } }

    func submit(_ value: Value) {
        lock.withLock {
            guard active else { return }
            pending = value
            if task == nil { task = Task { await self.drain() } }
        }
    }

    func cancel() -> Task<Void, Never>? {
        let running = lock.withLock {
            active = false
            pending = nil
            return task
        }
        running?.cancel()
        return running
    }

    private func takeNext() -> Value? {
        lock.withLock {
            guard active, let value = pending else { task = nil; return nil }
            pending = nil
            return value
        }
    }

    private func drain() async {
        while let value = takeNext() { await deliver(value, self) }
    }
}
