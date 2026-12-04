import XCTest
@testable import SimNative

final class CoreDeviceVisibilitySetTests: XCTestCase {
    // CoreDevice's allCases getter returns its Array at +1. On current hosts
    // that Array is a static immortal object, so use a heap Array to observe
    // that building the Set consumes the getter's reference.
    func testBuildingTheSetReleasesTheGettersArray() throws {
        weak var backingStorage: AnyObject?
        autoreleasepool {
            let ownedCases: UnsafeRawPointer = {
                let cases = (0..<4).map { $0 * 10 }
                let bits = unsafeBitCast(cases, to: UnsafeRawPointer.self)
                backingStorage = Unmanaged<AnyObject>.fromOpaque(bits).retain().takeUnretainedValue()
                return bits
            }()
            XCTAssertTrue(backingStorage != nil)
            let set = CoreDeviceBridge.visibilitySet(fromOwnedCases: ownedCases, as: Int.self)
            XCTAssertEqual(set as? Set<Int>, [0, 10, 20, 30])
        }
        XCTAssertTrue(backingStorage == nil, "the getter's Array leaked")
    }
}
