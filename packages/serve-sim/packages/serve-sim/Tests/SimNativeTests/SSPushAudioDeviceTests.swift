import AudioToolbox
import XCTest
import WebRTCAudioShim
@testable import SimNative

/// Drives the push device the way libwebrtc does, through its `LKRTCAudioDevice` selectors,
/// with a delegate that records the interleaved int16 frames it receives.
final class SSPushAudioDeviceTests: XCTestCase {
    func testRefusesPushesUntilRecordingAndAfterStop() {
        let device = SSPushAudioDevice(sampleRate: 48_000)
        let delegate = RecordingDelegate()
        XCTAssertFalse(push(device, [0.5, 0.5]))
        record(device, delegate)
        XCTAssertTrue(push(device, [0.5, 0.5]))
        _ = device.perform(NSSelectorFromString("stopRecording"))
        XCTAssertFalse(push(device, [0.5, 0.5]))
        XCTAssertEqual(delegate.frames, [[16_384, 16_384]])
    }

    func testKeepsBothChannelsClampsAndSilencesNaN() {
        let device = SSPushAudioDevice(sampleRate: 48_000)
        let delegate = RecordingDelegate()
        record(device, delegate)
        XCTAssertTrue(push(device, [0.5, -0.25, 2, 0, -3, -1, .nan, 0.25]))
        XCTAssertEqual(delegate.frames, [[16_384, -8_192, 32_767, 0, -32_767, -32_767, 0, 8_192]])
    }

    func testReportsTwoInputChannels() {
        let device = SSPushAudioDevice(sampleRate: 48_000)
        XCTAssertEqual(device.value(forKey: "inputNumberOfChannels") as? Int, 2)
    }

    func testRefusesAChannelCountOtherThanTwo() {
        let device = SSPushAudioDevice(sampleRate: 48_000)
        let delegate = RecordingDelegate()
        record(device, delegate)
        let mono: [Float] = [0.5, 0.5]
        XCTAssertFalse(mono.withUnsafeBufferPointer {
            device.pushInterleavedFloat32($0.baseAddress!, frameCount: 2, channelCount: 1)
        })
        XCTAssertEqual(delegate.frames, [])
    }

    func testRefusesMoreThanOneSecondInOnePush() {
        let device = SSPushAudioDevice(sampleRate: 48_000)
        let delegate = RecordingDelegate()
        record(device, delegate)
        XCTAssertFalse(push(device, [Float](repeating: 0, count: 48_001 * 2)))
        XCTAssertTrue(push(device, [Float](repeating: 0, count: 48_000 * 2)))
        XCTAssertEqual(delegate.frames.map(\.count), [96_000])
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
        XCTAssertEqual(delegate.frames, [[16_384, 16_384, -16_384, -16_384], [16_384, 16_384, -16_384, -16_384]])
    }

    func testRefusesARenderBufferThatDoesNotFitThePush() {
        let corruptions: [(String, (RecordingDelegate) -> Void)] = [
            ("two bytes short", { $0.bytesShort = 2 }),
            ("one channel", { $0.bufferChannels = 1 }),
            ("one frame short", { $0.framesShort = 1 }),
            ("no data", { $0.noData = true }),
            ("two buffers", { $0.bufferCount = 2 }),
        ]
        for (name, corrupt) in corruptions {
            let device = SSPushAudioDevice(sampleRate: 48_000)
            let delegate = RecordingDelegate()
            corrupt(delegate)
            record(device, delegate)
            XCTAssertFalse(push(device, [0.5, 0.5, 0.5, 0.5]), name)
            XCTAssertEqual(delegate.frames, [], name)
            // Nothing was written, not even inside the stated size.
            XCTAssertEqual(delegate.lastBuffer.filter { $0 != RecordingDelegate.untouched }, [], name)
        }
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
        // libwebrtc sizes the render buffer from the device's inputNumberOfChannels.
        delegate.channels = UInt32(device.value(forKey: "inputNumberOfChannels") as! Int)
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

/// Answers the `deliverRecordedData` selector of libwebrtc's audio device delegate the way
/// libwebrtc m144 does (`ObjCAudioDeviceModule::OnDeliverRecordedData`): from `inputData` it
/// reads only `frameCount` samples, whatever the channel count; through the render block it
/// supplies room for `frameCount` frames of the device's channels.
private final class RecordingDelegate: NSObject, @unchecked Sendable {
    typealias Render = @convention(block) (
        UnsafeMutablePointer<AudioUnitRenderActionFlags>, UnsafePointer<AudioTimeStamp>, Int, UInt32,
        UnsafeMutablePointer<AudioBufferList>, UnsafeMutableRawPointer?
    ) -> OSStatus
    typealias Deliver = @convention(block) (
        UnsafeMutablePointer<AudioUnitRenderActionFlags>, UnsafePointer<AudioTimeStamp>, Int, UInt32,
        UnsafePointer<AudioBufferList>?, UnsafeMutableRawPointer?, Render?
    ) -> OSStatus

    static let untouched: Int16 = 0x5A5A

    /// The samples of each delivery, interleaved.
    private(set) var frames: [[Int16]] = []
    /// The render buffer of the last delivery, also when it failed.
    private(set) var lastBuffer: [Int16] = []
    var channels: UInt32 = 0
    var onDeliver: () -> Void = {}
    // A buffer that libwebrtc would never supply, to test the device's checks.
    var bytesShort = 0
    var bufferChannels: UInt32?
    var framesShort: UInt32 = 0
    var noData = false
    var bufferCount: UInt32 = 1

    @objc lazy var deliverRecordedData: Deliver = { [unowned self] flags, time, bus, count, list, _, render in
        var samples: [Int16]
        if let list {
            guard let data = list.pointee.mBuffers.mData else { return -1 }
            samples = Array(UnsafeBufferPointer(start: data.assumingMemoryBound(to: Int16.self), count: Int(count)))
        } else {
            guard let render else { return -1 }
            samples = [Int16](repeating: Self.untouched, count: Int(count * self.channels))
            let status = samples.withUnsafeMutableBytes { raw -> OSStatus in
                var buffers = AudioBufferList(
                    mNumberBuffers: self.bufferCount,
                    mBuffers: AudioBuffer(
                        mNumberChannels: self.bufferChannels ?? self.channels,
                        mDataByteSize: UInt32(raw.count - self.bytesShort),
                        mData: self.noData ? nil : raw.baseAddress
                    )
                )
                return render(flags, time, bus, count - self.framesShort, &buffers, nil)
            }
            self.lastBuffer = samples
            guard status == noErr else { return status }
        }
        self.frames.append(samples)
        self.onDeliver()
        return noErr
    }
}
