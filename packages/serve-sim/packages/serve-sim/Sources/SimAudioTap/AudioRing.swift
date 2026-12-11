/// Single-producer, single-consumer ring of interleaved stereo float frames.
///
/// The producer (the IOProc, or the tone clock) never waits and never reads the
/// consumer's position: it always writes over the oldest frames. The consumer
/// drops every frame the producer may have written over while it copied, so a
/// slow reader loses the oldest audio, never the newest.
///
/// The producer stores samples before it publishes `written`, and on arm64 its
/// next write can become visible before that store. So frames up to two writes
/// past `written` may be in flight. Writes are capped at `maxWriteFrames`, and
/// the consumer treats any frame within `2 * maxWriteFrames` of a lap as unsafe.
// @ref LLP 0032#ios-capture-with-a-host-process-tap — drop old frames, never block the IOProc
final class AudioRing {
  static let maxWriteFrames = 8_192
  let capacity: Int
  private let mask: UInt64
  private let samples: UnsafeMutablePointer<Float>
  /// Frames written since start. Only the producer stores it (release); the consumer loads it (acquire).
  private let written: UnsafeMutablePointer<UInt64>
  /// Consumer only.
  private var readPosition: UInt64 = 0

  init(capacityFrames: Int) {
    precondition(capacityFrames & (capacityFrames - 1) == 0 && capacityFrames >= 8 * AudioRing.maxWriteFrames)
    capacity = capacityFrames
    mask = UInt64(capacityFrames - 1)
    samples = .allocate(capacity: capacityFrames * 2)
    samples.initialize(repeating: 0, count: capacityFrames * 2)
    written = .allocate(capacity: 1)
    written.initialize(to: 0)
  }

  deinit {
    samples.deallocate()
    written.deallocate()
  }

  // MARK: Producer

  /// Interleaved input with `channels` channels. Mono is copied to both sides;
  /// channels after the first two are ignored. Over `maxWriteFrames`, only the newest are kept.
  func write(interleaved source: UnsafePointer<Float>, frames: Int, channels: Int) {
    guard frames > 0, channels > 0 else { return }
    let skip = max(0, frames - AudioRing.maxWriteFrames)
    let source = source + skip * channels
    let frames = frames - skip
    let start = simaudio_load_acquire(written)
    let right = channels > 1 ? 1 : 0
    for frame in 0..<frames {
      let slot = Int((start + UInt64(frame)) & mask) * 2
      samples[slot] = source[frame * channels]
      samples[slot + 1] = source[frame * channels + right]
    }
    simaudio_store_release(written, start + UInt64(frames))
  }

  /// One buffer for each channel.
  func write(left: UnsafePointer<Float>, right: UnsafePointer<Float>, frames: Int) {
    guard frames > 0 else { return }
    let skip = max(0, frames - AudioRing.maxWriteFrames)
    let left = left + skip
    let right = right + skip
    let frames = frames - skip
    let start = simaudio_load_acquire(written)
    for frame in 0..<frames {
      let slot = Int((start + UInt64(frame)) & mask) * 2
      samples[slot] = left[frame]
      samples[slot + 1] = right[frame]
    }
    simaudio_store_release(written, start + UInt64(frames))
  }

  // MARK: Consumer

  /// How far behind `written` a frame can be and still be safe to copy.
  var safeSpan: Int { capacity - 2 * AudioRing.maxWriteFrames }

  struct ReadResult: Equatable {
    var frames: Int
    var dropped: UInt64
  }

  /// Copies up to `maxFrames` frames into `destination`. When more than `maxBacklog`
  /// frames wait, it first skips the oldest so that `keep` frames remain.
  /// `afterCopy` is for tests: it runs where a slow reader would be preempted.
  func read(
    into destination: UnsafeMutablePointer<Float>, maxFrames: Int, maxBacklog: Int, keep: Int,
    afterCopy: (() -> Void)? = nil
  ) -> ReadResult {
    precondition(keep <= maxBacklog && maxBacklog <= safeSpan)
    let end = simaudio_load_acquire(written)
    var dropped: UInt64 = 0
    if end - readPosition > UInt64(maxBacklog) {
      dropped = end - UInt64(keep) - readPosition
      readPosition = end - UInt64(keep)
    }
    let count = Int(min(end - readPosition, UInt64(maxFrames)))
    for frame in 0..<count {
      let slot = Int((readPosition + UInt64(frame)) & mask) * 2
      destination[frame * 2] = samples[slot]
      destination[frame * 2 + 1] = samples[slot + 1]
    }
    afterCopy?()
    // Every sample load above must finish before `written` is read again.
    simaudio_fence_acquire()
    let after = simaudio_load_acquire(written)
    // The producer may have reached the copied slots. They may be mixed old and new: drop them all.
    if after - readPosition > UInt64(safeSpan) {
      let resume = after - UInt64(keep)
      dropped += resume - readPosition
      readPosition = resume
      return ReadResult(frames: 0, dropped: dropped)
    }
    readPosition += UInt64(count)
    return ReadResult(frames: count, dropped: dropped)
  }
}
