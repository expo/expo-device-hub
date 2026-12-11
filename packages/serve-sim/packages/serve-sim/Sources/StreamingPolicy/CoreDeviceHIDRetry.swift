/// Backoff for looking up CoreDevice HID again after setup fell back to legacy input.
///
/// The lookup can fail while CoreDevice is still starting after boot. No lookup
/// starts more than 10 minutes after the first fallback, a chosen bound: a runtime
/// whose devices never provide the capability should not be polled for the whole session.
public struct CoreDeviceHIDRetry: Sendable {
    public static let delays: [Duration] = [
        .seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(15), .seconds(30),
    ]
    public static let budget: Duration = .seconds(600)

    private var failures = 0

    public init() {}

    /// The wait before the next lookup, or nil when that lookup would start after the
    /// budget. `elapsed` is the wall time since the retry began, lookups included.
    /// The last delay repeats.
    public func nextDelay(after elapsed: Duration) -> Duration? {
        let delay = Self.delays[min(failures, Self.delays.count - 1)]
        return elapsed + delay <= Self.budget ? delay : nil
    }

    public mutating func recordFailure() { failures += 1 }
}

/// Holds CoreDevice HID found after a legacy fallback until input can move to it.
///
/// Each touch, scroll drag, and key press that began on legacy input must also end
/// there, so the services are handed over only when none is in progress.
public struct CoreDeviceHIDHandoff<Services> {
    private var pending: Services?

    public init() {}

    public var hasPending: Bool { pending != nil }

    public mutating func offer(_ services: Services) { pending = services }

    public mutating func cancel() { pending = nil }

    /// The pending services when input is idle; each offer is handed over once.
    public mutating func take(
        touchActive: Bool, multiTouchActive: Bool, scrollActive: Bool, heldLegacyKeys: Int
    ) -> Services? {
        guard !touchActive, !multiTouchActive, !scrollActive, heldLegacyKeys == 0 else { return nil }
        defer { pending = nil }
        return pending
    }
}
