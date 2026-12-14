import CoreAudio

/// The sample layout of a tap, and conversion of its samples to Float. Every tap seen
/// so far was 32-bit float; the other packed little-endian PCM layouts are converted
/// here, before the ring, so the rest of the helper only sees Float.
struct TapFormat: Equatable {
  enum Sample: Equatable {
    case float32, float64, int16, int24, int32

    var bytes: Int {
      switch self {
      case .int16: return 2
      case .int24: return 3
      case .float32, .int32: return 4
      case .float64: return 8
      }
    }
  }

  let sample: Sample
  let interleaved: Bool
  let channels: Int
  let sampleRate: Double

  /// Nil for a layout this helper cannot read: not linear PCM, big-endian, unsigned,
  /// 8-bit, or not packed.
  init?(_ format: AudioStreamBasicDescription) {
    let flags = format.mFormatFlags
    guard format.mFormatID == kAudioFormatLinearPCM, flags & kAudioFormatFlagIsBigEndian == 0,
      format.mChannelsPerFrame > 0, format.mSampleRate.isFinite, format.mSampleRate > 0
    else { return nil }
    let bits = format.mBitsPerChannel
    if flags & kAudioFormatFlagIsFloat != 0 {
      guard let sample: Sample = bits == 32 ? .float32 : bits == 64 ? .float64 : nil else { return nil }
      self.sample = sample
    } else if flags & kAudioFormatFlagIsSignedInteger != 0 {
      guard let sample: Sample = bits == 16 ? .int16 : bits == 24 ? .int24 : bits == 32 ? .int32 : nil
      else { return nil }
      self.sample = sample
    } else {
      return nil
    }
    interleaved = flags & kAudioFormatFlagIsNonInterleaved == 0
    channels = Int(format.mChannelsPerFrame)
    sampleRate = format.mSampleRate
    // Packed: no padding around a sample.
    guard Int(format.mBytesPerFrame) == (interleaved ? channels : 1) * sample.bytes else { return nil }
  }

  /// Converts `count` samples. Safe in the IOProc: no allocation and no locks.
  func convert(_ source: UnsafeRawPointer, count: Int, into destination: UnsafeMutablePointer<Float>) {
    switch sample {
    case .float32:
      for index in 0..<count { destination[index] = source.loadUnaligned(fromByteOffset: index * 4, as: Float.self) }
    case .float64:
      for index in 0..<count {
        destination[index] = Float(source.loadUnaligned(fromByteOffset: index * 8, as: Double.self))
      }
    case .int16:
      for index in 0..<count {
        destination[index] = Float(source.loadUnaligned(fromByteOffset: index * 2, as: Int16.self)) / 32_768
      }
    case .int24:
      for index in 0..<count {
        let low = Int32(source.load(fromByteOffset: index * 3, as: UInt8.self))
        let middle = Int32(source.load(fromByteOffset: index * 3 + 1, as: UInt8.self))
        let high = Int32(Int8(bitPattern: source.load(fromByteOffset: index * 3 + 2, as: UInt8.self)))
        destination[index] = Float(low | middle << 8 | high << 16) / 8_388_608
      }
    case .int32:
      for index in 0..<count {
        destination[index] = Float(source.loadUnaligned(fromByteOffset: index * 4, as: Int32.self)) / 2_147_483_648
      }
    }
  }
}
