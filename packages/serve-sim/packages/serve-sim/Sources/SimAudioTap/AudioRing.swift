/// Single-producer, single-consumer ring of interleaved stereo float frames.
///
/// The producer (the IOProc, or the tone clock) never waits and never reads the
/// consumer's position: it always writes over the oldest frames. The consumer
/// drops every frame the producer may have written over while it copied, so a
/// slow reader loses the oldest audio, never the newest.
///
/// This is a sequence lock over positions. Before it stores any sample, the
/// producer publishes `claimed`, the end of the write in progress, behind a
/// release fence. The consumer copies with atomic loads, then an acquire fence,
/// then reads `claimed`. If the consumer saw any sample of a write, it also sees
/// that write's claim, so a lap during the copy is always detected. Writes are
/// capped at `maxWriteFrames`, and the consumer keeps `2 * maxWriteFrames` of slack.
// @ref LLP 0032#ios-capture-with-a-host-process-tap — drop old frames, never block the IOProc
final class AudioRing {
  static let maxWriteFrames = 8_192
  let capacity: Int
  private let mask: UInt64
  private let samples: UnsafeMutablePointer<Float>
  /// Frames written since start. Only the producer stores it (release); the consumer loads it (acquire).
  private let written: UnsafeMutablePointer<UInt64>
  /// The end of the write in progress (equal to `written` between writes). Producer only stores it.
  private let claimed: UnsafeMutablePointer<UInt64>
  /// The most frames in one write so far: the producer's buffer size. Producer only stores it.
  private let largest: UnsafeMutablePointer<UInt64>
  /// Consumer only.
  private var readPosition: UInt64 = 0
  var isEmpty: Bool { simaudio_load_acquire(written) == readPosition }  // Reader side only.

  init(capacityFrames: Int) {
    precondition(capacityFrames & (capacityFrames - 1) == 0 && capacityFrames >= 8 * AudioRing.maxWriteFrames)
    capacity = capacityFrames
    mask = UInt64(capacityFrames - 1)
    samples = .allocate(capacity: capacityFrames * 2)
    samples.initialize(repeating: 0, count: capacityFrames * 2)
    written = .allocate(capacity: 1)
    written.initialize(to: 0)
    claimed = .allocate(capacity: 1)
    claimed.initialize(to: 0)
    largest = .allocate(capacity: 1)
    largest.initialize(to: 0)
  }

  deinit {
    samples.deallocate()
    written.deallocate()
    claimed.deallocate()
    largest.deallocate()
  }

  /// The most frames the producer has written at once.
  var largestWrite: Int { Int(simaudio_load_relaxed(largest)) }

  /// Publishes the claim for `frames` frames and returns where the write starts. Not private for a test.
  func claim(_ frames: Int) -> UInt64 {
    if UInt64(frames) > simaudio_load_relaxed(largest) { simaudio_store_relaxed(largest, UInt64(frames)) }
    let start = simaudio_load_relaxed(written)
    simaudio_store_relaxed(claimed, start + UInt64(frames))
    // The claim is visible before any sample of this write.
    simaudio_fence_release()
    return start
  }

  // MARK: Producer

  /// Interleaved input with `channels` channels. Mono is copied to both sides;
  /// channels after the first two are ignored. Over `maxWriteFrames`, only the newest are kept.
  func write(interleaved source: UnsafePointer<Float>, frames: Int, channels: Int) {
    guard frames > 0, channels > 0 else { return }
    let skip = max(0, frames - AudioRing.maxWriteFrames)
    let source = source + skip * channels
    let frames = frames - skip
    let start = claim(frames)
    let right = channels > 1 ? 1 : 0
    for frame in 0..<frames {
      let slot = Int((start + UInt64(frame)) & mask) * 2
      simaudio_store_float(samples + slot, source[frame * channels])
      simaudio_store_float(samples + slot + 1, source[frame * channels + right])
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
    let start = claim(frames)
    for frame in 0..<frames {
      let slot = Int((start + UInt64(frame)) & mask) * 2
      simaudio_store_float(samples + slot, left[frame])
      simaudio_store_float(samples + slot + 1, right[frame])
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
      destination[frame * 2] = simaudio_load_float(samples + slot)
      destination[frame * 2 + 1] = simaudio_load_float(samples + slot + 1)
    }
    afterCopy?()
    // Pairs with the producer's release fence: a sample seen above means its claim is seen below.
    simaudio_fence_acquire()
    let after = simaudio_load_relaxed(claimed)
    // The producer may have reached the copied slots. They may be mixed old and new: drop them all.
    if after - readPosition > UInt64(safeSpan) {
      // `after` includes a write in progress, which can be larger than `keep`.
      let resume = min(after - UInt64(keep), simaudio_load_acquire(written))
      dropped += resume - readPosition
      readPosition = resume
      return ReadResult(frames: 0, dropped: dropped)
    }
    readPosition += UInt64(count)
    return ReadResult(frames: count, dropped: dropped)
  }
}
