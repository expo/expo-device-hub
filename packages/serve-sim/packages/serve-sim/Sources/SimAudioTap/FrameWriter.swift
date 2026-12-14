import Darwin
import Foundation

/// Cuts a stream of 48 kHz stereo samples into whole 10 ms chunks.
struct ChunkBuffer {
  private(set) var samples: [Float] = []
  private let chunkSamples = OutputFormat.framesPerChunk * OutputFormat.channels

  mutating func append(_ more: [Float]) { samples.append(contentsOf: more) }

  mutating func append(_ source: UnsafePointer<Float>, frames: Int) {
    samples.append(contentsOf: UnsafeBufferPointer(start: source, count: frames * 2))
  }

  /// Removes and returns every whole chunk, in order.
  mutating func takeChunks() -> [[Float]] {
    var chunks: [[Float]] = []
    var offset = 0
    while samples.count - offset >= chunkSamples {
      chunks.append(Array(samples[offset..<offset + chunkSamples]))
      offset += chunkSamples
    }
    if offset > 0 { samples.removeFirst(offset) }
    return chunks
  }

  /// Removes a partial chunk and returns it padded with silence, so it plays before a gap, not after.
  mutating func takePadded() -> [Float]? {
    guard !samples.isEmpty, samples.count < chunkSamples else { return nil }
    defer { samples.removeAll(keepingCapacity: true) }
    return samples + [Float](repeating: 0, count: chunkSamples - samples.count)
  }
}

/// Drains the ring to stdout on its own thread, so a slow reader never reaches the
/// producer. It writes whole 3,840-byte chunks only. If the producer stops (the
/// IOProc stalls), it writes silence at real-time pace so the stream keeps its clock.
final class FrameWriter {
  /// More than this much waiting audio means the reader fell behind: drop the oldest.
  static let maxBacklogSeconds = 0.2
  /// What is left after a drop.
  static let keepSeconds = 0.1
  /// No producer data for this long counts as a stall, or for two of the producer's
  /// largest writes if that is longer: a producer with 85 ms buffers has 85 ms gaps.
  static let stallNanoseconds: UInt64 = 50_000_000
  static let chunkNanoseconds: UInt64 = 10_000_000
  /// When silence falls further behind the clock than this (stdout was blocked), skip the rest.
  static let maxSilenceDebtNanoseconds: UInt64 = 100_000_000

  private let ring: AudioRing
  private let inputRate: Double
  private let resampler: Resampler?
  /// Backlog limits in ring frames, which are at the producer's rate.
  private let maxBacklog: Int
  private let keep: Int
  private let fd: Int32
  private let onFirstAudio: () -> Void
  private let onClosed: () -> Void
  private let wake = DispatchSemaphore(value: 0)
  /// 1 while a wake signal is outstanding, so many producer writes give one signal, not a backlog of them.
  private let wakePending: UnsafeMutablePointer<UInt64> = {
    let flag = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    flag.initialize(to: 0)
    return flag
  }()
  private let finished = DispatchSemaphore(value: 0)
  private let stopping: UnsafeMutablePointer<UInt64> = {
    let flag = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
    flag.initialize(to: 0)
    return flag
  }()
  private var thread: Thread?

  /// `inputRate` is the producer's rate; anything but 48 kHz goes through a resampler.
  init?(
    ring: AudioRing, inputRate: Double, fd: Int32 = 1,
    onFirstAudio: @escaping () -> Void, onClosed: @escaping () -> Void
  ) {
    guard inputRate.isFinite, inputRate >= 8_000, inputRate <= 384_000 else { return nil }
    self.ring = ring
    self.inputRate = inputRate
    self.fd = fd
    self.onFirstAudio = onFirstAudio
    self.onClosed = onClosed
    maxBacklog = min(Int(inputRate * FrameWriter.maxBacklogSeconds), ring.safeSpan)
    keep = min(Int(inputRate * FrameWriter.keepSeconds), maxBacklog)
    if inputRate == OutputFormat.sampleRate {
      resampler = nil
    } else {
      guard let made = Resampler(inputRate: inputRate) else { return nil }
      resampler = made
    }
  }

  deinit {
    stopping.deallocate()
    wakePending.deallocate()
  }

  func start() {
    let thread = Thread { [self] in run() }
    thread.qualityOfService = .userInteractive
    thread.name = "serve-sim-audio-tap writer"
    self.thread = thread
    thread.start()
  }

  /// Called by the producer after each write. Safe in the IOProc: it never waits.
  func notify() {
    if simaudio_exchange(wakePending, 1) == 0 { wake.signal() }
  }

  /// Finishes the chunk in progress and stops. Returns false if the thread did not end in time.
  @discardableResult
  func stop(timeout: DispatchTime = .now() + .seconds(1)) -> Bool {
    guard thread != nil else { return true }
    simaudio_store_release(stopping, 1)
    wake.signal()
    return finished.wait(timeout: timeout) == .success
  }

  private var running: Bool { simaudio_load_acquire(stopping) == 0 }

  private func run() {
    defer { finished.signal() }
    let scratchFrames = 4_096
    let scratch = UnsafeMutablePointer<Float>.allocate(capacity: scratchFrames * 2)
    defer { scratch.deallocate() }
    var chunks = ChunkBuffer()
    var resampled: [Float] = []
    var ready = false
    var lastAudio: UInt64 = 0
    // Host time that the output so far covers at real-time pace. It can be ahead of now.
    var paced: UInt64 = 0
    let silence = [Float](repeating: 0, count: OutputFormat.framesPerChunk * 2)

    func send(_ chunk: [Float]) -> Bool {
      guard writeChunk(chunk) else { return false }
      if !ready {
        // "ready" means audio is on stdout, not only in the ring.
        ready = true
        onFirstAudio()
      }
      return true
    }

    while running {
      _ = wake.wait(timeout: .now() + .milliseconds(10))
      // Cleared before the ring is read, so a write after this point signals again.
      _ = simaudio_exchange(wakePending, 0)
      var gotAudio = false
      while running {
        let result = ring.read(into: scratch, maxFrames: scratchFrames, maxBacklog: maxBacklog, keep: keep)
        if result.frames == 0 && result.dropped == 0 { break }
        gotAudio = true
        guard result.frames > 0 else { continue }
        if let resampler {
          resampled.removeAll(keepingCapacity: true)
          resampler.process(scratch, frames: result.frames, appendingTo: &resampled)
          chunks.append(resampled)
        } else {
          chunks.append(scratch, frames: result.frames)
        }
      }
      for chunk in chunks.takeChunks() {
        guard running else { return }
        if !send(chunk) { return }
        paced = max(paced, DispatchTime.now().uptimeNanoseconds - FrameWriter.chunkNanoseconds) + FrameWriter.chunkNanoseconds
      }
      // Stamped after the writes: time blocked on a full stdout is not a producer stall.
      if gotAudio { lastAudio = DispatchTime.now().uptimeNanoseconds }

      // Before the first audio there is no clock to keep. After it, a stalled producer
      // gets one silent chunk per 10 ms of host time.
      guard ready, lastAudio > 0 else { continue }
      let now = DispatchTime.now().uptimeNanoseconds
      let stall = max(FrameWriter.stallNanoseconds, 2 * UInt64(Double(ring.largestWrite) / inputRate * 1e9))
      if now - lastAudio <= stall { continue }
      // Silence starts where the audio ends in real time. The first stalled pass owes up to
      // `stall`; more debt means stdout was blocked, so skip it.
      if now > paced + max(FrameWriter.maxSilenceDebtNanoseconds, stall) { paced = now - FrameWriter.chunkNanoseconds }
      while running && now >= paced + FrameWriter.chunkNanoseconds {
        if !send(chunks.takePadded() ?? silence) { return }
        paced += FrameWriter.chunkNanoseconds
      }
    }
  }

  /// Blocking write of one whole chunk. A closed stdout ends the writer.
  private func writeChunk(_ chunk: [Float]) -> Bool {
    let ok = chunk.withUnsafeBytes { raw -> Bool in
      var offset = 0
      while offset < raw.count {
        let count = write(fd, raw.baseAddress! + offset, raw.count - offset)
        if count < 0 && errno == EINTR { continue }
        if count < 0 && errno == EAGAIN {
          // A non-blocking stdout that is full: wait until it can take more.
          var ready = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
          _ = poll(&ready, 1, -1)
          continue
        }
        if count <= 0 { return false }
        offset += count
      }
      return true
    }
    if !ok { onClosed() }
    return ok
  }
}
