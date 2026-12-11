import AudioToolbox
import CoreAudio
import Foundation

private func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(
    mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
}

private func readArray<T: BitwiseCopyable>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ zero: T) -> [T] {
  var where_ = address(selector)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(object, &where_, 0, nil, &size) == noErr, size > 0 else { return [] }
  var values = [T](repeating: zero, count: Int(size) / MemoryLayout<T>.stride)
  guard AudioObjectGetPropertyData(object, &where_, 0, nil, &size, &values) == noErr else { return [] }
  return Array(values.prefix(Int(size) / MemoryLayout<T>.stride))
}

private func readValue<T: BitwiseCopyable>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ zero: T) -> T? {
  var where_ = address(selector)
  var value = zero
  var size = UInt32(MemoryLayout<T>.size)
  return AudioObjectGetPropertyData(object, &where_, 0, nil, &size, &value) == noErr ? value : nil
}

struct TapError: Error {
  let message: String
}

/// A Core Audio process tap on the processes of one simulator, read through a
/// private aggregate device. All control work runs on `queue`.
// @ref LLP 0032#ios-capture-with-a-host-process-tap — one tap per simulator, launchd_sim descendants only
final class SimulatorTap {
  static let pollInterval = DispatchTimeInterval.milliseconds(250)

  private let launchdSim: pid_t
  private let queue: DispatchQueue
  private let description: CATapDescription
  private var tapID = AudioObjectID(kAudioObjectUnknown)
  private var aggregateID = AudioObjectID(kAudioObjectUnknown)
  private var ioProc: AudioDeviceIOProcID?
  private var tapped: [AudioObjectID] = []
  private var timer: DispatchSourceTimer?
  private var listener: AudioObjectPropertyListenerBlock?
  private(set) var sampleRate = OutputFormat.sampleRate
  /// Called on `queue` when the tap can no longer be read as it was set up.
  private let onFailure: (String) -> Void

  init(launchdSim: pid_t, queue: DispatchQueue, onFailure: @escaping (String) -> Void) {
    self.launchdSim = launchdSim
    self.queue = queue
    self.onFailure = onFailure
    description = CATapDescription(stereoMixdownOfProcesses: [])
    description.name = "serve-sim audio tap"
    description.isPrivate = true
    // Leave the simulator audible on the host, as without serve-sim.
    description.muteBehavior = .unmuted
  }

  /// The HAL process objects whose PID descends from this simulator's launchd_sim,
  /// with their process names.
  private func simulatorProcesses() -> [(id: AudioObjectID, name: String)] {
    readArray(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyProcessObjectList, AudioObjectID(0))
      .compactMap { object in
        guard let pid = readValue(object, kAudioProcessPropertyPID, pid_t(0)), pid > 0,
          HostProcesses.descends(pid, from: launchdSim)
        else { return nil }
        // A process that exits during the scan has no name left; the next refresh drops it.
        let name = HostProcesses.name(pid)
        return (object, name.isEmpty ? "pid \(pid)" : name)
      }
  }

  /// Creates the tap and the aggregate device. Call on `queue`.
  func create() throws {
    let processes = simulatorProcesses()
    tapped = processes.map(\.id)
    description.processes = tapped
    var status = AudioHardwareCreateProcessTap(description, &tapID)
    guard status == noErr else { throw TapError(message: "AudioHardwareCreateProcessTap failed: \(status)") }

    // Every tap seen so far was 32-bit float; anything else fails clearly instead of as noise.
    guard let format = readValue(tapID, kAudioTapPropertyFormat, AudioStreamBasicDescription()),
      format.mFormatID == kAudioFormatLinearPCM,
      format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
      format.mFormatFlags & kAudioFormatFlagIsBigEndian == 0,
      format.mBitsPerChannel == 32, format.mSampleRate > 0
    else { throw TapError(message: "the tap's format is not 32-bit little-endian float PCM") }
    sampleRate = format.mSampleRate

    // Only the tap: an output sub-device would add its own input streams to the
    // IOProc's buffers and would need a default output device, which a CI Mac may lack.
    let aggregate: [String: Any] = [
      kAudioAggregateDeviceNameKey: "serve-sim audio tap",
      kAudioAggregateDeviceUIDKey: "dev.expo.serve-sim.audio-tap.\(UUID().uuidString)",
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceIsStackedKey: false,
      // With auto start on, the IOProc got no calls while no tapped process played, so a
      // silent simulator looked like a missing permission. Off, it runs from AudioDeviceStart.
      kAudioAggregateDeviceTapAutoStartKey: false,
      kAudioAggregateDeviceSubDeviceListKey: [[String: Any]](),
      kAudioAggregateDeviceTapListKey: [
        [kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: description.uuid.uuidString]
      ],
    ]
    status = AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &aggregateID)
    guard status == noErr else { throw TapError(message: "AudioHardwareCreateAggregateDevice failed: \(status)") }
    emit(.processes(processes.map(\.name).sorted()))
  }

  /// Starts the IOProc. `onAudio` runs on the HAL's real-time thread: it must not block.
  func start(ring: AudioRing, onAudio: @escaping () -> Void) throws {
    // A nil queue runs the block on the HAL's own I/O thread.
    var status = AudioDeviceCreateIOProcIDWithBlock(&ioProc, aggregateID, nil) { _, input, _, _, _ in
      let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
      if buffers.count == 1, let data = buffers[0].mData {
        let channels = Int(max(buffers[0].mNumberChannels, 1))
        let frames = Int(buffers[0].mDataByteSize) / MemoryLayout<Float>.size / channels
        ring.write(interleaved: data.assumingMemoryBound(to: Float.self), frames: frames, channels: channels)
      } else if buffers.count >= 2, let left = buffers[0].mData, let right = buffers[1].mData {
        let frames = Int(min(buffers[0].mDataByteSize, buffers[1].mDataByteSize)) / MemoryLayout<Float>.size
        ring.write(
          left: left.assumingMemoryBound(to: Float.self), right: right.assumingMemoryBound(to: Float.self),
          frames: frames)
      }
      onAudio()
    }
    guard status == noErr else { throw TapError(message: "AudioDeviceCreateIOProcIDWithBlock failed: \(status)") }
    status = AudioDeviceStart(aggregateID, ioProc)
    guard status == noErr else { throw TapError(message: "AudioDeviceStart failed: \(status)") }
    watchProcesses()
  }

  /// Keeps the tap's process list current: on each HAL change, and every 250 ms in
  /// case a change notice is late or missing.
  private func watchProcesses() {
    let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in self?.refresh() }
    var where_ = address(kAudioHardwarePropertyProcessObjectList)
    if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &where_, queue, block) == noErr {
      listener = block
    }
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + SimulatorTap.pollInterval, repeating: SimulatorTap.pollInterval)
    timer.setEventHandler { [weak self] in self?.refresh() }
    timer.resume()
    self.timer = timer
  }

  private func refresh() {
    guard tapID != kAudioObjectUnknown else { return }
    // The resampler was made for one rate. If the host output changes rate, stop
    // rather than send audio at the wrong pitch; serve-sim can start the helper again.
    if let rate = readValue(tapID, kAudioTapPropertyFormat, AudioStreamBasicDescription())?.mSampleRate,
      rate > 0, rate != sampleRate
    {
      onFailure("the tap's sample rate changed from \(sampleRate) Hz to \(rate) Hz")
      return
    }
    let processes = simulatorProcesses()
    let ids = processes.map(\.id)
    guard Set(ids) != Set(tapped) else { return }
    description.processes = ids
    var where_ = address(kAudioTapPropertyDescription)
    var reference: CATapDescription = description
    let status = withUnsafeMutablePointer(to: &reference) {
      AudioObjectSetPropertyData(tapID, &where_, 0, nil, UInt32(MemoryLayout<CATapDescription>.size), $0)
    }
    // On failure keep the old list, so the next refresh tries again.
    guard status == noErr else { return }
    tapped = ids
    emit(.processes(processes.map(\.name).sorted()))
  }

  /// Stops the IOProc and destroys the aggregate device and the tap. Call on `queue`.
  func stop() {
    timer?.cancel()
    timer = nil
    if let listener {
      var where_ = address(kAudioHardwarePropertyProcessObjectList)
      AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &where_, queue, listener)
      self.listener = nil
    }
    if aggregateID != kAudioObjectUnknown {
      if let ioProc {
        AudioDeviceStop(aggregateID, ioProc)
        AudioDeviceDestroyIOProcID(aggregateID, ioProc)
        self.ioProc = nil
      }
      AudioHardwareDestroyAggregateDevice(aggregateID)
      aggregateID = AudioObjectID(kAudioObjectUnknown)
    }
    if tapID != kAudioObjectUnknown {
      AudioHardwareDestroyProcessTap(tapID)
      tapID = AudioObjectID(kAudioObjectUnknown)
    }
  }
}
