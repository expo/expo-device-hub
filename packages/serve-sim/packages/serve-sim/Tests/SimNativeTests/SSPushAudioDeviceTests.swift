import AudioToolbox
import XCTest
import WebRTCAudioShim
@testable import SimNative

/// Drives the push device the way libwebrtc does, through its `LKRTCAudioDevice` selectors,
/// with a delegate that records the mono frames it receives.
final class SSPushAudioDeviceTests: XCTestCase {
    func testRefusesPushesUntilRecordingAndAfterStop() {
        let device = SSPushAudioDevice(sampleRate: 48_000)
        let delegate = RecordingDelegate()
        XCTAssertFalse(push(device, [0.5, 0.5]))
        record(device, delegate)
        XCTAssertTrue(push(device, [0.5, 0.5]))
        _ = device.perform(NSSelectorFromString("stopRecording"))
        XCTAssertFalse(push(device, [0.5, 0.5]))
        XCTAssertEqual(delegate.frames, [[16_384]])
    }

    func testDownmixesToMonoClampsAndSilencesNaN() {
        let device = SSPushAudioDevice(sampleRate: 48_000)
        let delegate = RecordingDelegate()
        record(device, delegate)
        XCTAssertTrue(push(device, [0.5, 0.5, 2, 2, -3, -1, .nan, 0]))
        XCTAssertEqual(delegate.frames, [[16_384, 32_767, -32_767, 0]])
    }

    func testRefusesMoreThanOneSecondInOnePush() {
        let device = SSPushAudioDevice(sampleRate: 48_000)
        let delegate = RecordingDelegate()
        record(device, delegate)
        XCTAssertFalse(push(device, [Float](repeating: 0, count: 48_001 * 2)))
        XCTAssertTrue(push(device, [Float](repeating: 0, count: 48_000 * 2)))
        XCTAssertEqual(delegate.frames.map(\.count), [48_000])
    }

    func testStopWaitsForADeliveryInFlight() {
        let device = SSPushAudioDevice(sampleRate: 48_000)
        let delegate = RecordingDelegate()
        let entered = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        delegate.onDeliver = {
            entered.signal()
            release.wait()
        }
        record(device, delegate)
        DispatchQueue.global().async { _ = self.push(device, [0.5, 0.5]) }
        entered.wait()
        let stopped = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            _ = device.perform(NSSelectorFromString("stopRecording"))
            _ = device.perform(NSSelectorFromString("terminateDevice"))
            stopped.signal()
        }
        // libwebrtc must not tear down while it still runs our delivery.
        XCTAssertEqual(stopped.wait(timeout: .now() + 0.2), .timedOut)
        release.signal()
        XCTAssertEqual(stopped.wait(timeout: .now() + 5), .success)
    }

    func testFeedRefusesPartialFramesAndCopiesMisalignedInput() {
        let feed = WebRTCAudioFeed()
        let samples: [Float] = [0.5, 0.5, -0.5, -0.5]
        let bytes = samples.withUnsafeBytes { Array($0) }
        bytes.withUnsafeBytes { XCTAssertFalse(feed.push($0)) }  // No device yet.
        let delegate = RecordingDelegate()
        record(feed.makeDevice(), delegate)
        bytes.withUnsafeBytes { XCTAssertTrue(feed.push($0)) }
        bytes.withUnsafeBytes { XCTAssertFalse(feed.push(UnsafeRawBufferPointer(rebasing: $0[..<12]))) }
        let shifted = [UInt8(0)] + bytes
        shifted.withUnsafeBytes { XCTAssertTrue(feed.push(UnsafeRawBufferPointer(rebasing: $0[1...]))) }
        XCTAssertEqual(delegate.frames, [[16_384, -16_384], [16_384, -16_384]])
    }

    func testVideoStatisticsNeverFallBackToAnAudioEntry() {
        typealias Entry = (id: String, kind: String?)
        let pick = { (entries: [Entry]) in
            WebRTCPublisher.firstOfKind(entries, kind: "video") { $0.kind }?.id
        }
        XCTAssertEqual(pick([("a", "audio"), ("v", "video")]), "v")
        XCTAssertEqual(pick([("a", "audio"), ("x", nil)]), "x")
        XCTAssertNil(pick([("a", "audio")]))
    }

    private func record(_ device: SSPushAudioDevice, _ delegate: RecordingDelegate) {
        _ = device.perform(NSSelectorFromString("initializeWithDelegate:"), with: delegate)
        _ = device.perform(NSSelectorFromString("initializeRecording"))
        _ = device.perform(NSSelectorFromString("startRecording"))
    }

    private func push(_ device: SSPushAudioDevice, _ stereo: [Float]) -> Bool {
        stereo.withUnsafeBufferPointer {
            device.pushInterleavedFloat32($0.baseAddress!, frameCount: UInt(stereo.count / 2), channelCount: 2)
        }
    }
}

/// Answers the `deliverRecordedData` selector of libwebrtc's audio device delegate.
private final class RecordingDelegate: NSObject, @unchecked Sendable {
    typealias Deliver = @convention(block) (
        UnsafeMutablePointer<AudioUnitRenderActionFlags>, UnsafePointer<AudioTimeStamp>, Int, UInt32,
        UnsafePointer<AudioBufferList>?, UnsafeMutableRawPointer?, AnyObject?
    ) -> OSStatus

    private(set) var frames: [[Int16]] = []
    var onDeliver: () -> Void = {}

    @objc lazy var deliverRecordedData: Deliver = { [unowned self] _, _, _, count, list, _, _ in
        guard let buffer = list?.pointee.mBuffers, let data = buffer.mData else { return -1 }
        let samples = data.assumingMemoryBound(to: Int16.self)
        self.frames.append(Array(UnsafeBufferPointer(start: samples, count: Int(count))))
        self.onDeliver()
        return noErr
    }
}
