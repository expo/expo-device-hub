import Foundation
import Darwin
import CoreVideo
import CoreMedia
import Accelerate
import VideoToolbox
import LiveKitWebRTC
import StreamingPolicy
import WebRTCAudioShim

private let webRTCDebugEnabled: Bool = {
    switch ProcessInfo.processInfo.environment["SERVE_SIM_WEBRTC_DEBUG"]?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased() {
    case "1", "true", "yes", "on": true
    default: false
    }
}()

private func streamLog(_ message: @autoclosure () -> String) {
    if webRTCDebugEnabled { print(message()) }
}

struct WebRTCIceServerPayload: Codable {
    let urls: [String]
    let username: String?
    let credential: String?
}

private let defaultWebRTCIceServers = [
    WebRTCIceServerPayload(urls: ["stun:stun.l.google.com:19302"], username: nil, credential: nil),
    WebRTCIceServerPayload(urls: ["stun:stun1.l.google.com:19302"], username: nil, credential: nil),
]

struct WebRTCOfferPayload: Codable {
    let type: String
    let sdp: String
    let sessionId: String
    let codec: String?
    let iceServers: [WebRTCIceServerPayload]?
}

struct WebRTCAnswerPayload: Codable {
    let type: String
    let sdp: String
}

/// Seconds and bits/second, as libwebrtc reports them.
struct WebRTCSenderStatsPayload: Codable {
    let sessionId: String
    /// Nil until the stats name it. The requested codec is only a preference, and the answer
    /// can settle on another one.
    let codec: String?
    let connected: Bool
    let qualityLimitationReason: String?
    let qualityLimitationDurations: [String: Double]?
    let framesEncoded: Int?
    let framesSent: Int?
    let framesPerSecond: Double?
    let targetBitrate: Double?
    let totalEncodeTime: Double?
    let frameWidth: Int?
    let frameHeight: Int?
    let packetsSent: Int?
    let packetsLost: Int?
    let roundTripTime: Double?
    let localCandidateType: String?
    let remoteCandidateType: String?
    /// The encoder reports no limitation while its adapter drops frames, so this is where they go.
    let sourceFrames: Int?
    let sourceFramesPerSecond: Double?
    let sourceFramesDropped: Int?
    /// The size being fed in, and the H.264 level's bound on it. Without the source a smaller
    /// picture cannot be told apart from a smaller screen; without the level it cannot be
    /// told apart from a smaller request.
    let sourceLongEdge: Int?
    let levelMaxLongEdge: Int?
}

struct WebRTCCaptureCounts: Codable {
    let rebooting: Bool
    let pickCount: UInt64
    let pickSumMs: Double
    let pickMaxMs: Double
    let screenFrames: UInt64
    let idleFrames: UInt64
    /// Offered frames are capture deliveries, including the 5 FPS idle refresh. Forwarded frames
    /// are paced source submissions and may be higher when the retained latest frame is repeated.
    let offeredFrames: UInt64?
    let forwardedFrames: UInt64?
    let sharedEncodedFrames: UInt64?
    /// Times the arrival-side watchdog replaced a frame pump that stopped
    /// ticking. Nonzero means the host starved or dropped pump timers.
    let pumpRestarts: UInt64?
    /// Paced frames whose size did not match the shared canvas, dropped at the pump.
    let canvasMismatchDrops: UInt64?
    /// Pump slots that waited one tolerance for a late frame, and sends that repeated a frame.
    let pumpDeferrals: UInt64?
    let pumpRepeats: UInt64?
    /// Frames with the same pixels as the retained one, so they did not count as fresh.
    let unchangedFrames: UInt64?
    /// Timer wake delay and synchronous source submission time, cumulative for windowed sampling.
    let pumpTimerTicks: UInt64?
    let pumpTimerLateSumMs: Double?
    let pumpTimerLateMaxMs: Double?
    let sourceSubmitCount: UInt64?
    let sourceSubmitSumMs: Double?
    let sourceSubmitMaxMs: Double?
    let cpuFallbacks: UInt64
    let poolDrops: UInt64
    let attempts: UInt64
    let stalls: UInt64
    let gapSumMs: Double
    let stallSumMs: Double
    let pollTicks: UInt64
    let pollLateSumMs: Double
    let surfaceLosses: UInt64
    let surfaceLostMs: Double
    let rewires: UInt64
}

/// What is known about the encoder behind the live sessions. Surfaced so a software encoder
/// is visible instead of looking like an ordinary slow stream.
struct WebRTCEncoderIdentity: Codable {
    /// Nil when the live session is not H.264, because the probe describes an H.264 encoder.
    let id: String?
    let hardware: Bool?
    /// One answer for the whole report, even when sessions disagree.
    let codec: String?
    /// The H.264 answer comes from a test session, because the live encoder does not report
    /// itself. The VP8 and VP9 answers follow from libwebrtc encoding them in software.
    let probe: Bool
}

struct WebRTCSharedCanvas: Codable {
    let width: Int
    let height: Int
    /// The shared resolution step: 1.0 is the full canvas.
    let scale: Double
    let step: Int
    let steps: UInt64
    /// Peers that lagged the shared encoder's cache and were restarted with a keyframe.
    let starvedRecoveries: UInt64
    /// Times the shared encoder fell back from low-latency to default rate control.
    let lowLatencyFallbacks: UInt64
}

struct WebRTCSenderStatsReport: Codable {
    let sessions: [WebRTCSenderStatsPayload]
    let capture: WebRTCCaptureCounts?
    let encoder: WebRTCEncoderIdentity?
    let viewerResize: ViewerResizeCounters?
    let sharedCanvas: WebRTCSharedCanvas?
    let sharedEncoderPeers: [SharedEncoderPeerStats]?
    let audio: WebRTCAudioStatus?
}

private final class WebRTCSignalingCompletion: @unchecked Sendable {
    private let lock = NSLock()
    private var completed = false
    private let body: (Result<WebRTCAnswerPayload, Error>) -> Void

    init(_ body: @escaping (Result<WebRTCAnswerPayload, Error>) -> Void) {
        self.body = body
    }

    func resume(with result: Result<WebRTCAnswerPayload, Error>) -> Bool {
        lock.lock()
        if completed {
            lock.unlock()
            return false
        }
        completed = true
        lock.unlock()
        body(result)
        return true
    }
}

private struct PendingWebRTCFrame {
    let pixelBuffer: CVPixelBuffer
}

private struct PendingWebRTCOffer {
    let session: WebRTCSession
    let completion: (Result<WebRTCAnswerPayload, Error>) -> Void
}

final class WebRTCPublisher: @unchecked Sendable {
    private static let signalingTimeoutMs = 10_000
    private static let connectionTimeoutMs = 10_000
    /// Fresh frames may go out this much faster than the configured rate; repeats keep the rate.
    /// A capture copy that waits behind the simulator's GPU work releases frames in bursts, and at
    /// the rate itself the pacer held each fresh frame 2 to 14 ms (median, EAS) for a token.
    private static let freshFrameRateMultiplier = 1.5

    /// The playout-delay extension the sender stamps on every packet. The
    /// default stays min 0 / max 0 — render every frame as soon as it arrives.
    /// `SERVE_SIM_WEBRTC_PLAYOUT_MAX_MS` raises the max so a deployment can
    /// let the receiver absorb arrival jitter instead of rendering it as
    /// stutter; changing the default is a separate, data-driven decision
    /// (viewer-visible latency), tracked against tap-to-pixel measurements.
    private static let defaultPlayoutDelayMaxMs = 0

    private static func configureLowLatencyPlayout() {
        struct Once {
            static let run: Void = {
                let environment = ProcessInfo.processInfo.environment["SERVE_SIM_WEBRTC_PLAYOUT_MAX_MS"]
                let maxMs = environment.flatMap(Int.init).map { max(0, min(1_000, $0)) }
                    ?? WebRTCPublisher.defaultPlayoutDelayMaxMs
                LKRTCPeerConnectionFactory.configureFieldTrials(
                    "WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:\(maxMs)/"
                )
            }()
        }
        _ = Once.run
    }

    private let queue = DispatchQueue(label: "webrtc-publisher", qos: .userInteractive)
    private let factory: LKRTCPeerConnectionFactory
    private let sharedEncoderFactory: SharedWebRTCEncoderFactory
    private let videoSource: LKRTCVideoSource
    private let videoTrack: LKRTCVideoTrack
    private let capturer: LKRTCVideoCapturer
    private let audioFeed: WebRTCAudioFeed
    private let audioDevice: SSPushAudioDevice
    /// One track for every peer: the device feeds all of the factory's audio senders.
    private let audioTrack: LKRTCAudioTrack
    private var sessions: [String: WebRTCSession] = [:]
    private var pendingOffer: PendingWebRTCOffer?
    private var cancelledSessionIds = Set<String>()
    private var cancelledSessionIdOrder: [String] = []
    private let frameLock = NSLock()
    private var acceptsFrames = false
    /// Confined to queue; peer connections survive intentional capture reboots.
    private var captureSuspended = false
    /// Guarded by `frameLock`: invalidates resize completions from a prior viewer session.
    private var frameAcceptanceGeneration: UInt64 = 0
    private var latestFrame: PendingWebRTCFrame?
    private var framePacer: ContinuousFramePacer
    private var arrivalPumpPending = false
    private var framePumpGeneration: UInt64 = 0
    /// The single pending chain tick; confined to `queue` (armed, fired, and
    /// cancelled there only).
    private var pumpTimer: DispatchSourceTimer?
    /// Keeps macOS from applying App Nap / timer throttling to the process
    /// while a publisher exists — the EAS deployment runs serve-sim as a
    /// detached background daemon. Confined to `queue` after init.
    private var activityToken: NSObjectProtocol?
    /// All guarded by `frameLock`.
    private var offeredFrameCount: UInt64 = 0
    private var forwardedFrameCount: UInt64 = 0
    private var framePumpRestartCount: UInt64 = 0
    private var lastOutputWidth = 0
    private var sourceLongEdge: Int { max(lastOutputWidth, lastOutputHeight) }
    private var lastOutputHeight = 0
    private var sentFrameCount: Int64 = 0
    private var lastFrameTimestampNs: Int64 = 0
    private var lastInputPixelFormat: OSType?
    private var useNativePixelBufferFrames: Bool?
    private let pixelBufferScaler = PixelBufferScaler()
    /// Places captured frames on the shared H.264 canvas off this queue. Set once in init.
    private var viewerResizer: ViewerFrameResizer!
    /// Guarded by `frameLock`: the newest resizer sequence retained for the pump.
    private var lastReadySequence: UInt64 = 0
    /// Guarded by `frameLock`. The simulator rewrites its surface without new content, 70 to 120
    /// times a second against 60 app frames on EAS; a frame with the same pixels as the retained
    /// one does not count as fresh for the pacer.
    private var unchangedFrameCount: UInt64 = 0
    /// Guarded by `frameLock`: frames the pump refused because their size did not match the canvas.
    private var canvasMismatchDrops: UInt64 = 0
    /// Guarded by frameLock; sampled through `/webrtc/stats` to locate pacing delays.
    private var pumpTimerTicks: UInt64 = 0
    private var pumpTimerLateSumNs: UInt64 = 0
    private var pumpTimerLateMaxNs: UInt64 = 0
    private var sourceSubmitCount: UInt64 = 0
    private var sourceSubmitSumNs: UInt64 = 0
    private var sourceSubmitMaxNs: UInt64 = 0
    private var encodeCanvas: Dimensions
    private var rawEncodeCanvas: Dimensions
    /// Queue-confined. Told the canvas size now and on every change.
    private var canvasObserver: ((Dimensions, UInt64) -> Void)?
    private var canvasSequence: UInt64 = 0
    /// Queue-confined. The shared resolution step from the encoder's bitrate policy.
    private var canvasScale = 1.0
    private let h264PixelBufferConverter = H264WebRTCPixelBufferConverter()
    private static let detectedH264Support = detectH264WebRTCSupport()
    private var h264WebRTCSupport: WebRTCH264Support { Self.detectedH264Support }
    private let h264FrameModeOverride: H264WebRTCFrameMode?
    private var frameRatePolicy: WebRTCFrameRatePolicy
    private var targetBitrate: Int
    private var maxDimension: Int
    private var panelCadence: PanelFrameCadence?
    private let fixedPanel: Bool

    init(maxFps: Int, targetBitrate: Int, maxDimension: Int, encodeCanvas: Dimensions, fixedPanel: Bool = false,
         audioFeed: WebRTCAudioFeed = WebRTCAudioFeed()) {
        self.fixedPanel = fixedPanel
        self.audioFeed = audioFeed
        self.panelCadence = fixedPanel ? PanelFrameCadence() : nil
        let frameRatePolicy = WebRTCFrameRatePolicy(configuredFramesPerSecond: maxFps)
        let normalizedMaxFps = frameRatePolicy.outputFramesPerSecond
        self.frameRatePolicy = frameRatePolicy
        self.targetBitrate = max(100_000, targetBitrate)
        self.maxDimension = max(0, maxDimension)
        self.framePacer = ContinuousFramePacer(
            framesPerSecond: normalizedMaxFps, mode: .bucket,
            freshRateMultiplier: Self.freshFrameRateMultiplier
        )
        self.rawEncodeCanvas = encodeCanvas
        self.encodeCanvas = Self.canvasSize(for: encodeCanvas, maxDimension: maxDimension)
        h264FrameModeOverride = Self.h264FrameModeOverride()
        Self.configureLowLatencyPlayout()
        activityToken = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiated, .latencyCritical],
            reason: "serve-sim WebRTC streaming"
        )
        let encoderFactory = SharedWebRTCEncoderFactory(
            bitrate: targetBitrate, fps: normalizedMaxFps,
            h264Allowed: { Self.detectedH264Support.allowed },
            // The capability probe selects the VM policy, not the live encoder identity.
            // @ref LLP 0002#capture-and-frame-flow — scope the default request to paravirtualized Duo panels.
            lowLatencyRateControl: WebRTCH264RateControlPolicy.prefersLowLatency(
                fixedPanel: fixedPanel, probeEncoderID: Self.detectedH264Support.encoderID
            )
        )
        sharedEncoderFactory = encoderFactory
        let decoderFactory = LKRTCDefaultVideoDecoderFactory()
        // @ref LLP 0032#ios-audio-track — the factory's audio device never opens a host device.
        // The default module is Core Audio: an audio sender would record from the Mac's microphone.
        let audioDevice = audioFeed.makeDevice()
        self.audioDevice = audioDevice
        factory = SSMakePeerConnectionFactory(encoderFactory, decoderFactory, audioDevice)
        // Device audio is already mixed. Echo cancellation, noise suppression, and gain control
        // would treat app sound and speech as a microphone signal and change it.
        let audioSource = factory.audioSource(with: LKRTCMediaConstraints(
            mandatoryConstraints: [
                "googEchoCancellation": "false",
                "googAutoGainControl": "false",
                "googNoiseSuppression": "false",
                "googHighpassFilter": "false",
            ],
            optionalConstraints: nil
        ))
        audioTrack = factory.audioTrack(with: audioSource, trackId: "simulator-audio")
        audioTrack.isEnabled = true
        videoSource = factory.videoSource(forScreenCast: false)
        videoTrack = factory.videoTrack(with: videoSource, trackId: "simulator-video")
        videoTrack.isEnabled = true
        capturer = LKRTCVideoCapturer(delegate: videoSource)
        viewerResizer = ViewerFrameResizer.makeDefault { [weak self] pixelBuffer, sequence, generation in
            self?.frameReady(pixelBuffer, sequence: sequence, generation: generation)
        }
        encoderFactory.setScaleObserver { [weak self] scale in
            self?.queue.async {
                guard let self else { return }
                self.canvasScale = scale
                self.refreshEncodeCanvas()
                streamLog("[webrtc] Shared canvas scale \(scale): \(self.encodeCanvas.width)x\(self.encodeCanvas.height)")
            }
        }
        streamLog(
            "[webrtc] Publisher ready (shared H.264 encoder + screen-cast video source) " +
            "h264=\(h264SupportDescription()) h264FrameMode=\(h264FrameModeDescription()) " +
            "senderCodecs=\(senderCodecSummary())"
        )
    }

    func updateSettings(maxFps: Int, targetBitrate: Int, maxDimension: Int) async {
        await withCheckedContinuation { continuation in
            queue.async {
                let frameRatePolicy = WebRTCFrameRatePolicy(
                    configuredFramesPerSecond: maxFps
                )
                let normalizedMaxFps = frameRatePolicy.outputFramesPerSecond
                var replacementPump: (delayNs: UInt64, generation: UInt64)?
                self.frameLock.lock()
                if self.frameRatePolicy.outputFramesPerSecond != normalizedMaxFps {
                    self.framePumpGeneration &+= 1
                    self.arrivalPumpPending = false
                    let generation = self.framePumpGeneration
                    if let delayNs = self.framePacer.update(
                        framesPerSecond: normalizedMaxFps,
                        atNanoseconds: DispatchTime.now().uptimeNanoseconds
                    ) {
                        replacementPump = (delayNs, generation)
                    }
                }
                self.frameRatePolicy = frameRatePolicy
                self.sharedEncoderFactory.updateFps(normalizedMaxFps)
                self.frameLock.unlock()
                if let replacementPump {
                    self.scheduleFramePump(
                        afterNs: replacementPump.delayNs,
                        generation: replacementPump.generation
                    )
                }
                self.targetBitrate = max(100_000, targetBitrate)
                self.sharedEncoderFactory.updateTargetBitrate(self.targetBitrate)
                self.maxDimension = max(0, maxDimension)
                self.refreshEncodeCanvas()
                if self.lastOutputWidth > 0, self.lastOutputHeight > 0 {
                    self.videoSource.adaptOutputFormat(
                        toWidth: Int32(self.lastOutputWidth),
                        height: Int32(self.lastOutputHeight),
                        fps: Int32(frameRatePolicy.sourceAdapterFramesPerSecond)
                    )
                }
                for session in self.sessions.values {
                    self.applySenderParameters(to: session)
                }
                streamLog(
                    "[webrtc] Settings updated fps=\(frameRatePolicy.outputFramesPerSecond) " +
                    "bitrate=\(self.targetBitrate) " +
                    "maxDimension=\(self.maxDimension)"
                )
                continuation.resume()
            }
        }
    }

    func handleOffer(_ request: WebRTCOfferPayload) async throws -> WebRTCAnswerPayload {
        try await withCheckedThrowingContinuation { continuation in
            let completion = WebRTCSignalingCompletion { result in
                continuation.resume(with: result)
            }
            queue.async {
                guard !self.cancelledSessionIds.contains(request.sessionId) else {
                    _ = completion.resume(with: .failure(self.makeError("WebRTC session was cancelled")))
                    return
                }
                guard self.pendingOffer == nil else {
                    _ = completion.resume(with: .failure(self.makeError("WebRTC signaling already in progress")))
                    return
                }
                guard self.sessions[request.sessionId] == nil else {
                    _ = completion.resume(with: .failure(self.makeError("WebRTC session ID already active")))
                    return
                }
                self.createAnswer(request) { result in
                    _ = completion.resume(with: result)
                }
            }
            queue.asyncAfter(deadline: .now().advanced(by: .milliseconds(Self.signalingTimeoutMs))) {
                guard completion.resume(with: .failure(self.makeError("WebRTC signaling timed out"))) else {
                    return
                }
                self.closePendingOffer(sessionId: request.sessionId)
            }
        }
    }

    func closeSession(_ sessionId: String) async {
        await withCheckedContinuation { continuation in
            queue.async {
                self.rememberCancelledSession(sessionId)
                if let pending = self.pendingOffer, pending.session.id == sessionId {
                    self.pendingOffer = nil
                    pending.session.close()
                    pending.completion(.failure(self.makeError("WebRTC session was cancelled")))
                    self.refreshEncodeCanvas()
                }
                if let session = self.sessions.removeValue(forKey: sessionId) {
                    session.close()
                    self.refreshFrameAcceptance()
                    self.refreshEncodeCanvas()
                    streamLog("[webrtc] Session closed; activePeers=\(self.sessions.values.filter(\.isConnected).count)")
                }
                continuation.resume()
            }
        }
    }

    private static let statisticsTimeout: TimeInterval = 2

    func senderStatistics(sessionId: String? = nil) async -> [WebRTCSenderStatsPayload] {
        // Snapshot on the publisher queue: codec and connected are mutated there.
        let liveSessions: [WebRTCSessionSnapshot] = await withCheckedContinuation { continuation in
            queue.async {
                let sourceLongEdge = self.sourceLongEdge
                continuation.resume(returning: self.sessions.values
                    .filter { sessionId == nil || $0.id == sessionId }
                    .sorted { $0.id < $1.id }
                    .map { WebRTCSessionSnapshot($0, sourceLongEdge: sourceLongEdge) })
            }
        }
        var payloads: [WebRTCSenderStatsPayload] = []
        for session in liveSessions {
            guard let report = await Self.gatherStatistics(session.peerConnection) else { continue }
            payloads.append(Self.reduceSenderStatistics(report, session: session))
        }
        return payloads
    }

    /// libwebrtc may never call back for a torn-down connection, and the request would hang.
    private static func gatherStatistics(
        _ peerConnection: LKRTCPeerConnection
    ) async -> LKRTCStatisticsReport? {
        await withCheckedContinuation { continuation in
            let resumed = NSLock()
            var done = false
            let finish: (LKRTCStatisticsReport?) -> Void = { report in
                resumed.lock()
                let alreadyDone = done
                done = true
                resumed.unlock()
                if !alreadyDone { continuation.resume(returning: report) }
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + statisticsTimeout) {
                finish(nil)
            }
            peerConnection.statistics { report in finish(report) }
        }
    }

    /// The codec the outbound stream actually carries. `session.codecName` is only what we
    /// asked for; `setCodecPreferences` orders the list but does not decide the answer.
    private static func negotiatedCodec(
        _ byId: [String: LKRTCStatistics],
        outbound: LKRTCStatistics?
    ) -> String? {
        guard let codecId = statsString(outbound, "codecId"),
              let mimeType = statsString(byId[codecId], "mimeType"),
              let name = StreamCodecPolicy.codecName(fromMimeType: mimeType)
        else { return nil }
        // `rtx` and the FEC codecs are not what the picture is encoded with. Returning one
        // would also be non-nil, which defeats the caller's fallback to the requested codec.
        return StreamCodecPolicy.mediaCodecName(from: [name])
    }

    private static func reduceSenderStatistics(
        _ report: LKRTCStatisticsReport,
        session: WebRTCSessionSnapshot
    ) -> WebRTCSenderStatsPayload {
        let byId = report.statistics
        let outbound = firstStatistic(byId, type: "outbound-rtp", kind: "video")
        let remoteInbound = firstStatistic(byId, type: "remote-inbound-rtp", kind: "video")
        let mediaSource = firstStatistic(byId, type: "media-source", kind: "video")
        let candidatePair = selectedCandidatePair(byId)
        let localCandidate = statsString(candidatePair, "localCandidateId").flatMap { byId[$0] }
        let remoteCandidate = statsString(candidatePair, "remoteCandidateId").flatMap { byId[$0] }
        return WebRTCSenderStatsPayload(
            sessionId: session.id,
            codec: negotiatedCodec(byId, outbound: outbound),
            connected: session.isConnected,
            qualityLimitationReason: statsString(outbound, "qualityLimitationReason"),
            qualityLimitationDurations: statsDurations(outbound, "qualityLimitationDurations"),
            framesEncoded: statsInt(outbound, "framesEncoded"),
            framesSent: statsInt(outbound, "framesSent"),
            framesPerSecond: statsDouble(outbound, "framesPerSecond"),
            targetBitrate: statsDouble(outbound, "targetBitrate"),
            totalEncodeTime: statsDouble(outbound, "totalEncodeTime"),
            frameWidth: statsInt(outbound, "frameWidth"),
            frameHeight: statsInt(outbound, "frameHeight"),
            packetsSent: statsInt(outbound, "packetsSent"),
            packetsLost: statsInt(remoteInbound, "packetsLost"),
            roundTripTime: statsDouble(remoteInbound, "roundTripTime")
                ?? statsDouble(candidatePair, "currentRoundTripTime"),
            localCandidateType: statsString(localCandidate, "candidateType"),
            remoteCandidateType: statsString(remoteCandidate, "candidateType"),
            sourceFrames: statsInt(mediaSource, "frames"),
            sourceFramesPerSecond: statsDouble(mediaSource, "framesPerSecond"),
            sourceFramesDropped: statsInt(mediaSource, "framesDropped"),
            sourceLongEdge: session.sourceLongEdge > 0 ? session.sourceLongEdge : nil,
            levelMaxLongEdge: session.levelMaxLongEdge > 0 ? session.levelMaxLongEdge : nil
        )
    }

    private static func firstStatistic(
        _ byId: [String: LKRTCStatistics],
        type: String,
        kind: String
    ) -> LKRTCStatistics? {
        firstOfKind(byId.values.filter { $0.type == type }, kind: kind) { statsString($0, "kind") }
    }

    /// Audio has entries of the same types. Only an entry without a kind may stand in.
    static func firstOfKind<Entry>(
        _ entries: [Entry], kind: String, kindOf: (Entry) -> String?
    ) -> Entry? {
        entries.first { kindOf($0) == kind } ?? entries.first { kindOf($0) == nil }
    }

    private static func selectedCandidatePair(
        _ byId: [String: LKRTCStatistics]
    ) -> LKRTCStatistics? {
        let selectedId = byId.values
            .filter { $0.type == "transport" }
            .compactMap { statsString($0, "selectedCandidatePairId") }
            .first
        if let selectedId, let pair = byId[selectedId] {
            return pair
        }
        // libwebrtc's report has no `selected` flag; that is a browser extension.
        let pairs = byId.values.filter { $0.type == "candidate-pair" && statsString($0, "state") == "succeeded" }
        return pairs.first { statsBool($0, "nominated") == true } ?? pairs.first
    }

    /// Drops a non-finite value: `JSONEncoder` throws on one, which would fail the whole report.
    private static func statsDouble(_ statistics: LKRTCStatistics?, _ key: String) -> Double? {
        guard let value = (statistics?.values[key] as? NSNumber)?.doubleValue else { return nil }
        return value.isFinite ? value : nil
    }

    private static func statsInt(_ statistics: LKRTCStatistics?, _ key: String) -> Int? {
        (statistics?.values[key] as? NSNumber)?.intValue
    }

    private static func statsBool(_ statistics: LKRTCStatistics?, _ key: String) -> Bool? {
        (statistics?.values[key] as? NSNumber)?.boolValue
    }

    private static func statsString(_ statistics: LKRTCStatistics?, _ key: String) -> String? {
        statistics?.values[key] as? String
    }

    private static func statsDurations(_ statistics: LKRTCStatistics?, _ key: String) -> [String: Double]? {
        guard let durations = statistics?.values[key] as? [String: NSNumber] else { return nil }
        return durations.mapValues(\.doubleValue)
    }

    func encoderIdentity(liveCodecs: [String]) -> WebRTCEncoderIdentity {
        let identity = WebRTCEncoderIdentityPolicy.identity(
            liveCodecs: liveCodecs,
            h264EncoderID: h264WebRTCSupport.encoderID,
            h264UsesHardware: h264WebRTCSupport.usesHardware,
            h264Probed: h264WebRTCSupport.probed
        )
        return WebRTCEncoderIdentity(
            id: identity.id,
            hardware: identity.hardware,
            codec: identity.codec,
            probe: identity.probe
        )
    }

    struct FrameFlowCounts {
        let offered: UInt64
        let forwarded: UInt64
        let pumpRestarts: UInt64
        let sharedEncoded: UInt64
        let canvasMismatchDrops: UInt64
        let pumpDeferrals: UInt64
        let pumpRepeats: UInt64
        let unchangedFrames: UInt64
        let pumpTimerTicks: UInt64
        let pumpTimerLateSumNs: UInt64
        let pumpTimerLateMaxNs: UInt64
        let sourceSubmitCount: UInt64
        let sourceSubmitSumNs: UInt64
        let sourceSubmitMaxNs: UInt64
    }

    func frameFlowCounts() -> FrameFlowCounts {
        frameLock.lock()
        let (offered, forwarded, restarts, mismatches) =
            (offeredFrameCount, forwardedFrameCount, framePumpRestartCount, canvasMismatchDrops)
        let (deferrals, repeats) = (framePacer.deferredTicks, framePacer.repeatedSends)
        let unchanged = unchangedFrameCount
        let timing = (
            pumpTimerTicks, pumpTimerLateSumNs, pumpTimerLateMaxNs,
            sourceSubmitCount, sourceSubmitSumNs, sourceSubmitMaxNs
        )
        frameLock.unlock()
        return FrameFlowCounts(
            offered: offered, forwarded: forwarded, pumpRestarts: restarts,
            sharedEncoded: sharedEncoderFactory.encodedFrameCount(),
            canvasMismatchDrops: mismatches, pumpDeferrals: deferrals, pumpRepeats: repeats,
            unchangedFrames: unchanged,
            pumpTimerTicks: timing.0, pumpTimerLateSumNs: timing.1, pumpTimerLateMaxNs: timing.2,
            sourceSubmitCount: timing.3, sourceSubmitSumNs: timing.4, sourceSubmitMaxNs: timing.5
        )
    }

    func viewerResizeCounters() -> ViewerResizeCounters {
        viewerResizer.currentCounters()
    }

    func sharedEncoderPeerStats() -> [SharedEncoderPeerStats] {
        sharedEncoderFactory.peerStats()
    }

    func sharedCanvasStatus() -> WebRTCSharedCanvas {
        let canvas = queue.sync { encodeCanvas }
        let resolution = sharedEncoderFactory.resolutionStatus()
        return WebRTCSharedCanvas(width: canvas.width, height: canvas.height,
                                  scale: resolution.scale, step: resolution.step, steps: resolution.changes,
                                  starvedRecoveries: sharedEncoderFactory.starvedRecoveries(),
                                  lowLatencyFallbacks: sharedEncoderFactory.lowLatencyFallbacks())
    }

    /// The observer runs on the publisher queue with the current canvas, then on each change.
    func setCanvasObserver(_ observer: @escaping (Dimensions, UInt64) -> Void) {
        queue.async {
            self.canvasObserver = observer
            observer(self.encodeCanvas, self.canvasSequence)
        }
    }

    func requestIDR() {
        sharedEncoderFactory.requestIDR()
        frameLock.lock()
        panelCadence?.requestFrame()
        frameLock.unlock()
    }

    /// Capture delivery. The resizer hands the frame back through `frameReady`.
    func sendFrame(_ pixelBuffer: CVPixelBuffer, timestamp _: CMTime, panelActive: Bool? = nil) {
        frameLock.lock()
        panelCadence?.setActive(panelActive)
        offeredFrameCount &+= 1
        let accepts = acceptsFrames
        let generation = frameAcceptanceGeneration
        frameLock.unlock()
        guard accepts else { return }
        viewerResizer.submit(pixelBuffer, acceptanceGeneration: generation)
    }

    /// True when both buffers hold the same pixels: the same format and size, and every pixel byte
    /// of both planes of a 4:2:0 frame (or of a BGRA frame) equal. False for a format it does not
    /// read, which then counts as changed.
    private static func samePixels(_ a: CVPixelBuffer, _ b: CVPixelBuffer) -> Bool {
        let format = CVPixelBufferGetPixelFormatType(a)
        let planar = format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
            || format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        guard planar || format == kCVPixelFormatType_32BGRA,
              CVPixelBufferGetPixelFormatType(b) == format,
              CVPixelBufferGetWidth(a) == CVPixelBufferGetWidth(b),
              CVPixelBufferGetHeight(a) == CVPixelBufferGetHeight(b),
              CVPixelBufferLockBaseAddress(a, .readOnly) == kCVReturnSuccess else { return false }
        defer { CVPixelBufferUnlockBaseAddress(a, .readOnly) }
        guard CVPixelBufferLockBaseAddress(b, .readOnly) == kCVReturnSuccess else { return false }
        defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }
        if planar {
            for plane in 0..<2 {
                guard let baseA = CVPixelBufferGetBaseAddressOfPlane(a, plane),
                      let baseB = CVPixelBufferGetBaseAddressOfPlane(b, plane) else { return false }
                // The chroma plane interleaves Cb and Cr, two bytes per sample.
                let rowBytes = CVPixelBufferGetWidthOfPlane(a, plane) * (plane == 0 ? 1 : 2)
                guard FramePlanes.equal(
                    baseA, bytesPerRow: CVPixelBufferGetBytesPerRowOfPlane(a, plane),
                    baseB, bytesPerRow: CVPixelBufferGetBytesPerRowOfPlane(b, plane),
                    rowBytes: rowBytes, rows: CVPixelBufferGetHeightOfPlane(a, plane)
                ) else { return false }
            }
            return true
        }
        guard let baseA = CVPixelBufferGetBaseAddress(a), let baseB = CVPixelBufferGetBaseAddress(b) else { return false }
        return FramePlanes.equal(
            baseA, bytesPerRow: CVPixelBufferGetBytesPerRow(a),
            baseB, bytesPerRow: CVPixelBufferGetBytesPerRow(b),
            rowBytes: CVPixelBufferGetWidth(a) * 4, rows: CVPixelBufferGetHeight(a)
        )
    }

    /// Resizer output, on the resizer queue: retain the frame for the pump and wake it.
    private func frameReady(_ pixelBuffer: CVPixelBuffer, sequence: UInt64, generation: UInt64) {
        let nowNs = DispatchTime.now().uptimeNanoseconds
        // Compared outside the lock: only this queue replaces the retained frame, and a clear in
        // between changes the acceptance generation checked below.
        frameLock.lock()
        let previous = latestFrame?.pixelBuffer
        frameLock.unlock()
        let unchanged = previous.map { Self.samePixels($0, pixelBuffer) } ?? false
        frameLock.lock()
        guard acceptsFrames, generation == frameAcceptanceGeneration,
              sequence > lastReadySequence else {
            frameLock.unlock()
            return
        }
        lastReadySequence = sequence
        latestFrame = PendingWebRTCFrame(pixelBuffer: pixelBuffer)
        // A frame with the same pixels as the retained one does not count as fresh for the pacer,
        // but it still lets the pacer's watchdog restart a lost chain.
        if unchanged { unchangedFrameCount &+= 1 }
        let generation = framePumpGeneration
        let decision = unchanged
            ? framePacer.unchangedFrameArrived(atNanoseconds: nowNs)
            : framePacer.latestFrameArrived(atNanoseconds: nowNs)
        switch decision {
        case .ignore:
            break
        case .pumpNow:
            guard !arrivalPumpPending else { break }
            arrivalPumpPending = true
            queue.async {
                self.drainFramePump(generation: generation, chained: false)
            }
        case let .schedule(delayNs):
            frameLock.unlock()
            scheduleFramePump(afterNs: delayNs, generation: generation)
            return
        case let .restart(delayNs):
            // The chain stopped ticking (a lost or starved timer). Invalidate
            // any zombie pump and start a replacement under a fresh generation.
            framePumpGeneration &+= 1
            framePumpRestartCount &+= 1
            arrivalPumpPending = false
            let restartGeneration = framePumpGeneration
            frameLock.unlock()
            scheduleFramePump(afterNs: delayNs, generation: restartGeneration)
            return
        }
        frameLock.unlock()
    }

    private func nextFrameTimestampNs(_ proposedTimestamp: UInt64) -> Int64 {
        let proposedTimestamp = Int64(clamping: proposedTimestamp)
        let timestampNs = max(proposedTimestamp, lastFrameTimestampNs + 1)
        lastFrameTimestampNs = timestampNs
        return timestampNs
    }

    private func sendFrameOnQueue(_ pixelBuffer: CVPixelBuffer, timestampNanoseconds: UInt64) {
        let sourceWidth = CVPixelBufferGetWidth(pixelBuffer)
        let sourceHeight = CVPixelBufferGetHeight(pixelBuffer)
        let sharedH264Active = h264WebRTCSupport.allowed && sessions.values.contains {
            $0.isConnected && StreamCodecPolicy.isH264($0.codecName)
        }
        let scaledPixelBuffer: CVPixelBuffer?
        if encodeCanvas.width > 0, encodeCanvas.height > 0 {
            // The resizer already placed the frame on the canvas. A frame from before a
            // canvas change is dropped here rather than handed to the WebRTC source at
            // the wrong size; the next frame arrives at the new size.
            guard pixelBuffer.dimensions == encodeCanvas else {
                frameLock.lock()
                canvasMismatchDrops &+= 1
                frameLock.unlock()
                return
            }
            scaledPixelBuffer = pixelBuffer
        } else {
            scaledPixelBuffer = pixelBufferScaler.scale(pixelBuffer, maxDimension: maxDimension)
        }
        guard let scaledPixelBuffer else {
            streamLog(
                "[webrtc] Failed to scale input frame \(sourceWidth)x\(sourceHeight) " +
                "maxDimension=\(maxDimension)"
            )
            return
        }
        // Counted after the scale succeeds: a frame we failed to scale is never handed on, and
        // counting it would hide the drop behind a healthy forwarded total.
        frameLock.lock()
        forwardedFrameCount &+= 1
        frameLock.unlock()
        let width = CVPixelBufferGetWidth(scaledPixelBuffer)
        let height = CVPixelBufferGetHeight(scaledPixelBuffer)
        if width != lastOutputWidth || height != lastOutputHeight {
            lastOutputWidth = width
            lastOutputHeight = height
            videoSource.adaptOutputFormat(
                toWidth: Int32(width),
                height: Int32(height),
                fps: Int32(frameRatePolicy.sourceAdapterFramesPerSecond)
            )
            for session in sessions.values {
                applySenderParameters(to: session)
            }
            streamLog(
                "[webrtc] Video source output format: \(width)x\(height) " +
                "adapterCeiling=\(frameRatePolicy.sourceAdapterFramesPerSecond)fps " +
                "pacer=\(frameRatePolicy.outputFramesPerSecond)fps"
            )
        }
        let pixelFormat = CVPixelBufferGetPixelFormatType(scaledPixelBuffer)
        if lastInputPixelFormat != pixelFormat {
            lastInputPixelFormat = pixelFormat
            let supported = LKRTCCVPixelBuffer.supportedPixelFormats()
                .contains(NSNumber(value: UInt32(pixelFormat)))
            useNativePixelBufferFrames = supported
            let frameMode = supported ? "native CVPixelBuffer" : "I420 fallback"
            streamLog("[webrtc] Input pixel format: \(pixelFormat) cvPixelBufferSupported=\(supported); forwarding as \(frameMode)")
        }
        if sharedH264Active, !sharedEncoderFactory.prepareFrame(scaledPixelBuffer) { return }
        let timeNs = nextFrameTimestampNs(timestampNanoseconds)
        let sourceFrame = LKRTCVideoFrame(
            buffer: LKRTCCVPixelBuffer(pixelBuffer: scaledPixelBuffer),
            rotation: ._0,
            timeStampNs: timeNs
        )
        var convertDurationMs = 0.0
        var usedFrame = sourceFrame
        var usedNativeFrame = useNativePixelBufferFrames ?? false
        var forwardedPixelFormat = pixelFormat
        var frameMode = usedNativeFrame ? "native" : "i420"

        let activeCodecNames = Set(
            sessions.values.lazy.filter(\.isConnected).map(\.codecName)
        )
        let codecSummary = activeCodecNames.sorted().joined(separator: ",")
        if sharedH264Active {
            usedNativeFrame = true
            frameMode = "shared-h264"
        } else if activeCodecNames.contains(where: StreamCodecPolicy.isH264) {
            switch h264FrameMode() {
            case .bgra:
                usedNativeFrame = useNativePixelBufferFrames ?? false
                if usedNativeFrame {
                    frameMode = "bgra-h264"
                } else {
                    let convertStartNs = DispatchTime.now().uptimeNanoseconds
                    usedFrame = sourceFrame.newI420()
                    convertDurationMs = Double(DispatchTime.now().uptimeNanoseconds - convertStartNs) / 1_000_000.0
                    frameMode = "i420-fallback"
                }
            case .i420:
                let convertStartNs = DispatchTime.now().uptimeNanoseconds
                usedFrame = sourceFrame.newI420()
                convertDurationMs = Double(DispatchTime.now().uptimeNanoseconds - convertStartNs) / 1_000_000.0
                usedNativeFrame = false
                frameMode = "i420-h264"
            case .nv12:
                if Self.isBiPlanar420(pixelFormat) {
                    usedNativeFrame = true
                    frameMode = "nv12-input"
                } else if let converted = h264PixelBufferConverter.convert(scaledPixelBuffer) {
                    convertDurationMs = h264PixelBufferConverter.lastDurationMs
                    forwardedPixelFormat = CVPixelBufferGetPixelFormatType(converted)
                    usedFrame = LKRTCVideoFrame(
                        buffer: LKRTCCVPixelBuffer(pixelBuffer: converted),
                        rotation: ._0,
                        timeStampNs: timeNs
                    )
                    usedNativeFrame = true
                    frameMode = "nv12"
                } else {
                    let convertStartNs = DispatchTime.now().uptimeNanoseconds
                    usedFrame = sourceFrame.newI420()
                    convertDurationMs = Double(DispatchTime.now().uptimeNanoseconds - convertStartNs) / 1_000_000.0
                    usedNativeFrame = false
                    frameMode = "i420-fallback"
                }
            }
        } else if !usedNativeFrame {
            let convertStartNs = DispatchTime.now().uptimeNanoseconds
            usedFrame = sourceFrame.newI420()
            convertDurationMs = Double(DispatchTime.now().uptimeNanoseconds - convertStartNs) / 1_000_000.0
            frameMode = "i420-fallback"
        }

        let submitStart = DispatchTime.now().uptimeNanoseconds
        videoSource.capturer(capturer, didCapture: usedFrame)
        let submitNs = DispatchTime.now().uptimeNanoseconds - submitStart
        frameLock.lock()
        sourceSubmitCount &+= 1
        sourceSubmitSumNs &+= submitNs
        sourceSubmitMaxNs = max(sourceSubmitMaxNs, submitNs)
        frameLock.unlock()
        sentFrameCount += 1
        if shouldLogFrame(sentFrameCount) {
            streamLog(
                "[webrtc] Sent video frame #\(sentFrameCount) codecs=\(codecSummary) " +
                "source=\(sourceWidth)x\(sourceHeight) size=\(width)x\(height) " +
                "timestampNs=\(timeNs) frameMode=\(frameMode) " +
                "inputFormat=\(pixelFormatDescription(pixelFormat)) " +
                "forwardedFormat=\(pixelFormatDescription(forwardedPixelFormat)) " +
                "native=\(usedNativeFrame) conversionMs=\(String(format: "%.2f", convertDurationMs))"
            )
        }
    }

    // @ref LLP 0001#recording-reboot-recovery — pause retained footage without closing peers.
    func suspendForReboot() {
        queue.sync {
            captureSuspended = true
            setFrameAcceptance(false)
            pumpTimer?.cancel()
            pumpTimer = nil
            sharedEncoderFactory.suspendForReboot()
        }
    }

    func resumeAfterReboot() {
        queue.sync {
            captureSuspended = false
            sharedEncoderFactory.resumeAfterReboot()
            refreshFrameAcceptance()
        }
    }

    func stop() {
        queue.sync {
            sharedEncoderFactory.stop()
            if let pending = pendingOffer {
                pendingOffer = nil
                pending.session.close()
                pending.completion(.failure(makeError("WebRTC publisher stopped")))
            }
            for session in sessions.values {
                session.close()
            }
            sessions.removeAll()
            setFrameAcceptance(false)
            refreshAudioPeers()
            audioFeed.releaseDevice(audioDevice)
            pumpTimer?.cancel()
            pumpTimer = nil
            if let activityToken {
                ProcessInfo.processInfo.endActivity(activityToken)
                self.activityToken = nil
            }
        }
    }

    private static func canvasSize(for dimensions: Dimensions, maxDimension: Int,
                                   levelIdc: Int? = nil,
                                   scale: Double = 1.0) -> Dimensions {
        guard dimensions.width > 0, dimensions.height > 0 else {
            return Dimensions(width: 0, height: 0)
        }
        let levelLimit = levelIdc.map {
            H264LevelPolicy.maxLongEdge(
                sourceWidth: dimensions.width, sourceHeight: dimensions.height,
                levelIdc: $0
            )
        } ?? 0
        let canvasLimit = [maxDimension, levelLimit].filter { $0 > 0 }.min() ?? 0
        let scaledLimit = SharedResolutionPolicy.canvasLongEdge(
            baseLimit: canvasLimit, sourceLongEdge: max(dimensions.width, dimensions.height),
            scale: scale
        )
        let size = SnapshotSizePolicy(
            width: dimensions.width, height: dimensions.height, maxDimension: scaledLimit
        )
        return Dimensions(width: size.width, height: size.height)
    }

    /// Candidate canvas for both admission and the live shared encoder. Without H.264 viewers,
    /// the shared VP8 canvas is bounded only by the configured maximum dimension.
    static func canvasSize(for dimensions: Dimensions, maxDimension: Int,
                           levels: [Int], scale: Double) -> Dimensions {
        return canvasSize(for: dimensions, maxDimension: maxDimension,
                          levelIdc: levels.min(), scale: levels.isEmpty ? 1 : scale)
    }

    static func shouldPreferVP8(offer: String, rawCanvas: Dimensions, maxDimension: Int,
                                levels: [Int], scale: Double) -> Bool {
        let offeredLevel = H264LevelPolicy.minAdvertisedLevel(sdp: offer)
        let proposed = canvasSize(for: rawCanvas, maxDimension: maxDimension,
                                  levels: levels + [offeredLevel].compactMap { $0 }, scale: scale)
        return H264LevelPolicy.shouldPreferVP8(
            offer: offer, canvasWidth: proposed.width, canvasHeight: proposed.height
        )
    }

    /// The H.264 levels the shared canvas must fit: each H.264 viewer's negotiated level, or 3.1
    /// when its answer carried none. The canvas refresh and both admission checks use this, so a
    /// viewer without a parsed level counts the same way in all three.
    static func h264Levels(_ viewers: [(codecName: String, levelIdc: Int?)]) -> [Int] {
        viewers.filter { StreamCodecPolicy.isH264($0.codecName) }
            .map { $0.levelIdc ?? H264LevelPolicy.defaultLevelIdc }
    }

    private func h264Levels() -> [Int] {
        Self.h264Levels(sessions.values.map { ($0.codecName, $0.h264LevelIdc) })
    }

    private func refreshEncodeCanvas() {
        let levels = h264Levels()
        let pendingLevel = pendingOffer.flatMap { offer in
            StreamCodecPolicy.isH264(offer.session.codecName)
                ? (offer.session.h264LevelIdc ?? H264LevelPolicy.defaultLevelIdc) : nil
        }
        let canvas = Self.canvasSize(for: rawEncodeCanvas, maxDimension: maxDimension,
                                     levels: levels + [pendingLevel].compactMap { $0 },
                                     scale: canvasScale)
        if canvas != encodeCanvas {
            encodeCanvas = canvas
            canvasSequence &+= 1
            requestIDR()
            canvasObserver?(canvas, canvasSequence)
        }
        // VP8 and H.264 peers receive the same input canvas; only encoding is per codec.
        viewerResizer.setTarget(encodeCanvas)
    }

    func setEncodeCanvas(_ dimensions: Dimensions) {
        queue.async {
            self.rawEncodeCanvas = dimensions
            self.refreshEncodeCanvas()
        }
    }

    private func drainFramePump(generation: UInt64, chained: Bool = true) {
        let nowNs = DispatchTime.now().uptimeNanoseconds
        frameLock.lock()
        guard generation == framePumpGeneration else {
            frameLock.unlock()
            return
        }
        if !chained { arrivalPumpPending = false }
        let decision = framePacer.tick(atNanoseconds: nowNs, chained: chained)
        guard case let .send(timestampNs, nextDelayNs) = decision else {
            frameLock.unlock()
            if chained, case let .wait(delayNs) = decision {
                scheduleFramePump(afterNs: delayNs, generation: generation)
            }
            return
        }
        guard let frame = latestFrame else {
            frameLock.unlock()
            // The pacer consumed a slot with nothing retained (acceptance was
            // toggling); keep the chain alive for the next retained frame.
            if chained {
                scheduleFramePump(afterNs: nextDelayNs, generation: generation)
            }
            return
        }
        let shouldSend = panelCadence?.shouldSend(atNanoseconds: nowNs) ?? true
        frameLock.unlock()

        // Preserve the cadence by scheduling the next tick before scaling or
        // conversion work consumes part of the frame interval.
        if chained {
            scheduleFramePump(afterNs: nextDelayNs, generation: generation)
        }
        if shouldSend, sessions.values.contains(where: \.isConnected) {
            sendFrameOnQueue(frame.pixelBuffer, timestampNanoseconds: timestampNs)
        }
    }

    private func scheduleFramePump(afterNs delayNs: UInt64, generation: UInt64) {
        // Anchor the deadline here, on the caller's timeline. The arming hop
        // through `queue.async` lands after the current drain's scale and
        // convert work, and a deadline anchored there would push every wake
        // late by that work — the drift the pre-work scheduling exists to
        // avoid. A deadline the hop has already passed fires immediately.
        let deadline: DispatchTime = .now() + .nanoseconds(Int(clamping: delayNs))
        queue.async { self.armFramePump(at: deadline, generation: generation) }
    }

    /// Queue-confined. `.strict` with zero leeway opts the pump out of macOS
    /// timer coalescing — on virtualized hosts, coalesced `asyncAfter`
    /// wake-ups arrived late enough to collapse the send cadence. Arming
    /// always cancels the previous timer, so at most one chain tick is ever
    /// pending and a replacement chain cannot race a zombie one.
    private func armFramePump(at deadline: DispatchTime, generation: UInt64) {
        frameLock.lock()
        let current = generation == framePumpGeneration && acceptsFrames
        frameLock.unlock()
        guard current else { return }
        pumpTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
        timer.schedule(deadline: deadline, repeating: .never, leeway: .nanoseconds(0))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let now = DispatchTime.now().uptimeNanoseconds
            let lateNs = now > deadline.uptimeNanoseconds ? now - deadline.uptimeNanoseconds : 0
            self.frameLock.lock()
            self.pumpTimerTicks &+= 1
            self.pumpTimerLateSumNs &+= lateNs
            self.pumpTimerLateMaxNs = max(self.pumpTimerLateMaxNs, lateNs)
            self.frameLock.unlock()
            self.pumpTimer = nil
            self.drainFramePump(generation: generation)
        }
        pumpTimer = timer
        timer.resume()
    }

    private func setFrameAcceptance(_ active: Bool) {
        frameLock.lock()
        if acceptsFrames != active {
            acceptsFrames = active
            frameAcceptanceGeneration &+= 1
            latestFrame = nil
            panelCadence?.requestFrame()
            arrivalPumpPending = false
            framePumpGeneration &+= 1
            framePacer.setActive(active)
        }
        frameLock.unlock()
    }

    private func refreshFrameAcceptance() {
        setFrameAcceptance(!captureSuspended && sessions.values.contains(where: \.isConnected))
        refreshAudioPeers()
    }

    // @ref LLP 0032#capture-lifetime — a connected peer whose answer sends audio counts, muted or not.
    private func refreshAudioPeers() {
        audioFeed.reportPeers(sessions.values.filter { $0.isConnected && $0.audioAccepted }.count)
    }

    private func createAnswer(
        _ request: WebRTCOfferPayload,
        completion: @escaping (Result<WebRTCAnswerPayload, Error>) -> Void
    ) {
        let config = LKRTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        config.bundlePolicy = .maxBundle
        config.rtcpMuxPolicy = .require
        config.candidateNetworkPolicy = .all
        config.continualGatheringPolicy = .gatherOnce
        config.iceServers = iceServers(from: request.iceServers)
        config.iceTransportPolicy = .all
        streamLog("[webrtc] ICE transport policy: all (TURN as fallback)")
        streamLog("[webrtc] ICE servers: \(iceServerSummary(request.iceServers))")

        let constraints = LKRTCMediaConstraints(
            mandatoryConstraints: nil,
            optionalConstraints: ["DtlsSrtpKeyAgreement": "true"]
        )
        let delegate = WebRTCSessionDelegate(
            onConnected: { [weak self] peerConnection in
                self?.activateSession(peerConnection)
            },
            onClosed: { [weak self] peerConnection in
                self?.clearSession(peerConnection)
            }
        )
        guard let peerConnection = factory.peerConnection(
            with: config,
            constraints: constraints,
            delegate: delegate
        ) else {
            failOffer(nil, makeError("Failed to create peer connection"), completion)
            return
        }

        let session = WebRTCSession(id: request.sessionId, peerConnection: peerConnection, delegate: delegate)
        delegate.peerConnection = peerConnection
        pendingOffer = PendingWebRTCOffer(session: session, completion: completion)

        // @ref LLP 0032#negotiation — packets must keep flowing during silence, so no Opus DTX.
        let remoteDescription = LKRTCSessionDescription(
            type: .offer, sdp: OpusDTXPolicy.removingDTX(fromOffer: request.sdp)
        )
        peerConnection.setRemoteDescription(remoteDescription) { error in
            self.queue.async {
                if let error {
                    self.failOffer(session, error, completion)
                    return
                }
                guard self.isPending(session) else {
                    self.failOffer(session, self.makeError("WebRTC offer was superseded"), completion)
                    return
                }
                let existingLevels = self.h264Levels()
                let lowLevelOffer = Self.preferredVideoCodecName(request.codec) == "H264"
                    && Self.shouldPreferVP8(
                        offer: request.sdp, rawCanvas: self.rawEncodeCanvas,
                        maxDimension: self.maxDimension, levels: existingLevels,
                        scale: self.canvasScale
                    )
                if lowLevelOffer {
                    streamLog("[webrtc] Fixed H.264 canvas unavailable or incompatible with offered level; preferring VP8")
                }
                self.attachVideoTrack(to: peerConnection, session: session,
                                      codec: lowLevelOffer ? "VP8" : request.codec)
                let audioTransceiver = self.answerAudio(on: peerConnection)
                peerConnection.answer(for: constraints) { created, error in
                    self.queue.async {
                        if let error {
                            self.failOffer(session, error, completion)
                            return
                        }
                        guard self.isPending(session) else {
                            self.failOffer(session, self.makeError("WebRTC offer was superseded"), completion)
                            return
                        }
                        guard let created else {
                            self.failOffer(session, self.makeError("answer creation returned nil"), completion)
                            return
                        }
                        // @ref LLP 0032#negotiation — item 7: libwebrtc answers with its own Opus defaults, without stereo.
                        let answer = LKRTCSessionDescription(
                            type: .answer, sdp: OpusStereoPolicy.addingStereo(toAnswer: created.sdp)
                        )
                        if H264LevelPolicy.negotiatedLevel(offer: request.sdp, answer: answer.sdp) != nil,
                           (self.encodeCanvas.width == 0 || self.encodeCanvas.height == 0) {
                            self.failOffer(
                                session,
                                self.makeError("H.264 canvas is unavailable because the simulator has not produced a frame; retry after the display is ready"),
                                completion
                            )
                            return
                        }
                        if let level = H264LevelPolicy.negotiatedLevel(offer: request.sdp, answer: answer.sdp) {
                            let existingLevels = self.h264Levels()
                            let proposedCanvas = Self.canvasSize(
                                for: self.rawEncodeCanvas, maxDimension: self.maxDimension,
                                levels: existingLevels + [level], scale: self.canvasScale
                            )
                            if H264LevelPolicy.macroblocks(
                                width: proposedCanvas.width, height: proposedCanvas.height
                            ) > H264LevelPolicy.maxFrameSize(levelIdc: level) {
                                self.failOffer(
                                    session,
                                    self.makeError("H.264 level \(level) cannot decode the proposed \(proposedCanvas.width)x\(proposedCanvas.height) stream"),
                                    completion
                                )
                                return
                            }
                        }
                        peerConnection.setLocalDescription(answer) { error in
                            self.queue.async {
                                if let error {
                                    self.failOffer(session, error, completion)
                                    return
                                }
                                guard self.isPending(session) else {
                                    self.failOffer(session, self.makeError("WebRTC offer was superseded"), completion)
                                    return
                                }
                                // Held onto so the encode size stays inside what the answer settled,
                                // from the first frame rather than from the first re-apply.
                                session.codecName = StreamCodecPolicy.firstVideoCodecName(in: answer.sdp)
                                    ?? session.codecName
                                session.h264LevelIdc = StreamCodecPolicy.isH264(session.codecName)
                                    ? H264LevelPolicy.negotiatedLevel(offer: request.sdp, answer: answer.sdp)
                                    : nil
                                session.audioAccepted = audioTransceiver.map(Self.sendsAudio) ?? false
                                self.refreshEncodeCanvas()
                                self.applySenderParameters(to: session)
                                session.waitForIceGathering { completed in
                                    self.queue.async {
                                        guard self.isPending(session) else {
                                            self.failOffer(session, self.makeError("WebRTC offer was superseded"), completion)
                                            return
                                        }
                                        let local = peerConnection.localDescription ?? answer
                                        let gatheredCandidates = delegate.generatedCandidatesSnapshot()
                                        let finalSdp = self.sdpWithGatheredCandidates(
                                            local.sdp,
                                            candidates: gatheredCandidates
                                        )
                                        var candidateCounts = self.iceCandidateCounts(in: finalSdp)
                                        if candidateCounts.isEmpty {
                                            candidateCounts = self.iceCandidateCounts(in: gatheredCandidates)
                                        }
                                        if !completed {
                                            streamLog("[webrtc] ICE gathering timed out; proceeding with candidates gathered so far: \(candidateCounts)")
                                        } else if self.hasCredentialedTurnServer(request.iceServers), candidateCounts["relay", default: 0] == 0 {
                                            streamLog("[webrtc] WARNING: no relay ICE candidates gathered for credentialed TURN offer; counts=\(candidateCounts)")
                                        } else {
                                            streamLog("[webrtc] ICE candidates gathered: \(candidateCounts)")
                                        }
                                        self.completeOffer(
                                            session,
                                            answer: WebRTCAnswerPayload(
                                                type: LKRTCSessionDescription.string(for: local.type),
                                                sdp: finalSdp
                                            ),
                                            completion
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func failOffer(
        _ offerSession: WebRTCSession?,
        _ error: Error,
        _ completion: @escaping (Result<WebRTCAnswerPayload, Error>) -> Void
    ) {
        if let offerSession {
            offerSession.close()
            if isPending(offerSession) {
                pendingOffer = nil
                refreshEncodeCanvas()
            }
        }
        completion(.failure(error))
    }

    private func completeOffer(
        _ offerSession: WebRTCSession,
        answer: WebRTCAnswerPayload,
        _ completion: @escaping (Result<WebRTCAnswerPayload, Error>) -> Void
    ) {
        guard isPending(offerSession) else {
            failOffer(offerSession, makeError("WebRTC offer was superseded"), completion)
            return
        }
        pendingOffer = nil
        sessions[offerSession.id] = offerSession
        refreshEncodeCanvas()
        queue.asyncAfter(deadline: .now().advanced(by: .milliseconds(Self.connectionTimeoutMs))) {
            guard self.sessions[offerSession.id] === offerSession else { return }
            guard !offerSession.isConnected else { return }
            streamLog("[webrtc] Peer did not connect before deadline; closing orphaned session")
            offerSession.close()
            self.sessions.removeValue(forKey: offerSession.id)
            self.refreshFrameAcceptance()
            self.refreshEncodeCanvas()
        }
        completion(.success(answer))
    }

    private func activateSession(_ peerConnection: LKRTCPeerConnection) {
        queue.async {
            guard let session = self.sessions.values.first(where: { $0.peerConnection === peerConnection }) else {
                return
            }
            guard !session.isConnected else { return }
            session.isConnected = true
            self.refreshFrameAcceptance()
            if self.fixedPanel { self.requestIDR() }
            self.applySenderParameters(to: session)
            streamLog("[webrtc] Peer connected; activePeers=\(self.sessions.values.filter(\.isConnected).count)")
        }
    }

    private func isPending(_ offerSession: WebRTCSession) -> Bool {
        pendingOffer?.session === offerSession
    }

    private func closePendingOffer(sessionId: String) {
        guard let pending = pendingOffer, pending.session.id == sessionId else { return }
        pendingOffer = nil
        pending.session.close()
        refreshEncodeCanvas()
    }

    private func rememberCancelledSession(_ sessionId: String) {
        guard cancelledSessionIds.insert(sessionId).inserted else { return }
        cancelledSessionIdOrder.append(sessionId)
        if cancelledSessionIdOrder.count > 64 {
            cancelledSessionIds.remove(cancelledSessionIdOrder.removeFirst())
        }
    }

    private func attachVideoTrack(to peerConnection: LKRTCPeerConnection, session: WebRTCSession, codec: String?) {
        let transceiver = peerConnection.transceivers.first { $0.mediaType == .video }
            ?? createFallbackVideoTransceiver(on: peerConnection)
        guard let transceiver else {
            _ = peerConnection.add(videoTrack, streamIds: ["stream0"])
            streamLog("[webrtc] Could not find or create video transceiver; fell back to addTrack")
            return
        }

        transceiver.sender.track = videoTrack
        transceiver.sender.streamIds = ["stream0"]
        var directionError: NSError?
        transceiver.setDirection(.sendOnly, error: &directionError)
        if let directionError {
            streamLog("[webrtc] Failed to set video transceiver direction: \(directionError.localizedDescription)")
        }
        session.codecName = applyVideoCodecPreference(codec, to: transceiver)
        session.videoSender = transceiver.sender
        applySenderParameters(to: session)
    }

    /// The browser's offer decides whether an audio m-line exists; serve-sim decides whether
    /// it carries sound. Nil when the offer has no audio m-line, as from a browser before audio.
    // @ref LLP 0032#negotiation — without audio for this device, answer inactive and keep video.
    private func answerAudio(on peerConnection: LKRTCPeerConnection) -> LKRTCRtpTransceiver? {
        let audio = peerConnection.transceivers.filter { $0.mediaType == .audio }
        guard let transceiver = audio.first else { return nil }
        // One track per peer: any further audio m-line is answered inactive.
        for extra in audio.dropFirst() {
            var extraError: NSError?
            extra.setDirection(.inactive, error: &extraError)
        }
        var directionError: NSError?
        if audioFeed.isEnabled {
            transceiver.sender.track = audioTrack
            transceiver.sender.streamIds = ["stream0"]
            let codecs = factory.rtpSenderCapabilities(forKind: "audio").codecs
            let opus = codecs.filter { $0.name.caseInsensitiveCompare("opus") == .orderedSame }
            if !opus.isEmpty {
                do {
                    try transceiver.setCodecPreferences(
                        opus + codecs.filter { codec in !opus.contains { $0 === codec } }, error: ()
                    )
                } catch {
                    streamLog("[webrtc] Could not prefer Opus: \(error.localizedDescription)")
                }
            }
            transceiver.setDirection(.sendOnly, error: &directionError)
        } else {
            transceiver.setDirection(.inactive, error: &directionError)
        }
        if let directionError {
            streamLog("[webrtc] Failed to set audio transceiver direction: \(directionError.localizedDescription)")
        }
        return transceiver
    }

    /// An offer that cannot receive audio leaves the answer inactive even when serve-sim offers it.
    private static func sendsAudio(_ transceiver: LKRTCRtpTransceiver) -> Bool {
        var direction = LKRTCRtpTransceiverDirection.inactive
        guard transceiver.currentDirection(&direction) else { return false }
        return direction == .sendOnly || direction == .sendRecv
    }

    private func createFallbackVideoTransceiver(on peerConnection: LKRTCPeerConnection) -> LKRTCRtpTransceiver? {
        let initOptions = LKRTCRtpTransceiverInit()
        initOptions.direction = .sendOnly
        initOptions.streamIds = ["stream0"]
        return peerConnection.addTransceiver(with: videoTrack, init: initOptions)
    }

    private func iceServers(from payload: [WebRTCIceServerPayload]?) -> [LKRTCIceServer] {
        let servers = payload ?? defaultWebRTCIceServers
        return servers.flatMap { server in
            server.urls.map { url in
                LKRTCIceServer(
                    urlStrings: [url],
                    username: server.username,
                    credential: server.credential
                )
            }
        }
    }

    private func hasCredentialedTurnServer(_ payload: [WebRTCIceServerPayload]?) -> Bool {
        (payload ?? []).contains { server in
            guard
                let username = server.username, !username.isEmpty,
                let credential = server.credential, !credential.isEmpty
            else {
                return false
            }
            return server.urls.contains { $0.lowercased().hasPrefix("turn:") || $0.lowercased().hasPrefix("turns:") }
        }
    }

    private func iceServerSummary(_ payload: [WebRTCIceServerPayload]?) -> String {
        let servers = payload ?? defaultWebRTCIceServers
        let stunUrls = servers.flatMap { server in
            server.urls.filter { $0.lowercased().hasPrefix("stun:") }
        }.count
        let turnUrls = servers.flatMap { server in
            server.urls.filter { $0.lowercased().hasPrefix("turn:") || $0.lowercased().hasPrefix("turns:") }
        }.count
        let credentialedTurnServers = servers.filter { server in
            let hasCredentials = !(server.username ?? "").isEmpty && !(server.credential ?? "").isEmpty
            return hasCredentials && server.urls.contains {
                $0.lowercased().hasPrefix("turn:") || $0.lowercased().hasPrefix("turns:")
            }
        }.count
        return "servers=\(servers.count) stunUrls=\(stunUrls) turnUrls=\(turnUrls) credentialedTurnServers=\(credentialedTurnServers)"
    }

    private func iceCandidateCounts(in sdp: String) -> [String: Int] {
        var counts: [String: Int] = [:]
        for line in sdp.split(separator: "\n") {
            let trimmedLine = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmedLine.hasPrefix("a=candidate:") else { continue }
            let parts = trimmedLine.split(whereSeparator: { $0 == " " || $0 == "\t" })
            if let typeIndex = parts.firstIndex(of: "typ"), parts.indices.contains(parts.index(after: typeIndex)) {
                counts[String(parts[parts.index(after: typeIndex)]), default: 0] += 1
            } else {
                counts["unknown", default: 0] += 1
            }
        }
        return counts
    }

    private func iceCandidateCounts(in candidates: [LKRTCIceCandidate]) -> [String: Int] {
        var counts: [String: Int] = [:]
        for candidate in candidates {
            let candidateLine = candidate.sdp.hasPrefix("a=")
                ? candidate.sdp
                : "a=\(candidate.sdp)"
            let parts = candidateLine.split(whereSeparator: { $0 == " " || $0 == "\t" })
            if let typeIndex = parts.firstIndex(of: "typ"), parts.indices.contains(parts.index(after: typeIndex)) {
                counts[String(parts[parts.index(after: typeIndex)]), default: 0] += 1
            } else {
                counts["unknown", default: 0] += 1
            }
        }
        return counts
    }

    private func sdpWithGatheredCandidates(_ sdp: String, candidates: [LKRTCIceCandidate]) -> String {
        let newline = sdp.contains("\r\n") ? "\r\n" : "\n"
        var lines = sdp.components(separatedBy: newline)
        let hadTrailingNewline = lines.last == ""
        if hadTrailingNewline {
            lines.removeLast()
        }
        var existingCandidateLines: [Int: Set<String>] = [:]
        var sectionsNeedingEndMarker = Set<Int>()
        var currentSection = -1
        for line in lines {
            if line.hasPrefix("m=") {
                currentSection += 1
            } else if line.hasPrefix("a=candidate:"), currentSection >= 0 {
                existingCandidateLines[currentSection, default: []].insert(line)
                sectionsNeedingEndMarker.insert(currentSection)
            }
        }
        var sectionCandidates: [Int: [String]] = [:]

        for candidate in candidates {
            let candidateLine = candidate.sdp.hasPrefix("a=")
                ? candidate.sdp
                : "a=\(candidate.sdp)"
            guard let sectionIndex = mediaSectionIndex(
                in: lines,
                sdpMid: candidate.sdpMid,
                sdpMLineIndex: candidate.sdpMLineIndex
            ) else {
                streamLog("[webrtc] Ignoring ICE candidate without a valid media section")
                continue
            }
            sectionsNeedingEndMarker.insert(sectionIndex)
            guard existingCandidateLines[sectionIndex, default: []].insert(candidateLine).inserted else {
                continue
            }
            sectionCandidates[sectionIndex, default: []].append(candidateLine)
        }

        for sectionIndex in sectionsNeedingEndMarker.sorted(by: >) {
            let sectionRange = mediaSectionRange(in: lines, sectionIndex: sectionIndex)
            let insertIndex = endOfCandidatesIndex(in: lines, range: sectionRange) ?? sectionRange.upperBound
            var insertedLines = sectionCandidates[sectionIndex] ?? []
            if endOfCandidatesIndex(in: lines, range: sectionRange) == nil {
                insertedLines.append("a=end-of-candidates")
            }
            guard !insertedLines.isEmpty else { continue }
            lines.insert(contentsOf: insertedLines, at: insertIndex)
        }

        let body = lines.joined(separator: newline)
        return hadTrailingNewline ? "\(body)\(newline)" : body
    }

    private func mediaSectionIndex(
        in lines: [String],
        sdpMid: String?,
        sdpMLineIndex: Int32
    ) -> Int? {
        let sectionCount = lines.reduce(into: 0) { count, line in
            if line.hasPrefix("m=") { count += 1 }
        }
        if let sdpMid {
            var currentSection = -1
            for line in lines {
                if line.hasPrefix("m=") {
                    currentSection += 1
                } else if line == "a=mid:\(sdpMid)", currentSection >= 0 {
                    return currentSection
                }
            }
        }
        let candidateIndex = Int(sdpMLineIndex)
        if candidateIndex >= 0, candidateIndex < sectionCount {
            return candidateIndex
        }
        return sectionCount == 1 ? 0 : nil
    }

    private func mediaSectionRange(in lines: [String], sectionIndex: Int) -> Range<Int> {
        var currentSection = -1
        var start = lines.count
        for (index, line) in lines.enumerated() where line.hasPrefix("m=") {
            currentSection += 1
            if currentSection == sectionIndex {
                start = index
            } else if currentSection > sectionIndex, start < lines.count {
                return start..<index
            }
        }
        if start < lines.count {
            return start..<lines.count
        }
        return lines.count..<lines.count
    }

    private func endOfCandidatesIndex(in lines: [String], range: Range<Int>) -> Int? {
        for index in range {
            if lines[index] == "a=end-of-candidates" {
                return index
            }
        }
        return nil
    }

    private func applyVideoCodecPreference(_ codec: String?, to transceiver: LKRTCRtpTransceiver) -> String {
        let requestedName = Self.preferredVideoCodecName(codec)
        var preferredName = requestedName
        if requestedName == "H264", !h264WebRTCSupport.allowed {
            preferredName = "VP8"
            streamLog(
                "[webrtc] H.264 requested but disabled (\(h264WebRTCSupport.reason ?? "unsupported runtime")); " +
                "preferring VP8"
            )
        }
        let capabilities = factory.rtpSenderCapabilities(forKind: "video")
        // VP8/VP9 do not need VideoToolbox. Avoid running the synchronous H.264
        // capability probe on VMs unless H.264 was actually requested.
        let usableCodecs = requestedName == "H264" && !h264WebRTCSupport.allowed
            ? capabilities.codecs.filter { !Self.codecCapability($0, matches: "H264") }
            : capabilities.codecs
        let preferredCodecs = usableCodecs.filter {
            $0.name.caseInsensitiveCompare(preferredName) == .orderedSame ||
                $0.mimeType.caseInsensitiveCompare("video/\(preferredName)") == .orderedSame
        }
        guard !preferredCodecs.isEmpty else {
            streamLog("[webrtc] No sender codec capability found for \(preferredName); using default order")
            return preferredName
        }
        let remainingCodecs = usableCodecs.filter { capability in
            !preferredCodecs.contains { $0 === capability }
        }
        let orderedCodecs = preferredCodecs + remainingCodecs
        do {
            try transceiver.setCodecPreferences(orderedCodecs, error: ())
        } catch {
            streamLog("[webrtc] Failed to set codec preferences: \(error.localizedDescription)")
        }
        streamLog("[webrtc] Preferred video codec: \(preferredName)")
        return preferredName
    }

    private func applySenderParameters(to session: WebRTCSession) {
        guard let sender = session.videoSender else { return }
        let parameters = sender.parameters
        let encodings = parameters.encodings.isEmpty
            ? [LKRTCRtpEncodingParameters()]
            : parameters.encodings
        let bitratePolicy = WebRTCBitratePolicy(targetBitsPerSecond: targetBitrate)
        let maxBitrate = NSNumber(value: bitratePolicy.maximumBitsPerSecond)
        let minBitrate = NSNumber(value: bitratePolicy.minimumBitsPerSecond)
        let senderFramesPerSecond = frameRatePolicy.senderFramesPerSecond
        let levelIdc = session.h264LevelIdc ?? H264LevelPolicy.defaultLevelIdc
        // The list is empty until the answer is set, so the first apply uses the requested
        // name and the re-apply after connection settles on the negotiated one.
        let negotiatedName = StreamCodecPolicy.mediaCodecName(from: parameters.codecs.map(\.name))
        let codecName = negotiatedName ?? session.codecName
        if let negotiatedName, negotiatedName != session.codecName {
            session.codecName = negotiatedName
            // Every H.264 viewer's level bounds the shared canvas, so a viewer whose sender turned
            // out to send another codec than the answer's first payload changes it.
            refreshEncodeCanvas()
        }
        let encodeMaxLongEdge = StreamEncodePolicy.encodeMaxLongEdge(
            configuredMaxDimension: maxDimension,
            codecName: codecName,
            sourceWidth: lastOutputWidth,
            sourceHeight: lastOutputHeight,
            levelIdc: levelIdc
        )
        session.appliedLevelMaxLongEdge = StreamEncodePolicy.levelMaxLongEdge(
            codecName: codecName,
            sourceWidth: lastOutputWidth,
            sourceHeight: lastOutputHeight,
            levelIdc: levelIdc
        )
        // Native is the request when no size was picked, and the one the level clamps hardest.
        let requestedLongEdge = maxDimension > 0 ? maxDimension : sourceLongEdge
        if encodeMaxLongEdge > 0, encodeMaxLongEdge < requestedLongEdge {
            streamLog(
                "[webrtc] requested \(requestedLongEdge) exceeds what H.264 level "
                    + "\(levelIdc) allows; encoding at \(encodeMaxLongEdge)"
            )
        }
        let sharedH264 = h264WebRTCSupport.allowed && StreamCodecPolicy.isH264(codecName)
        let scaleResolutionDownBy = !sharedH264 && encodeMaxLongEdge > 0 && sourceLongEdge > encodeMaxLongEdge
            ? Double(sourceLongEdge) / Double(encodeMaxLongEdge)
            : 1.0
        for encoding in encodings {
            encoding.isActive = true
            encoding.maxBitrateBps = maxBitrate
            encoding.minBitrateBps = minBitrate
            encoding.maxFramerate = senderFramesPerSecond.map { NSNumber(value: $0) }
            encoding.scaleResolutionDownBy = NSNumber(value: scaleResolutionDownBy)
        }
        parameters.encodings = encodings
        // Balanced spends some of a shortfall on frame rate. Holding frame rate outright takes
        // a 1206-wide surface to 300x654, where UI text is unreadable.
        parameters.degradationPreference = NSNumber(value: (
            sharedH264 ? LKRTCDegradationPreference.maintainResolution : .balanced
        ).rawValue)
        sender.parameters = parameters
        // Read back: assigning `scaleResolutionDownBy` is not proof libwebrtc kept it.
        let appliedScale = sender.parameters.encodings.first?.scaleResolutionDownBy?.doubleValue
        let bweUpdated = session.peerConnection.setBweMinBitrateBps(
            minBitrate,
            currentBitrateBps: maxBitrate,
            maxBitrateBps: maxBitrate
        )
        streamLog(
            "[webrtc] Sender parameters pacerFps=\(frameRatePolicy.outputFramesPerSecond) " +
            "senderFpsCap=none " +
            "minBitrate=\(minBitrate) " +
            "maxBitrate=\(maxBitrate) maxDimension=\(maxDimension) " +
            "encodeMaxLongEdge=\(encodeMaxLongEdge) level=\(levelIdc) " +
            "scaleDown=\(String(format: "%.3f", scaleResolutionDownBy)) " +
            "applied=\(appliedScale.map { String(format: "%.3f", $0) } ?? "nil") " +
            "encodings=\(encodings.count) " +
            "bweUpdated=\(bweUpdated)"
        )
    }

    private func clearSession(_ peerConnection: LKRTCPeerConnection?) {
        queue.async {
            if let pending = self.pendingOffer, pending.session.peerConnection === peerConnection {
                self.pendingOffer = nil
                pending.session.close()
                pending.completion(.failure(self.makeError("WebRTC peer connection closed during signaling")))
                self.refreshEncodeCanvas()
                return
            }
            guard let entry = self.sessions.first(where: { $0.value.peerConnection === peerConnection }) else {
                return
            }
            let session = entry.value
            session.close()
            self.sessions.removeValue(forKey: entry.key)
            self.refreshFrameAcceptance()
            self.refreshEncodeCanvas()
            streamLog("[webrtc] Peer connection closed; activePeers=\(self.sessions.values.filter(\.isConnected).count)")
        }
    }

    private func senderCodecSummary() -> String {
        let names = factory.rtpSenderCapabilities(forKind: "video").codecs.map { capability in
            capability.mimeType.isEmpty ? capability.name : capability.mimeType
        }
        return names.joined(separator: ",")
    }

    private func makeError(_ message: String) -> Error {
        NSError(domain: "serve-sim.webrtc", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private func shouldLogFrame(_ count: Int64) -> Bool {
        count <= 5 || count % 120 == 0
    }

    private static func preferredVideoCodecName(_ codec: String?) -> String {
        switch codec?.lowercased() {
        case "vp8":
            return "VP8"
        case "vp9":
            return "VP9"
        default:
            return "H264"
        }
    }

    private static func codecCapability(_ capability: LKRTCRtpCodecCapability, matches name: String) -> Bool {
        capability.name.caseInsensitiveCompare(name) == .orderedSame ||
            capability.mimeType.caseInsensitiveCompare("video/\(name)") == .orderedSame
    }

    private static func isBiPlanar420(_ pixelFormat: OSType) -> Bool {
        pixelFormat == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange ||
            pixelFormat == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    }

    private func h264FrameMode() -> H264WebRTCFrameMode {
        if let h264FrameModeOverride {
            return h264FrameModeOverride
        }
        return h264WebRTCSupport.usesHardware == false ? .bgra : .nv12
    }

    private func h264FrameModeDescription() -> String {
        let source = h264FrameModeOverride == nil ? "auto" : "env"
        return "\(h264FrameMode().rawValue)(\(source))"
    }

    private func h264SupportDescription() -> String {
        h264WebRTCSupport.allowed
            ? "enabled(\(h264WebRTCSupport.probeSummary))"
            : "disabled(\(h264WebRTCSupport.reason ?? "unsupported runtime"))"
    }

    private static func detectH264WebRTCSupport() -> WebRTCH264Support {
        let environment = ProcessInfo.processInfo.environment
        if envFlagEnabled(environment["SERVE_SIM_DISABLE_WEBRTC_H264"]) {
            return WebRTCH264Support(
                allowed: false,
                reason: "disabled by SERVE_SIM_DISABLE_WEBRTC_H264",
                encoderID: nil,
                usesHardware: nil,
                probed: false,
                probeSummary: "disabled by environment"
            )
        }
        if envFlagEnabled(environment["SERVE_SIM_ALLOW_VM_H264_WEBRTC"]) ||
            envFlagEnabled(environment["SERVE_SIM_FORCE_WEBRTC_H264"]) {
            return WebRTCH264Support(
                allowed: true,
                reason: nil,
                encoderID: nil,
                usesHardware: nil,
                probed: false,
                probeSummary: "forced by environment"
            )
        }
        let probe = probeVideoToolboxH264Encoder()
        if probe.encodedFrame {
            return WebRTCH264Support(
                allowed: true,
                reason: nil,
                encoderID: probe.encoderID,
                usesHardware: probe.usesHardware,
                probed: true,
                probeSummary: probe.summary
            )
        }
        let modelPrefix = sysctlString("hw.model").map { " on \($0)" } ?? ""
        return WebRTCH264Support(
            allowed: false,
            reason: "VideoToolbox H.264 probe failed\(modelPrefix): \(probe.summary)",
            encoderID: probe.encoderID,
            usesHardware: probe.usesHardware,
            probed: true,
            probeSummary: probe.summary
        )
    }

    private static func probeVideoToolboxH264Encoder() -> H264VideoToolboxProbe {
        let width: Int32 = 64
        let height: Int32 = 64
        let attrs: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
            kCVPixelBufferWidthKey as String: Int(width),
            kCVPixelBufferHeightKey as String: Int(height),
            kCVPixelBufferIOSurfacePropertiesKey as String: [:],
        ]
        var session: VTCompressionSession?
        let createStatus = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: width,
            height: height,
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: nil,
            imageBufferAttributes: attrs as CFDictionary,
            compressedDataAllocator: nil,
            outputCallback: nil,
            refcon: nil,
            compressionSessionOut: &session
        )
        guard createStatus == noErr, let session else {
            return H264VideoToolboxProbe(
                encodedFrame: false,
                encoderID: nil,
                usesHardware: nil,
                summary: "createStatus=\(createStatus)"
            )
        }
        defer { VTCompressionSessionInvalidate(session) }

        _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
        _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: 30))

        let prepareStatus = VTCompressionSessionPrepareToEncodeFrames(session)
        let encoderID = vtSessionStringProperty(session, key: kVTCompressionPropertyKey_EncoderID)
        let usesHardware = inferredHardwareAcceleration(
            encoderID: encoderID,
            reported: vtSessionBoolProperty(session, key: kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder)
        )
        guard prepareStatus == noErr else {
            return H264VideoToolboxProbe(
                encodedFrame: false,
                encoderID: encoderID,
                usesHardware: usesHardware,
                summary: "encoderID=\(encoderID ?? "unknown") prepareStatus=\(prepareStatus)"
            )
        }

        guard let pixelBuffer = makeH264ProbePixelBuffer(width: Int(width), height: Int(height)) else {
            return H264VideoToolboxProbe(
                encodedFrame: false,
                encoderID: encoderID,
                usesHardware: usesHardware,
                summary: "encoderID=\(encoderID ?? "unknown") pixelBufferAllocationFailed"
            )
        }
        let semaphore = DispatchSemaphore(value: 0)
        var callbackStatus: OSStatus?
        var producedSample = false
        let encodeStatus = VTCompressionSessionEncodeFrame(
            session,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: CMTime(value: 0, timescale: 30),
            duration: CMTime(value: 1, timescale: 30),
            frameProperties: nil,
            infoFlagsOut: nil
        ) { status, _, sampleBuffer in
            callbackStatus = status
            producedSample = status == noErr && sampleBuffer.map(CMSampleBufferDataIsReady) == true
            semaphore.signal()
        }
        let completeStatus = VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
        let completed = semaphore.wait(timeout: .now() + .milliseconds(750)) == .success
        let encodedFrame = encodeStatus == noErr &&
            completeStatus == noErr &&
            completed &&
            callbackStatus == noErr &&
            producedSample
        let hardwareSummary = usesHardware.map { "hardware=\($0)" } ?? "hardware=unknown"
        return H264VideoToolboxProbe(
            encodedFrame: encodedFrame,
            encoderID: encoderID,
            usesHardware: usesHardware,
            summary: "encoderID=\(encoderID ?? "unknown") \(hardwareSummary) " +
                "encodeStatus=\(encodeStatus) completeStatus=\(completeStatus) " +
                "callbackStatus=\(callbackStatus.map(String.init) ?? "missing") " +
                "sample=\(producedSample)"
        )
    }

    private static func makeH264ProbePixelBuffer(width: Int, height: Int) -> CVPixelBuffer? {
        let attrs: [String: Any] = [
            kCVPixelBufferIOSurfacePropertiesKey as String: [:],
        ]
        var pixelBuffer: CVPixelBuffer?
        let status = CVPixelBufferCreate(
            kCFAllocatorDefault,
            width,
            height,
            kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
            attrs as CFDictionary,
            &pixelBuffer
        )
        guard status == kCVReturnSuccess, let pixelBuffer else { return nil }
        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }
        guard
            let yAddress = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0),
            let cbCrAddress = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 1)
        else {
            return nil
        }
        let yStride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
        let cbCrStride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 1)
        let yPointer = yAddress.assumingMemoryBound(to: UInt8.self)
        let cbCrPointer = cbCrAddress.assumingMemoryBound(to: UInt8.self)
        for row in 0..<height {
            let rowPointer = yPointer.advanced(by: row * yStride)
            for column in 0..<width {
                rowPointer[column] = UInt8((row + column) & 0xff)
            }
        }
        for row in 0..<(height / 2) {
            let rowPointer = cbCrPointer.advanced(by: row * cbCrStride)
            for column in stride(from: 0, to: width, by: 2) {
                rowPointer[column] = 128
                rowPointer[column + 1] = 128
            }
        }
        return pixelBuffer
    }

    private static func h264FrameModeOverride() -> H264WebRTCFrameMode? {
        guard let raw = ProcessInfo.processInfo.environment["SERVE_SIM_WEBRTC_H264_FRAME_MODE"]?.lowercased() else {
            return nil
        }
        switch raw {
        case "bgra", "native-bgra":
            return .bgra
        case "i420":
            return .i420
        case "nv12", "native", "cvpixelbuffer":
            return .nv12
        default:
            streamLog("[webrtc] Ignoring invalid SERVE_SIM_WEBRTC_H264_FRAME_MODE=\(raw); expected bgra, i420, or nv12")
            return nil
        }
    }

    private static func vtSessionStringProperty(_ session: VTCompressionSession, key: CFString) -> String? {
        var value: CFTypeRef?
        let status = withUnsafeMutablePointer(to: &value) { pointer in
            VTSessionCopyProperty(session, key: key, allocator: kCFAllocatorDefault, valueOut: pointer)
        }
        guard status == noErr, let value else { return nil }
        return String(describing: value)
    }

    private static func vtSessionBoolProperty(_ session: VTCompressionSession, key: CFString) -> Bool? {
        var value: CFTypeRef?
        let status = withUnsafeMutablePointer(to: &value) { pointer in
            VTSessionCopyProperty(session, key: key, allocator: kCFAllocatorDefault, valueOut: pointer)
        }
        guard status == noErr, let value else { return nil }
        if CFGetTypeID(value) == CFBooleanGetTypeID() {
            return CFBooleanGetValue((value as! CFBoolean))
        }
        return (value as? NSNumber)?.boolValue
    }

    private static func inferredHardwareAcceleration(encoderID: String?, reported: Bool?) -> Bool? {
        if let reported { return reported }
        guard let encoderID else { return nil }
        let normalized = encoderID.lowercased()
        if normalized.contains("paravirtualized") || normalized.contains(".ave.") {
            return true
        }
        if normalized.contains("com.apple.videotoolbox.videoencoder.h264") {
            return false
        }
        return nil
    }

    private static func envFlagEnabled(_ value: String?) -> Bool {
        switch value?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "1", "true", "yes", "on":
            return true
        default:
            return false
        }
    }

    private static func sysctlString(_ name: String) -> String? {
        var size = 0
        guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 1 else { return nil }
        var buffer = [CChar](repeating: 0, count: size)
        guard sysctlbyname(name, &buffer, &size, nil, 0) == 0 else { return nil }
        return String(cString: buffer)
    }
}

private struct WebRTCH264Support {
    let allowed: Bool
    let reason: String?
    let encoderID: String?
    let usesHardware: Bool?
    /// False when the environment decided without running the VideoToolbox probe.
    let probed: Bool
    let probeSummary: String
}

private struct H264VideoToolboxProbe {
    let encodedFrame: Bool
    let encoderID: String?
    let usesHardware: Bool?
    let summary: String
}

private enum H264WebRTCFrameMode: String {
    case bgra
    case i420
    case nv12
}

private final class H264WebRTCPixelBufferConverter {
    private var pool: CVPixelBufferPool?
    private var width = 0
    private var height = 0
    private var conversionInfo = vImage_ARGBToYpCbCr()
    private var conversionReady = false
    private(set) var lastDurationMs = 0.0

    init() {
        var pixelRange = vImage_YpCbCrPixelRange(
            Yp_bias: 0,
            CbCr_bias: 128,
            YpRangeMax: 255,
            CbCrRangeMax: 255,
            YpMax: 255,
            YpMin: 1,
            CbCrMax: 255,
            CbCrMin: 0
        )
        let status = vImageConvert_ARGBToYpCbCr_GenerateConversion(
            kvImage_ARGBToYpCbCrMatrix_ITU_R_709_2,
            &pixelRange,
            &conversionInfo,
            kvImageARGB8888,
            kvImage420Yp8_CbCr8,
            vImage_Flags(kvImageNoFlags)
        )
        conversionReady = status == kvImageNoError
        if !conversionReady {
            streamLog("[webrtc] H.264 NV12 conversion setup failed status=\(status)")
        }
    }

    func convert(_ source: CVPixelBuffer) -> CVPixelBuffer? {
        guard conversionReady else { return nil }
        let sourceFormat = CVPixelBufferGetPixelFormatType(source)
        guard sourceFormat == kCVPixelFormatType_32BGRA else {
            streamLog("[webrtc] H.264 NV12 conversion unsupported input format=\(pixelFormatDescription(sourceFormat))")
            return nil
        }
        let sourceWidth = CVPixelBufferGetWidth(source)
        let sourceHeight = CVPixelBufferGetHeight(source)
        guard sourceWidth > 1, sourceHeight > 1 else { return nil }
        guard let output = makePixelBuffer(width: sourceWidth, height: sourceHeight) else { return nil }

        CVPixelBufferLockBaseAddress(source, .readOnly)
        CVPixelBufferLockBaseAddress(output, [])
        defer {
            CVPixelBufferUnlockBaseAddress(output, [])
            CVPixelBufferUnlockBaseAddress(source, .readOnly)
        }
        guard
            let sourceAddress = CVPixelBufferGetBaseAddress(source),
            CVPixelBufferGetPlaneCount(output) >= 2,
            let yAddress = CVPixelBufferGetBaseAddressOfPlane(output, 0),
            let cbCrAddress = CVPixelBufferGetBaseAddressOfPlane(output, 1)
        else {
            return nil
        }

        var sourceBuffer = vImage_Buffer(
            data: sourceAddress,
            height: vImagePixelCount(sourceHeight),
            width: vImagePixelCount(sourceWidth),
            rowBytes: CVPixelBufferGetBytesPerRow(source)
        )
        var yBuffer = vImage_Buffer(
            data: yAddress,
            height: vImagePixelCount(CVPixelBufferGetHeightOfPlane(output, 0)),
            width: vImagePixelCount(CVPixelBufferGetWidthOfPlane(output, 0)),
            rowBytes: CVPixelBufferGetBytesPerRowOfPlane(output, 0)
        )
        var cbCrBuffer = vImage_Buffer(
            data: cbCrAddress,
            height: vImagePixelCount(CVPixelBufferGetHeightOfPlane(output, 1)),
            width: vImagePixelCount(CVPixelBufferGetWidthOfPlane(output, 1)),
            rowBytes: CVPixelBufferGetBytesPerRowOfPlane(output, 1)
        )
        var bgraPermuteMap: [UInt8] = [3, 2, 1, 0]
        let startNs = DispatchTime.now().uptimeNanoseconds
        let status = vImageConvert_ARGB8888To420Yp8_CbCr8(
            &sourceBuffer,
            &yBuffer,
            &cbCrBuffer,
            &conversionInfo,
            &bgraPermuteMap,
            vImage_Flags(kvImageNoFlags)
        )
        lastDurationMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
        guard status == kvImageNoError else {
            streamLog("[webrtc] H.264 NV12 conversion failed status=\(status)")
            return nil
        }
        attachColorMetadata(to: output)
        return output
    }

    private func makePixelBuffer(width nextWidth: Int, height nextHeight: Int) -> CVPixelBuffer? {
        if pool == nil || width != nextWidth || height != nextHeight {
            width = nextWidth
            height = nextHeight
            let attrs: [String: Any] = [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
                kCVPixelBufferWidthKey as String: nextWidth,
                kCVPixelBufferHeightKey as String: nextHeight,
                kCVPixelBufferIOSurfacePropertiesKey as String: [:],
                kCVPixelBufferMetalCompatibilityKey as String: true,
            ]
            var newPool: CVPixelBufferPool?
            let status = CVPixelBufferPoolCreate(kCFAllocatorDefault, nil, attrs as CFDictionary, &newPool)
            guard status == kCVReturnSuccess, let newPool else {
                streamLog("[webrtc] H.264 NV12 pixel buffer pool create failed status=\(status) size=\(nextWidth)x\(nextHeight)")
                pool = nil
                return nil
            }
            pool = newPool
            streamLog("[webrtc] H.264 NV12 pixel buffer pool ready size=\(nextWidth)x\(nextHeight)")
        }
        guard let pool else { return nil }
        var output: CVPixelBuffer?
        let status = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &output)
        guard status == kCVReturnSuccess, let output else {
            streamLog("[webrtc] H.264 NV12 pixel buffer allocation failed status=\(status)")
            return nil
        }
        return output
    }

    private func attachColorMetadata(to pixelBuffer: CVPixelBuffer) {
        CVBufferSetAttachment(
            pixelBuffer,
            kCVImageBufferYCbCrMatrixKey,
            kCVImageBufferYCbCrMatrix_ITU_R_709_2,
            .shouldPropagate
        )
        CVBufferSetAttachment(
            pixelBuffer,
            kCVImageBufferColorPrimariesKey,
            kCVImageBufferColorPrimaries_ITU_R_709_2,
            .shouldPropagate
        )
        CVBufferSetAttachment(
            pixelBuffer,
            kCVImageBufferTransferFunctionKey,
            kCVImageBufferTransferFunction_sRGB,
            .shouldPropagate
        )
    }
}

private func pixelFormatDescription(_ pixelFormat: OSType) -> String {
    var value = pixelFormat.bigEndian
    let text = withUnsafeBytes(of: &value) { rawBuffer -> String in
        let bytes = rawBuffer.map { byte -> UInt8 in
            if byte >= 32 && byte <= 126 {
                return byte
            }
            return UInt8(ascii: ".")
        }
        return String(bytes: bytes, encoding: .ascii) ?? "\(pixelFormat)"
    }
    return "\(text)(\(pixelFormat))"
}

private struct WebRTCSessionSnapshot {
    let id: String
    let codecName: String
    let isConnected: Bool
    let peerConnection: LKRTCPeerConnection
    let sourceLongEdge: Int
    let levelMaxLongEdge: Int

    init(_ session: WebRTCSession, sourceLongEdge: Int) {
        id = session.id
        codecName = session.codecName
        isConnected = session.isConnected
        peerConnection = session.peerConnection
        self.sourceLongEdge = sourceLongEdge
        levelMaxLongEdge = session.appliedLevelMaxLongEdge ?? 0
    }
}

private final class WebRTCSession {
    let id: String
    let peerConnection: LKRTCPeerConnection
    let delegate: WebRTCSessionDelegate
    var videoSender: LKRTCRtpSender?
    var codecName = "H264"
    var isConnected = false
    /// The applied answer sends audio to this peer.
    var audioAccepted = false
    /// `level_idc` the peer advertised for H.264.
    var h264LevelIdc: Int?
    /// Long edge the negotiated H.264 level allowed at the last apply, nil when none bound.
    var appliedLevelMaxLongEdge: Int?
    private let iceGatheringTimeout: DispatchTimeInterval = .milliseconds(3_000)

    init(id: String, peerConnection: LKRTCPeerConnection, delegate: WebRTCSessionDelegate) {
        self.id = id
        self.peerConnection = peerConnection
        self.delegate = delegate
    }

    func waitForIceGathering(_ completion: @escaping (Bool) -> Void) {
        let lock = NSLock()
        var finished = false
        let finish = { [weak delegate] (completed: Bool) in
            lock.lock()
            if finished {
                lock.unlock()
                return
            }
            finished = true
            delegate?.setIceGatheringCompleteHandler(nil)
            lock.unlock()
            completion(completed)
        }
        delegate.setIceGatheringCompleteHandler {
            finish(true)
        }
        if peerConnection.iceGatheringState == .complete {
            finish(true)
            return
        }
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + iceGatheringTimeout) {
            finish(false)
        }
    }

    func close() {
        peerConnection.close()
    }
}

private final class WebRTCSessionDelegate: NSObject, LKRTCPeerConnectionDelegate {
    weak var peerConnection: LKRTCPeerConnection?
    private let onConnected: (LKRTCPeerConnection) -> Void
    private let onClosed: (LKRTCPeerConnection) -> Void
    private let iceGatheringCompleteHandlerLock = NSLock()
    private var iceGatheringCompleteHandler: (() -> Void)?
    private let candidatesLock = NSLock()
    private var generatedCandidates: [LKRTCIceCandidate] = []

    init(
        onConnected: @escaping (LKRTCPeerConnection) -> Void,
        onClosed: @escaping (LKRTCPeerConnection) -> Void
    ) {
        self.onConnected = onConnected
        self.onClosed = onClosed
    }

    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange stateChanged: LKRTCSignalingState) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didAdd stream: LKRTCMediaStream) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didRemove stream: LKRTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ peerConnection: LKRTCPeerConnection) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange newState: LKRTCIceConnectionState) {
        streamLog("[webrtc] ICE connection state: \(newState.rawValue)")
        if newState == .failed || newState == .closed {
            onClosed(peerConnection)
        } else if newState == .disconnected {
            closeIfStillDisconnected(peerConnection)
        }
    }
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange newState: LKRTCPeerConnectionState) {
        streamLog("[webrtc] Peer connection state: \(newState.rawValue)")
        if newState == .connected {
            onConnected(peerConnection)
        } else if newState == .failed || newState == .closed {
            onClosed(peerConnection)
        } else if newState == .disconnected {
            closeIfStillDisconnected(peerConnection)
        }
    }
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange newState: LKRTCIceGatheringState) {
        streamLog("[webrtc] ICE gathering state: \(newState.rawValue)")
        if newState == .complete {
            let completion = consumeIceGatheringCompleteHandler()
            completion?()
        }
    }
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didGenerate candidate: LKRTCIceCandidate) {
        candidatesLock.lock()
        generatedCandidates.append(candidate)
        candidatesLock.unlock()
        streamLog("[webrtc] ICE candidate gathered: \(candidateSummary(candidate))")
    }
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didRemove candidates: [LKRTCIceCandidate]) {}
    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didChangeLocalCandidate local: LKRTCIceCandidate,
        remoteCandidate remote: LKRTCIceCandidate,
        lastReceivedMs: Int32,
        changeReason: String
    ) {
        streamLog("[webrtc] ICE selected pair: local=\(candidateSummary(local)) remote=\(candidateSummary(remote)) reason=\(changeReason) lastReceivedMs=\(lastReceivedMs)")
    }
    func peerConnection(
        _ peerConnection: LKRTCPeerConnection,
        didFailToGatherIceCandidate event: LKRTCIceCandidateErrorEvent
    ) {
        streamLog("[webrtc] ICE candidate error: url=\(event.url) code=\(event.errorCode) text=\(event.errorText)")
    }
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didOpen dataChannel: LKRTCDataChannel) {
        streamLog("[webrtc] Closing unsupported data channel: \(dataChannel.label)")
        dataChannel.close()
    }

    func generatedCandidatesSnapshot() -> [LKRTCIceCandidate] {
        candidatesLock.lock()
        let candidates = generatedCandidates
        candidatesLock.unlock()
        return candidates
    }

    func setIceGatheringCompleteHandler(_ handler: (() -> Void)?) {
        iceGatheringCompleteHandlerLock.lock()
        iceGatheringCompleteHandler = handler
        iceGatheringCompleteHandlerLock.unlock()
    }

    private func consumeIceGatheringCompleteHandler() -> (() -> Void)? {
        iceGatheringCompleteHandlerLock.lock()
        let handler = iceGatheringCompleteHandler
        iceGatheringCompleteHandler = nil
        iceGatheringCompleteHandlerLock.unlock()
        return handler
    }

    private func candidateSummary(_ candidate: LKRTCIceCandidate) -> String {
        let parts = candidate.sdp.split(whereSeparator: { $0 == " " || $0 == "\t" })
        let protocolName = parts.indices.contains(2) ? String(parts[2]).lowercased() : "?"
        let address = parts.indices.contains(4) ? String(parts[4]) : "?"
        let port = parts.indices.contains(5) ? String(parts[5]) : "?"
        let type: String
        if let typeIndex = parts.firstIndex(of: "typ"), parts.indices.contains(parts.index(after: typeIndex)) {
            type = String(parts[parts.index(after: typeIndex)])
        } else {
            type = "unknown"
        }
        let server = candidate.serverUrl?.isEmpty == false ? " server=\(candidate.serverUrl!)" : ""
        return "type=\(type) protocol=\(protocolName) address=\(address) port=\(port)\(server)"
    }

    private func closeIfStillDisconnected(_ peerConnection: LKRTCPeerConnection) {
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 10) { [weak self, weak peerConnection] in
            guard let self, let peerConnection else { return }
            if peerConnection.connectionState == .disconnected || peerConnection.iceConnectionState == .disconnected {
                self.onClosed(peerConnection)
            }
        }
    }
}
