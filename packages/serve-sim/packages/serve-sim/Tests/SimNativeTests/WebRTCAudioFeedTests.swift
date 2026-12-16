import XCTest
@testable import SimNative

final class WebRTCAudioFeedTests: XCTestCase {
    func testEachObserverKeepsItsOwnSubscription() {
        let feed = WebRTCAudioFeed()
        let first = CountLog()
        let second = CountLog()
        let firstID = feed.addPeerObserver { first.append($0) }
        _ = feed.addPeerObserver { second.append($0) }
        feed.reportPeers(1)
        feed.removePeerObserver(firstID!)
        feed.reportPeers(2)
        XCTAssertEqual(first.values, [0, 1])
        XCTAssertEqual(second.values, [0, 1, 2])
    }

    func testClosingWaitsForEachDeliveryAndRefusesNewObservers() async {
        let feed = WebRTCAudioFeed()
        let detached = CountLog()
        _ = feed.addPeerObserver({ _ in }, onDetach: { detached.append(1) })
        _ = feed.addPeerObserver({ _ in }, onDetach: { detached.append(2) })
        await feed.closePeerObservers()
        XCTAssertEqual(detached.values.sorted(), [1, 2])
        XCTAssertNil(feed.addPeerObserver { _ in })
    }
}

private final class CountLog: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [Int] = []

    func append(_ value: Int) { lock.withLock { stored.append(value) } }
    var values: [Int] { lock.withLock { stored } }
}
