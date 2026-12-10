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
