import Darwin
import Foundation

/// Sine samples with a continuous phase across calls.
struct SineOscillator {
  let frequency: Double
  let amplitude: Float
  private var phase = 0.0

  init(frequency: Double, amplitude: Float = 0.25) {
    self.frequency = frequency
    self.amplitude = amplitude
  }

  /// Fills `frames` interleaved stereo frames at 48 kHz.
  mutating func fill(_ destination: UnsafeMutablePointer<Float>, frames: Int) {
    let step = 2 * Double.pi * frequency / OutputFormat.sampleRate
    for frame in 0..<frames {
      let value = amplitude * Float(sin(phase))
      destination[frame * 2] = value
      destination[frame * 2 + 1] = value
      phase += step
      if phase >= 2 * Double.pi { phase -= 2 * Double.pi }
    }
  }
}

/// The `--source tone` producer: one 10 ms chunk into the ring on each tick of the
/// host clock. It stands in for the IOProc, so tests see the same writer and format
/// without a tap or the macOS permission.
// @ref LLP 0032#ios-capture-with-a-host-process-tap — tone source, same format and timing
final class ToneSource {
  private var oscillator: SineOscillator
  private let ring: AudioRing
  private let writer: FrameWriter

  init(frequency: Double, ring: AudioRing, writer: FrameWriter) {
    oscillator = SineOscillator(frequency: frequency)
    self.ring = ring
    self.writer = writer
  }

  func start() {
    let thread = Thread { [self] in run() }
    thread.qualityOfService = .userInteractive
    thread.name = "serve-sim-audio-tap tone"
    thread.start()
  }

  private func run() {
    let frames = OutputFormat.framesPerChunk
    let chunk = UnsafeMutablePointer<Float>.allocate(capacity: frames * 2)
    var timebase = mach_timebase_info_data_t()
    mach_timebase_info(&timebase)
    let ticksPerChunk = 10_000_000 * UInt64(timebase.denom) / UInt64(timebase.numer)
    var deadline = mach_absolute_time()
    while true {
      oscillator.fill(chunk, frames: frames)
      ring.write(interleaved: chunk, frames: frames, channels: 2)
      writer.notify()
      // Absolute deadlines keep the average rate exact even when one wake is late.
      deadline += ticksPerChunk
      mach_wait_until(deadline)
    }
  }
}
