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
}

/// Drains the ring to stdout on its own thread, so a slow reader never reaches the
/// producer. It writes whole 3,840-byte chunks only. If the producer stops (the
/// IOProc stalls), it writes silence at real-time pace so the stream keeps its clock.
final class FrameWriter {
  /// More than this many waiting frames means the reader fell behind: drop the oldest.
  static let maxBacklogFrames = 9_600  // 200 ms at 48 kHz
  static let keepFrames = 4_800  // 100 ms
  /// No producer data for this long counts as a stall.
  static let stallNanoseconds: UInt64 = 50_000_000
  static let chunkNanoseconds: UInt64 = 10_000_000

  private let ring: AudioRing
  private let resampler: Resampler?
  private let fd: Int32
  private let onFirstAudio: () -> Void
  private let onClosed: () -> Void
  private let wake = DispatchSemaphore(value: 0)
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
    self.ring = ring
    self.fd = fd
    self.onFirstAudio = onFirstAudio
    self.onClosed = onClosed
    if inputRate == OutputFormat.sampleRate {
      resampler = nil
    } else {
      guard let made = Resampler(inputRate: inputRate) else { return nil }
      resampler = made
    }
  }

  deinit { stopping.deallocate() }

  func start() {
    let thread = Thread { [self] in run() }
    thread.qualityOfService = .userInteractive
    thread.name = "serve-sim-audio-tap writer"
    self.thread = thread
    thread.start()
  }

  /// Called by the producer after each write. Safe in the IOProc: it never waits.
  func notify() { wake.signal() }

  /// Finishes the chunk in progress and stops. Returns false if the thread did not end in time.
  @discardableResult
  func stop(timeout: DispatchTime = .now() + .seconds(1)) -> Bool {
    guard thread != nil else { return true }
    simaudio_store_release(stopping, 1)
    wake.signal()
    return finished.wait(timeout: timeout) == .success
  }

  private func run() {
    defer { finished.signal() }
    let scratchFrames = 4_096
    let scratch = UnsafeMutablePointer<Float>.allocate(capacity: scratchFrames * 2)
    defer { scratch.deallocate() }
    var chunks = ChunkBuffer()
    var resampled: [Float] = []
    var started = false
    // Host time up to which the stream is accounted for.
    var paced: UInt64 = 0
    let silence = [Float](repeating: 0, count: OutputFormat.framesPerChunk * 2)

    while simaudio_load_acquire(stopping) == 0 {
      _ = wake.wait(timeout: .now() + .milliseconds(10))
      var gotAudio = false
      while true {
        let result = ring.read(
          into: scratch, maxFrames: scratchFrames,
          maxBacklog: FrameWriter.maxBacklogFrames, keep: FrameWriter.keepFrames)
        if result.dropped > 0 { gotAudio = true }
        if result.frames == 0 { break }
        gotAudio = true
        if let resampler {
          resampled.removeAll(keepingCapacity: true)
          resampler.process(scratch, frames: result.frames, appendingTo: &resampled)
          chunks.append(resampled)
        } else {
          chunks.append(scratch, frames: result.frames)
        }
      }
      let now = DispatchTime.now().uptimeNanoseconds
      if gotAudio {
        if !started {
          started = true
          onFirstAudio()
        }
        paced = now
      }
      for chunk in chunks.takeChunks() where !writeChunk(chunk) { return }

      // Before the first audio there is no clock to keep; after it, fill stalls with silence.
      if started && now - paced > FrameWriter.stallNanoseconds {
        while now - paced >= FrameWriter.chunkNanoseconds {
          if !writeChunk(silence) { return }
          paced += FrameWriter.chunkNanoseconds
        }
      }
    }
  }

  /// Blocking write of one whole chunk. A closed stdout ends the writer.
  private func writeChunk(_ chunk: [Float]) -> Bool {
    let ok = chunk.withUnsafeBytes { raw -> Bool in
      var offset = 0
      while offset < raw.count {
        let count = write(fd, raw.baseAddress! + offset, raw.count - offset)
        if count < 0 {
          if errno == EINTR { continue }
          return false
        }
        offset += count
      }
      return true
    }
    if !ok { onClosed() }
    return ok
  }
}
