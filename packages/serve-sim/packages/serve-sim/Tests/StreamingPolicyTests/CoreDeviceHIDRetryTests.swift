import Testing

@testable import StreamingPolicy

@Suite("CoreDeviceHIDRetry")
struct CoreDeviceHIDRetryTests {
    @Test("retries back off and then keep the longest delay")
    func backoff() {
        var retry = CoreDeviceHIDRetry()
        var delays: [Duration] = []
        for _ in 0..<8 {
            delays.append(retry.nextDelay)
            retry.recordFailure()
        }
        #expect(delays.first == .seconds(1))
        #expect(zip(delays, delays.dropFirst()).allSatisfy { $0 <= $1 })
        #expect(delays.suffix(3).allSatisfy { $0 == .seconds(30) })
    }
}

@Suite("CoreDeviceHIDAdoption")
struct CoreDeviceHIDAdoptionTests {
    @Test("input moves to CoreDevice only when no touch, scroll, or legacy key is in progress")
    func adoptionWaitsForIdleInput() {
        #expect(CoreDeviceHIDAdoption.canAdopt(
            touchActive: false, multiTouchActive: false, scrollActive: false, heldLegacyKeys: 0))
        #expect(!CoreDeviceHIDAdoption.canAdopt(
            touchActive: true, multiTouchActive: false, scrollActive: false, heldLegacyKeys: 0))
        #expect(!CoreDeviceHIDAdoption.canAdopt(
            touchActive: false, multiTouchActive: true, scrollActive: false, heldLegacyKeys: 0))
        #expect(!CoreDeviceHIDAdoption.canAdopt(
            touchActive: false, multiTouchActive: false, scrollActive: true, heldLegacyKeys: 0))
        #expect(!CoreDeviceHIDAdoption.canAdopt(
            touchActive: false, multiTouchActive: false, scrollActive: false, heldLegacyKeys: 1))
    }
}
