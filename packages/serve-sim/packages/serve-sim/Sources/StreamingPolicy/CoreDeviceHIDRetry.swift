/// Backoff for looking up CoreDevice HID again after setup fell back to legacy input.
///
/// Retries continue for the injector's lifetime: legacy input stops reaching
/// UIKit whenever CoreDevice takes guest HID ownership, which can happen at any
/// time during a session. The last delay repeats.
public struct CoreDeviceHIDRetry: Sendable {
    public static let delays: [Duration] = [
        .seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(15), .seconds(30),
    ]

    private var failures = 0

    public init() {}

    public var nextDelay: Duration { Self.delays[min(failures, Self.delays.count - 1)] }

    public mutating func recordFailure() { failures += 1 }
}

/// When CoreDevice HID found after a legacy fallback may replace legacy input.
///
/// Each touch, scroll drag, and key press that began on legacy input must also end
/// there, so the switch waits until none is in progress.
public enum CoreDeviceHIDAdoption {
    public static func canAdopt(
        touchActive: Bool, multiTouchActive: Bool, scrollActive: Bool, heldLegacyKeys: Int
    ) -> Bool {
        !touchActive && !multiTouchActive && !scrollActive && heldLegacyKeys == 0
    }
}
