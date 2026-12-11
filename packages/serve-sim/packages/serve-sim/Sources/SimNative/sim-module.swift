import Foundation
import NodeAPI
import StreamingPolicy

/// Safe Int→UInt32 for HID codes coming from JS. Plain `UInt32(x)` traps on
/// negative or too-large values, which would crash the in-process server on
/// malformed input; clamp out-of-range values to 0 (a harmless no-op code).
private func u32(_ v: Int) -> UInt32 {
    UInt32(exactly: v) ?? 0
}

// node-swift entrypoint for serve-sim-native — the in-process N-API addon that
// replaces the spawned serve-sim-bin helper. The JS surface is expressed
// directly in Swift (no Objective-C++ glue): HID and frame capture are
// NodeClasses, and the accessibility dumps are async NodeFunctions. The
// reverse-engineered logic (HIDInjector, the CaptureEngine + encoders,
// AccessibilityBridge) originates in SimStreamHelper and is adapted here for
// the in-process Node API.

// MARK: - HID

/// In-process HID injector for one simulator. Mirrors the WebSocket HID protocol
/// the spawned helper used to handle, as direct native calls. The instance is
/// released (freeing the injector) when its JS handle is garbage-collected.
@NodeClass @NodeActor final class SimHID {
    private let injector: HIDInjector
    private let setup: HIDInputSetup
    private let udid: String

    @NodeConstructor init(_ udid: String) throws {
        self.udid = udid
        let injector = HIDInjector()
        self.injector = injector
        // @ref LLP 0004#touch-transport — all commands deliberately share the setup failure gate.
        setup = HIDInputSetup { try await injector.setup(deviceUDID: udid) }
    }

    /// Zero omits capture metadata; ordinary iOS uses its sole profile panel.
    /// Returns keyboard availability after setup; touch remains independent.
    @NodeMethod func setScreen(_ screenID: Int) async throws -> Bool {
        let id = UInt32(exactly: screenID).flatMap { $0 > 0 ? $0 : nil }
        return try await setup.run {
            await injector.setScreen(screenID: id)
            return await injector.supportsKeyboard()
        }
    }

    @NodeMethod func touch(_ type: String, _ x: Double, _ y: Double,
                           _ w: Int, _ h: Int, _ edge: Int) async throws {
        try await setup.run {
            await injector.sendTouch(type: type, x: x, y: y,
                                     screenWidth: w, screenHeight: h, edge: u32(edge))
        }
    }

    @NodeMethod func multiTouch(_ type: String, _ x1: Double, _ y1: Double,
                                _ x2: Double, _ y2: Double, _ w: Int, _ h: Int) async throws {
        try await setup.run {
            await injector.sendMultiTouch(type: type, x1: x1, y1: y1, x2: x2, y2: y2,
                                          screenWidth: w, screenHeight: h)
        }
    }

    @NodeMethod func button(_ button: String) async throws {
        try await setup.run { await injector.sendButton(button: button, deviceUDID: udid) }
    }

    @NodeMethod func buttonHid(_ page: Int, _ usage: Int, _ phase: String) async throws {
        try await setup.run { await injector.sendButtonHID(page: u32(page), usage: u32(usage), phase: phase) }
    }

    @NodeMethod func key(_ type: String, _ usage: Int) async throws {
        try await setup.run { await injector.sendKey(type: type, usage: u32(usage)) }
    }

    /// NaN anchorX/anchorY mean "center" (the Swift API's nil).
    @NodeMethod func scroll(_ dx: Double, _ dy: Double,
                            _ anchorX: Double, _ anchorY: Double, _ w: Int, _ h: Int) async throws {
        try await setup.run {
            await injector.sendScroll(dx: dx, dy: dy,
                                      anchorX: anchorX.isNaN ? nil : anchorX,
                                      anchorY: anchorY.isNaN ? nil : anchorY,
                                      screenWidth: w, screenHeight: h)
        }
    }

    @NodeMethod func cancelScroll() async throws {
        try await setup.run { await injector.cancelScroll() }
    }

    @NodeMethod func digitalCrown(_ delta: Double) async throws {
        try await setup.run { await injector.sendDigitalCrown(delta: delta) }
    }

    @NodeMethod func orientation(_ orientation: Int) async throws -> Bool {
        try await setup.run { await injector.sendOrientation(orientation: u32(orientation)) }
    }

    @NodeMethod func setHingeAngle(_ angle: Double) async throws -> Bool {
        try await setup.run { await injector.setHingeAngle(angle) }
    }

    @NodeMethod func supportsHingeAngle() async throws -> Bool {
        try await setup.run { await injector.supportsHingeAngle() }
    }

    @NodeMethod func supportsPhysicalOrientation() async throws -> Bool {
        try await setup.run { await injector.supportsPhysicalOrientation() }
    }

    @NodeMethod func hingeState() async -> [String: any NodePropertyConvertible] {
        hingeStateProperties(await CoreDeviceBridge.shared.hingeState(udid: udid))
    }

    @NodeMethod func hingeControlEligibility() async -> [String: any NodePropertyConvertible] {
        let readback = await CoreDeviceBridge.shared.hingeControlReadback(udid: udid)
        var result = hingeStateProperties(readback.state)
        if let active = readback.tableModeActive { result["tableModeActive"] = active }
        return result
    }

    private func hingeStateProperties(_ state: CoreDeviceBridge.HingeState) -> [String: any NodePropertyConvertible] {
        var result: [String: any NodePropertyConvertible] = [:]
        if let angle = state.angle { result["hingeAngle"] = angle }
        if let tableMode = state.tableMode { result["tableMode"] = tableMode }
        if let orientation = state.orientation { result["physicalOrientation"] = orientation }
        return result
    }

    @NodeMethod func setHingePose(_ pose: String) async throws -> Bool {
        try await setup.run { await injector.setHingePose(pose) }
    }

    @NodeMethod func setPhysicalOrientation(_ value: String) async throws -> Bool {
        try await setup.run { await injector.setPhysicalOrientation(value) }
    }

    @NodeMethod func setTableMode(_ enabled: Bool) async throws -> Bool {
        try await setup.run { await injector.setTableMode(enabled) }
    }

    @NodeMethod func memoryWarning() async throws {
        try await setup.run { await injector.simulateMemoryWarning() }
    }

    @NodeMethod func softwareKeyboard() async throws {
        try await setup.run { await injector.toggleSoftwareKeyboard() }
    }

    @NodeMethod func caDebug(_ name: String, _ enabled: Bool) async throws -> Bool {
        try await setup.run { await injector.setCADebugOption(name: name, enabled: enabled) }
    }
}

// MARK: - Capture

/// In-process frame capture + encode for one simulator. HTTP codecs run only
/// while they have subscribers. Encoded frames are produced on native encode
/// threads and marshalled onto the JS thread through a NodeAsyncQueue, then
/// handed to `onFrame` as (codec, Buffer, width, height, flags).
@NodeClass @NodeActor final class SimCapture {
    private let engine: CaptureEngine
    private let queue: NodeAsyncQueue

    @NodeConstructor init(
        _ udid: String,
        _ mjpegFps: Int,
        _ mjpegQuality: Double,
        _ maxDimension: Int,
        _ h264Fps: Int,
        _ h264Bitrate: Int,
        _ screenID: Int?
    ) throws {
        // Omitted/zero preserves active-display capture for existing callers.
        // Each positive ID owns an independent exact-panel capture pipeline.
        guard let requestedScreenID = UInt32(exactly: screenID ?? 0) else {
            throw Errors.invalidScreenID
        }
        // unref'd by NodeAsyncQueue's init, so the frame pipeline alone won't
        // keep the event loop alive. Bounded queue + blocking AVCC preserves
        // inter-frame ordering; MJPEG is nonblocking and drops under backpressure.
        let queue = try NodeAsyncQueue(label: "simCapture", maxQueueSize: 16)
        self.queue = queue
        self.engine = CaptureEngine(
            deviceUDID: udid,
            options: CaptureEngineOptions(
                mjpegFps: mjpegFps,
                mjpegQuality: mjpegQuality,
                maxDimension: maxDimension,
                h264Fps: h264Fps,
                h264Bitrate: h264Bitrate
            ),
            screenID: requestedScreenID == 0 ? nil : requestedScreenID
        )
    }

    // returns a function that can be called to unsubscribe
    @NodeMethod func subscribe(
        codec: Int,
        onFrame: NodeFunction
    ) async throws -> NodeFunction {
        let codecMJPEG: Int = 0
        let codecAVCC: Int = 1

        var buffer = try CaptureBuffer(initialCapacity: 1024 * 1024)
        let unsubscribe: @Sendable () async -> Void
        switch codec {
        case codecMJPEG:
            unsubscribe = await engine.addMJPEGConsumer { [self] dimensions, data in
                try? await queue.run {
                    let array = try buffer.setData(data)
                    _ = try? await onFrame.call([
                        array,
                        Int(dimensions.width), Int(dimensions.height),
                        0,
                    ]).as(NodePromise.self)?.value
                }
            }
        case codecAVCC:
            unsubscribe = await engine.addAVCCConsumer { [self] dimensions, data, flags in
                try? await queue.run {
                    let array = try buffer.setData(data)
                    _ = try? await onFrame.call([
                        array,
                        Int(dimensions.width), Int(dimensions.height),
                        Int(flags),
                    ]).as(NodePromise.self)?.value
                }
            }
        default:
            throw Errors.invalidCodec
        }
        return try NodeFunction { await unsubscribe() }
    }

    @NodeMethod func start() async throws {
        try await engine.start()
    }

    @NodeMethod func stop() async throws {
        try await engine.stop()
    }

    @NodeMethod func suspendForReboot() async {
        await engine.suspendForReboot()
    }

    @NodeMethod func resumeAfterReboot() async throws {
        try await engine.resumeAfterReboot()
    }

    @NodeMethod func screenshot(_ value: Int, _ maxWidth: Int = 0) async throws -> NodeTypedArray<UInt8> {
        guard let screenID = UInt32(exactly: value), screenID > 0 else { throw Errors.invalidScreenID }
        let data = try await engine.screenshot(screenID, maxWidth: maxWidth)
        var buffer = try CaptureBuffer(initialCapacity: data.count)
        return try buffer.setData(data)
    }

    @NodeMethod func screenshotWithMetadata(_ value: Int, _ maxWidth: Int = 0) async throws -> [String: any NodePropertyConvertible] {
        guard let screenID = UInt32(exactly: value), screenID > 0 else { throw Errors.invalidScreenID }
        let result = try await engine.screenshotWithMetadata(screenID, maxWidth: maxWidth)
        var buffer = try CaptureBuffer(initialCapacity: result.data.count)
        return ["data": try buffer.setData(result.data), "metadata": try result.metadata.json()]
    }

    @NodeMethod func startRecording(_ outputDirectory: String) async throws {
        try await engine.startRecording(outputDirectory: outputDirectory)
    }

    @NodeMethod func stopRecording() async throws -> String {
        try await engine.stopRecording()
    }

    @NodeMethod func updateStreamSettings(
        _ mjpegFps: Int,
        _ mjpegQuality: Double,
        _ maxDimension: Int,
        _ h264Fps: Int,
        _ h264Bitrate: Int
    ) async {
        await engine.updateSettings(CaptureEngineOptions(
            mjpegFps: mjpegFps,
            mjpegQuality: mjpegQuality,
            maxDimension: maxDimension,
            h264Fps: h264Fps,
            h264Bitrate: h264Bitrate
        ))
    }

    @NodeMethod func handleWebRTCOffer(_ offerJson: String) async throws -> String {
        try await engine.handleWebRTCOffer(offerJson)
    }

    @NodeMethod func closeWebRTCSession(_ sessionId: String) async {
        await engine.closeWebRTCSession(sessionId)
    }

    @NodeMethod func webRTCSenderStats(_ sessionId: String) async throws -> String {
        try await engine.webRTCSenderStats(sessionId: sessionId.isEmpty ? nil : sessionId)
    }

    /// New WebRTC offers accept audio only while this is on.
    @NodeMethod func setAudioOutputEnabled(_ enabled: Bool) {
        engine.audioFeed.setEnabled(enabled)
    }

    /// Interleaved float32 48 kHz stereo. Synchronous: the copy into libwebrtc is short, and
    /// JS bounds the queue in front of it. False when no audio sender is live.
    @NodeMethod func pushAudio(_ pcm: NodeTypedArray<UInt8>) throws -> Bool {
        try pcm.withUnsafeMutableRawBytes { engine.audioFeed.push(UnsafeRawBufferPointer($0)) }
    }

    /// Calls `onChange(count)` now and whenever the number of connected peers that accepted
    /// audio changes.
    @NodeMethod func subscribeAudioPeers(_ onChange: NodeFunction) async throws -> NodeFunction {
        // Its own unbounded queue: a full frame queue must not drop a count. One delivery runs at
        // a time with the latest count, so a stale count never lands last.
        let peersQueue = try NodeAsyncQueue(label: "simCapture.audioPeers")
        let delivery = LatestValueDelivery<Int> { count, delivery in
            try? await peersQueue.run { () async throws -> Void in
                guard delivery.isActive, !Task.isCancelled else { return }
                _ = try? onChange.call([count])
            }
        }
        let feed = engine.audioFeed
        let observer = feed.addPeerObserver({ delivery.submit($0) }, onDetach: {
            await delivery.cancel()?.value
        })
        let unsubscribe: @Sendable () async -> Void = {
            if let observer { feed.removePeerObserver(observer) }
            await delivery.cancel()?.value
        }
        return try NodeFunction { await unsubscribe() }
    }

    @NodeMethod func activeScreenId() async throws -> Int {
        Int(try await engine.activeScreenID())
    }

    @NodeMethod func screenSize() async -> [String: any NodePropertyConvertible] {
        let dimensions = await engine.currentScreenSize()
        var result: [String: any NodePropertyConvertible] = ["width": dimensions.width, "height": dimensions.height]
        if let display = dimensions.display {
            // The screen-ID Indigo target is for integrated digitizers. Keep
            // external/scene displays on the existing input fallback.
            if let screenID = display.integratedScreenID { result["screenId"] = Int(screenID) }
            if let orientation = display.orientation { result["orientation"] = orientation }
            if let chromeIdentifier = display.chromeIdentifier { result["chromeIdentifier"] = chromeIdentifier }
        }
        return result
    }

    @NodeMethod func subscribeScreenChanges(_ onChange: NodeFunction) async throws -> NodeFunction {
        let unsubscribe = await engine.subscribeScreenChanges { [weak self] in
            guard let self else { return }
            Task {
                try? await self.queue.run {
                    _ = try? await onChange.call([]).as(NodePromise.self)?.value
                }
            }
        }
        return try NodeFunction { await unsubscribe() }
    }

    @NodeMethod func subscribeDeviceState(_ onChange: NodeFunction) async throws -> NodeFunction {
        // The producer bounds dispatch to one in flight and one latest snapshot.
        let stateQueue = try NodeAsyncQueue(label: "simCapture.deviceState")
        let delivery = DeviceStateDelivery { snapshot, delivery in
            guard let data = try? JSONEncoder().encode(snapshot) else { return }
            let json = String(decoding: data, as: UTF8.self)
            try? await stateQueue.run { () async throws -> Void in
                guard delivery.isActive, !Task.isCancelled else { return }
                _ = try? onChange.call([json]).as(NodePromise.self)?.catch(NodeFunction { (_: AnyNodeValue) in undefined })
            }
        }
        let unsubscribe = await engine.subscribeDeviceState({ delivery.submit($0) }, onDetach: {
            await delivery.cancel()?.value
        })
        return try NodeFunction { await unsubscribe() }
    }

    deinit {
        Task { [engine] in try? await engine.stop() }
    }

    enum Errors: Error {
        case invalidCodec
        case invalidScreenID
    }
}

@NodeActor private struct CaptureBuffer {
    private var buffer: NodeArrayBuffer

    init(initialCapacity: Int) throws {
        buffer = try NodeArrayBuffer(capacity: initialCapacity)
    }

    mutating func setData(_ data: Data) throws -> NodeTypedArray<UInt8> {
        let hadSpace = try buffer.withUnsafeMutableBytes { buffer in
            guard data.count <= buffer.count else { return false }
            _ = data.copyBytes(to: buffer)
            return true
        }

        if !hadSpace {
            // allocate a new buffer with sufficient capacity. old buffer will be GC'd.
            buffer = try NodeArrayBuffer(capacity: data.count)
            _ = try buffer.withUnsafeMutableBytes { data.copyBytes(to: $0) }
        }

        return try NodeTypedArray<UInt8>(for: buffer, count: data.count)
    }
}

// MARK: - Accessibility

/// Run a blocking accessibility query off the JS event loop (on a background
/// queue) and resolve with its result, mirroring the old napi_async_work path.
private func axQuery<T: Sendable>(
    _ udid: String, _ body: @escaping @Sendable (String) throws -> T
) async throws -> T {
    try await withCheckedThrowingContinuation { cont in
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                cont.resume(returning: try body(udid))
            } catch {
                cont.resume(throwing: error)
            }
        }
    }
}

private let screenshotConverter = ScreenshotEncoder()

#NodeModule(exports: [
    "convertScreenshot": try NodeFunction { (bytes: NodeTypedArray<UInt8>, maxWidth: Int, quality: Int?) async throws -> NodeTypedArray<UInt8> in
        let input = try bytes.withUnsafeMutableRawBytes { Data($0) }
        let data = try await screenshotConverter.convert(input, maxWidth: maxWidth, jpegQuality: quality)
        var buffer = try CaptureBuffer(initialCapacity: data.count)
        return try buffer.setData(data)
    },
    "SimHID": SimHID.deferredConstructor,
    "SimCapture": SimCapture.deferredConstructor,
    // axDescribe(udid): Promise<string> — axe-shaped accessibility JSON.
    "axDescribe": try NodeFunction { (udid: String) async throws -> String in
        try await axQuery(udid) { udid in
            SimFrameworks.load()  // /ax may be hit before capture/HID load them
            let data = try AccessibilityBridge.shared.describeUI(udid: udid)
            return String(decoding: data, as: UTF8.self)
        }
    },
    // axFrontmost(udid): Promise<string> — JSON `{ bundleId, pid }`.
    "axFrontmost": try NodeFunction { (udid: String) async throws -> String in
        try await axQuery(udid) { udid in
            SimFrameworks.load()
            let info = try AccessibilityBridge.shared.frontmostApp(udid: udid)
            let data = try JSONSerialization.data(withJSONObject: info)
            return String(decoding: data, as: UTF8.self)
        }
    },
    "axKeyboardVisible": try NodeFunction { (udid: String) async throws -> Bool in
        try await axQuery(udid) { udid in
            SimFrameworks.load()
            return try AccessibilityBridge.shared.isSoftwareKeyboardVisible(udid: udid)
        }
    },
    "axTypeKeyboardCharacter": try NodeFunction { (udid: String, character: String) async throws -> Bool in
        try await axQuery(udid) { udid in
            SimFrameworks.load()
            return try AccessibilityBridge.shared.typeKeyboardCharacter(udid: udid, character: character)
        }
    },
    // setHardwareKeyboard(udid, enabled): Promise<boolean> — connect/disconnect
    // the guest's hardware keyboard (⌘⇧K). Disconnected → on-screen keyboard.
    "setHardwareKeyboard": try NodeFunction { (udid: String, enabled: Bool) async throws -> Bool in
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Bool, Error>) in
            DispatchQueue.global(qos: .userInitiated).async {
                do { cont.resume(returning: try HardwareKeyboard.setEnabled(udid: udid, enabled: enabled)) }
                catch { cont.resume(throwing: error) }
            }
        }
    },
])
