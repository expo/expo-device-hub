import AudioToolbox

/// Converts interleaved stereo float at the tap's rate to 48 kHz. Runs on the
/// writer thread, never in the IOProc, because AudioConverter can allocate.
final class Resampler {
  private var converter: AudioConverterRef?
  private let ratio: Double
  /// Input the converter has not taken yet. Only valid during `process`.
  fileprivate var pending: UnsafePointer<Float>?
  fileprivate var pendingFrames = 0
  private var output: [Float] = []

  /// Returns nil when the converter cannot be made for `inputRate`.
  init?(inputRate: Double) {
    guard inputRate.isFinite, inputRate > 0 else { return nil }
    var input = Resampler.stereoFloat(rate: inputRate)
    var target = Resampler.stereoFloat(rate: OutputFormat.sampleRate)
    var made: AudioConverterRef?
    guard AudioConverterNew(&input, &target, &made) == noErr, let made else { return nil }
    converter = made
    ratio = OutputFormat.sampleRate / inputRate
  }

  deinit {
    if let converter { AudioConverterDispose(converter) }
  }

  static func stereoFloat(rate: Double) -> AudioStreamBasicDescription {
    AudioStreamBasicDescription(
      mSampleRate: rate, mFormatID: kAudioFormatLinearPCM,
      mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
      mBytesPerPacket: 8, mFramesPerPacket: 1, mBytesPerFrame: 8,
      mChannelsPerFrame: 2, mBitsPerChannel: 32, mReserved: 0)
  }

  /// Converts `frames` input frames and appends the 48 kHz frames to `destination`.
  /// The converter keeps its filter state between calls, so chunks join without clicks.
  func process(_ input: UnsafePointer<Float>, frames: Int, appendingTo destination: inout [Float]) {
    guard let converter, frames > 0 else { return }
    pending = input
    pendingFrames = frames
    defer {
      pending = nil
      pendingFrames = 0
    }
    let room = Int((Double(frames) * ratio).rounded(.up)) + 64
    if output.count < room * 2 { output = [Float](repeating: 0, count: room * 2) }

    while true {
      var produced = UInt32(room)
      let status = output.withUnsafeMutableBytes { raw -> OSStatus in
        var list = AudioBufferList(
          mNumberBuffers: 1,
          mBuffers: AudioBuffer(
            mNumberChannels: 2, mDataByteSize: UInt32(raw.count), mData: raw.baseAddress))
        return AudioConverterFillComplexBuffer(
          converter, resamplerInput, Unmanaged.passUnretained(self).toOpaque(), &produced,
          &list, nil)
      }
      // `inputConsumed` means the converter wants more input than this call has; it keeps its state.
      guard status == noErr || status == inputConsumed else { return }
      destination.append(contentsOf: output[0..<min(Int(produced), room) * 2])
      if status == inputConsumed || produced == 0 || (pendingFrames == 0 && produced < UInt32(room)) { return }
    }
  }
}

/// Signals "no more input for now"; AudioConverter keeps its state and returns what it made.
private let inputConsumed: OSStatus = 1

private func resamplerInput(
  _: AudioConverterRef, _ packets: UnsafeMutablePointer<UInt32>,
  _ list: UnsafeMutablePointer<AudioBufferList>,
  _: UnsafeMutablePointer<UnsafeMutablePointer<AudioStreamPacketDescription>?>?,
  _ context: UnsafeMutableRawPointer?
) -> OSStatus {
  let resampler = Unmanaged<Resampler>.fromOpaque(context!).takeUnretainedValue()
  guard let pending = resampler.pending, resampler.pendingFrames > 0 else {
    packets.pointee = 0
    return inputConsumed
  }
  let frames = min(Int(packets.pointee), resampler.pendingFrames)
  list.pointee.mNumberBuffers = 1
  list.pointee.mBuffers.mNumberChannels = 2
  list.pointee.mBuffers.mDataByteSize = UInt32(frames * 8)
  list.pointee.mBuffers.mData = UnsafeMutableRawPointer(mutating: pending)
  packets.pointee = UInt32(frames)
  resampler.pending = pending + frames * 2
  resampler.pendingFrames -= frames
  return noErr
}
