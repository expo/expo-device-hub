import Foundation
import WebRTCAudioShim

/// Device audio for the WebRTC peers of one capture. JS turns it on, pushes the
/// helper's PCM, and watches the number of connected peers that accepted audio.
/// Thread-safe: JS pushes on its own thread, and the publisher reports peers on its
/// queue.
final class WebRTCAudioFeed: @unchecked Sendable {
    /// The helper's frame format (LLP 0032): interleaved float32, 48 kHz, stereo.
    static let sampleRate = 48_000.0
    static let channelCount = 2

    private let lock = NSLock()
    private var enabled = false
    /// The device of the live publisher. A new publisher gets a new device.
    private var device: SSPushAudioDevice?
    private var peers = 0
    private struct PeerObserver {
        let notify: @Sendable (Int) -> Void
        let detach: @Sendable () async -> Void
    }

    private var peerObservers: [UInt64: PeerObserver] = [:]
    private var nextObserverID: UInt64 = 0
    private var observersClosed = false
    private var pushedFrames: UInt64 = 0
    private var droppedFrames: UInt64 = 0

    /// New offers accept audio only while this is true.
    var isEnabled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return enabled
    }

    func setEnabled(_ value: Bool) {
        lock.lock()
        enabled = value
        lock.unlock()
    }

    func makeDevice() -> SSPushAudioDevice {
        let device = SSPushAudioDevice(sampleRate: Self.sampleRate)
        lock.lock()
        self.device = device
        lock.unlock()
        return device
    }

    func releaseDevice(_ device: SSPushAudioDevice) {
        lock.lock()
        if self.device === device { self.device = nil }
        lock.unlock()
    }

    /// Interleaved float32 stereo. Returns false when no peer is recording, and the
    /// frames are dropped.
    @discardableResult
    func push(_ bytes: UnsafeRawBufferPointer) -> Bool {
        let bytesPerFrame = MemoryLayout<Float>.size * Self.channelCount
        let frameCount = bytes.count / bytesPerFrame
        lock.lock()
        let device = self.device
        lock.unlock()
        guard frameCount > 0, bytes.count % bytesPerFrame == 0,
              let base = bytes.baseAddress, let device else {
            countPush(delivered: false, frames: frameCount)
            return false
        }
        let delivered: Bool
        if Int(bitPattern: base) % MemoryLayout<Float>.alignment == 0 {
            delivered = device.pushInterleavedFloat32(
                base.assumingMemoryBound(to: Float.self), frameCount: UInt(frameCount),
                channelCount: UInt(Self.channelCount)
            )
        } else {
            let copy = bytes.bindMemoryCopy(as: Float.self)
            delivered = copy.withUnsafeBufferPointer {
                device.pushInterleavedFloat32(
                    $0.baseAddress!, frameCount: UInt(frameCount),
                    channelCount: UInt(Self.channelCount)
                )
            }
        }
        countPush(delivered: delivered, frames: frameCount)
        return delivered
    }

    private func countPush(delivered: Bool, frames: Int) {
        lock.lock()
        if delivered { pushedFrames &+= UInt64(frames) } else { droppedFrames &+= UInt64(frames) }
        lock.unlock()
    }

    /// Called with the current count now and on every change.
    /// Calls `notify` with the count now and on each change. Observers run under the feed's
    /// lock, so counts reach them in order. They must not call back into the feed.
    /// Nil after `closePeerObservers()`: a stopped capture reports nothing more.
    func addPeerObserver(
        _ notify: @escaping @Sendable (Int) -> Void,
        onDetach detach: @escaping @Sendable () async -> Void = {}
    ) -> UInt64? {
        lock.lock()
        defer { lock.unlock() }
        guard !observersClosed else { return nil }
        nextObserverID &+= 1
        peerObservers[nextObserverID] = PeerObserver(notify: notify, detach: detach)
        notify(peers)
        return nextObserverID
    }

    /// The caller ends its own delivery.
    func removePeerObserver(_ id: UInt64) {
        lock.lock()
        peerObservers[id] = nil
        lock.unlock()
    }

    /// Removes every observer and waits for each one's delivery to end.
    func closePeerObservers() async {
        lock.lock()
        observersClosed = true
        let observers = Array(peerObservers.values)
        peerObservers.removeAll()
        lock.unlock()
        for observer in observers { await observer.detach() }
    }

    func reportPeers(_ count: Int) {
        lock.lock()
        guard count != peers else {
            lock.unlock()
            return
        }
        peers = count
        for observer in peerObservers.values { observer.notify(count) }
        lock.unlock()
    }

    func status() -> WebRTCAudioStatus {
        lock.lock()
        defer { lock.unlock() }
        return WebRTCAudioStatus(
            enabled: enabled, peers: peers, recording: device?.recording ?? false,
            pushedFrames: pushedFrames, droppedFrames: droppedFrames
        )
    }
}

struct WebRTCAudioStatus: Codable {
    let enabled: Bool
    /// Connected peers whose answer sends audio.
    let peers: Int
    /// libwebrtc is reading the device: at least one audio sender is live.
    let recording: Bool
    let pushedFrames: UInt64
    let droppedFrames: UInt64
}

private extension UnsafeRawBufferPointer {
    func bindMemoryCopy(as _: Float.Type) -> [Float] {
        var values = [Float](repeating: 0, count: count / MemoryLayout<Float>.size)
        values.withUnsafeMutableBytes { $0.copyMemory(from: UnsafeRawBufferPointer(rebasing: self[0..<$0.count])) }
        return values
    }
}
