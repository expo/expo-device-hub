import Testing

@testable import StreamingPolicy

@Suite("CoreDeviceHIDRetry")
struct CoreDeviceHIDRetryTests {
    @Test("retries back off, keep the longest delay, and stop within the budget")
    func backoff() {
        var retry = CoreDeviceHIDRetry()
        var delays: [Duration] = []
        while let delay = retry.nextDelay {
            delays.append(delay)
            retry.recordFailure()
            if delays.count > 100 { break }
        }
        #expect(delays.prefix(6) == CoreDeviceHIDRetry.delays[...])
        #expect(delays.dropFirst(6).allSatisfy { $0 == .seconds(30) })
        let total = delays.reduce(Duration.zero, +)
        #expect(total <= CoreDeviceHIDRetry.budget)
        #expect(total + .seconds(30) > CoreDeviceHIDRetry.budget)
        #expect(retry.nextDelay == nil)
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
