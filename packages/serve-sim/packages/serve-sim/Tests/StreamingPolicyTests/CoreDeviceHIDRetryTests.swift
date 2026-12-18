import Testing

@testable import StreamingPolicy

@Suite("CoreDeviceHIDRetry")
struct CoreDeviceHIDRetryTests {
    /// Delays until the budget ends, when each lookup itself takes `lookup`.
    private func schedule(lookup: Duration) -> [Duration] {
        var retry = CoreDeviceHIDRetry()
        var elapsed = Duration.zero
        var delays: [Duration] = []
        while let delay = retry.nextDelay(after: elapsed), delays.count <= 100 {
            delays.append(delay)
            elapsed += delay + lookup
            retry.recordFailure()
        }
        return delays
    }

    @Test("retries back off, keep the longest delay, and stop within the budget")
    func backoff() {
        let delays = schedule(lookup: .zero)
        #expect(delays.prefix(6) == CoreDeviceHIDRetry.delays[...])
        #expect(delays.dropFirst(6).allSatisfy { $0 == .seconds(30) })
        let total = delays.reduce(Duration.zero, +)
        #expect(total <= CoreDeviceHIDRetry.budget)
        #expect(total + .seconds(30) > CoreDeviceHIDRetry.budget)
    }

    @Test("slow lookups count against the budget")
    func slowLookups() {
        // A lookup that waits for CoreDevice readiness on each try can take about 50 s.
        let delays = schedule(lookup: .seconds(50))
        let wall = delays.reduce(Duration.zero, +) + .seconds(50) * (delays.count - 1)
        #expect(wall <= CoreDeviceHIDRetry.budget)
        #expect(delays.count < schedule(lookup: .zero).count)
    }
}

@Suite("CoreDeviceHIDHandoff")
struct CoreDeviceHIDHandoffTests {
    private func take(_ handoff: inout CoreDeviceHIDHandoff<String>, touch: Bool = false,
                      multiTouch: Bool = false, scroll: Bool = false, keys: Int = 0) -> String? {
        handoff.take(touchActive: touch, multiTouchActive: multiTouch,
                     scrollActive: scroll, heldLegacyKeys: keys)
    }

    @Test("nothing is handed over before an offer")
    func noOffer() {
        var handoff = CoreDeviceHIDHandoff<String>()
        #expect(take(&handoff) == nil)
    }

    @Test("an offer while input is idle is handed over once")
    func idleOffer() {
        var handoff = CoreDeviceHIDHandoff<String>()
        handoff.offer("services")
        #expect(take(&handoff) == "services")
        #expect(take(&handoff) == nil)
        #expect(!handoff.hasPending)
    }

    @Test("an offer waits for each touch, scroll, and legacy key in progress to end")
    func busyOffer() {
        for busy in [(true, false, false, 0), (false, true, false, 0),
                     (false, false, true, 0), (false, false, false, 2)] {
            var handoff = CoreDeviceHIDHandoff<String>()
            handoff.offer("services")
            #expect(take(&handoff, touch: busy.0, multiTouch: busy.1,
                         scroll: busy.2, keys: busy.3) == nil)
            #expect(handoff.hasPending)
            #expect(take(&handoff) == "services")
        }
    }

    @Test("a cancelled offer is never handed over")
    func cancelled() {
        var handoff = CoreDeviceHIDHandoff<String>()
        handoff.offer("services")
        handoff.cancel()
        #expect(take(&handoff) == nil)
    }
}
