import AudioToolbox
import CoreAudio
import Foundation

private func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(
    mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
}

/// Nil when a read fails, so a caller can tell a failure from an empty list.
private func readArray<T: BitwiseCopyable>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ zero: T) -> [T]? {
  var where_ = address(selector)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(object, &where_, 0, nil, &size) == noErr else { return nil }
  var values = [T](repeating: zero, count: Int(size) / MemoryLayout<T>.stride)
  size = UInt32(values.count * MemoryLayout<T>.stride)  // Never more bytes than `values` holds.
  if size == 0 { return [] }
  guard AudioObjectGetPropertyData(object, &where_, 0, nil, &size, &values) == noErr else { return nil }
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
  /// After its first call the IOProc gets buffers without a break, even on a silent simulator.
  static let stoppedNanoseconds: UInt64 = 2_000_000_000

  private let launchdSim: pid_t
  private let queue: DispatchQueue
  private let description: CATapDescription
  private var tapID = AudioObjectID(kAudioObjectUnknown)
  private var aggregateID = AudioObjectID(kAudioObjectUnknown)
  private var ioProc: AudioDeviceIOProcID?
  private var tapped: [AudioObjectID] = []
  private var timer: DispatchSourceTimer?
  private var listener: AudioObjectPropertyListenerBlock?
  private var format: TapFormat?
  /// The IOProc's conversion buffers: all channels (or the left one), and the right one.
  private var scratch: (UnsafeMutablePointer<Float>, UnsafeMutablePointer<Float>)?
  /// Written by the IOProc: the uptime in ns of its last call that wrote audio, 1 when a buffer
  /// did not match the tap's format, and the uptime of its first call. Never freed, so a
  /// late IOProc call cannot touch freed memory.
  private let ioState: UnsafeMutablePointer<UInt64> = {
    let state = UnsafeMutablePointer<UInt64>.allocate(capacity: 3)
    state.initialize(repeating: 0, count: 3)
    return state
  }()
  var sampleRate: Double { format?.sampleRate ?? OutputFormat.sampleRate }
  /// Called on `queue` when the tap can no longer be read: the exit code, the error, and why.
  private let onFailure: (ExitCode, ErrorCode, String) -> Void

  init(launchdSim: pid_t, queue: DispatchQueue, onFailure: @escaping (ExitCode, ErrorCode, String) -> Void) {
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
  /// with their process names. Nil when the HAL list cannot be read.
  private func simulatorProcesses() -> [(id: AudioObjectID, name: String)]? {
    readArray(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyProcessObjectList, AudioObjectID(0))?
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
    let processes = simulatorProcesses() ?? []  // The 250 ms refresh fills it in.
    tapped = processes.map(\.id)
    description.processes = tapped
    var status = AudioHardwareCreateProcessTap(description, &tapID)
    guard status == noErr else { throw TapError(message: "AudioHardwareCreateProcessTap failed: \(status)") }

    guard let read = readValue(tapID, kAudioTapPropertyFormat, AudioStreamBasicDescription()) else {
      throw TapError(message: "cannot read the tap's format")
    }
    guard let format = TapFormat(read) else {
      throw TapError(
        message: "unsupported tap format: \(read.mBitsPerChannel)-bit, flags \(read.mFormatFlags), \(read.mSampleRate) Hz")
    }
    self.format = format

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
    // The IOProc reads the aggregate device's stream, and the resampler assumes the tap's
    // rate. If they differ, the pitch would be wrong: stop instead.
    if let rate = readValue(aggregateID, kAudioDevicePropertyNominalSampleRate, Float64(0)), rate != format.sampleRate {
      throw TapError(message: "the aggregate device runs at \(rate) Hz, but the tap at \(format.sampleRate) Hz")
    }
    post(.processes(processes.map(\.name).sorted()))
  }

  /// Starts the IOProc. `onAudio` runs on the HAL's real-time thread: it must not block.
  func start(ring: AudioRing, onAudio: @escaping () -> Void) throws {
    guard let format else { throw TapError(message: "start before create") }
    let maxFrames = AudioRing.maxWriteFrames
    let maxChannels = format.interleaved ? format.channels : 1
    let all = UnsafeMutablePointer<Float>.allocate(capacity: maxFrames * maxChannels)
    let right = UnsafeMutablePointer<Float>.allocate(capacity: maxFrames)
    scratch = (all, right)
    let bytes = format.sample.bytes
    // Worked out here, not in the IOProc: a key path lookup calls into the Swift runtime.
    let buffersOffset = MemoryLayout<AudioBufferList>.offset(of: \AudioBufferList.mBuffers)!
    let state = ioState
    // A nil queue runs the block on the HAL's own I/O thread. It reads the buffer list
    // through raw pointers and converts into the buffers above: no allocation, no locks.
    var status = AudioDeviceCreateIOProcIDWithBlock(&ioProc, aggregateID, nil) { _, input, _, _, _ in
      // clock_gettime_nsec_np reads the commpage: no system call, no lock.
      let now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
      if simaudio_load_relaxed(state + 2) == 0 { simaudio_store_relaxed(state + 2, now) }
      let count = Int(input.pointee.mNumberBuffers)
      let buffers = (UnsafeRawPointer(input) + buffersOffset).assumingMemoryBound(to: AudioBuffer.self)
      guard count >= 1 else {
        onAudio()
        return
      }
      if format.interleaved {
        let channels = Int(max(buffers[0].mNumberChannels, 1))
        if channels > maxChannels {
          simaudio_store_relaxed(state + 1, 1)
        } else if let data = buffers[0].mData, Int(buffers[0].mDataByteSize) >= bytes * channels {
          let frames = Int(buffers[0].mDataByteSize) / (bytes * channels)
          // Only the newest frames fit; the ring keeps no more than this anyway.
          let skip = max(0, frames - maxFrames)
          format.convert(UnsafeRawPointer(data) + skip * channels * bytes, count: (frames - skip) * channels, into: all)
          ring.write(interleaved: all, frames: frames - skip, channels: channels)
          simaudio_store_relaxed(state, now)
        }
      } else if buffers[0].mNumberChannels > 1 || (count >= 2 && buffers[1].mNumberChannels > 1) {
        // Interleaved data where the format says one buffer per channel.
        simaudio_store_relaxed(state + 1, 1)
      } else if let leftData = buffers[0].mData {
        // One buffer per channel; a single buffer is mono.
        let rightBuffer = count >= 2 ? buffers[1] : buffers[0]
        if let rightData = rightBuffer.mData, Int(min(buffers[0].mDataByteSize, rightBuffer.mDataByteSize)) >= bytes {
          let frames = Int(min(buffers[0].mDataByteSize, rightBuffer.mDataByteSize)) / bytes
          let skip = max(0, frames - maxFrames)
          format.convert(UnsafeRawPointer(leftData) + skip * bytes, count: frames - skip, into: all)
          format.convert(UnsafeRawPointer(rightData) + skip * bytes, count: frames - skip, into: right)
          ring.write(left: all, right: right, frames: frames - skip)
          simaudio_store_relaxed(state, now)
        }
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
    // A "Don't Allow" answered while the tap runs, or a later revoke.
    if preflightAudioCapture() == .denied {
      onFailure(.permissionRequired, .permissionRequired, "macOS denied System Audio Recording")
      return
    }
    // Without these two checks, no audio would end as a false permission-required after 5 s,
    // or as silence forever after `ready`.
    if simaudio_load_relaxed(ioState + 1) == 1 {
      onFailure(.failure, .tapFailed, "the tap's buffers do not match its format (\(format?.channels ?? 0) channels, interleaved \(format?.interleaved ?? false))")
      return
    }
    // Calls without buffers, data, or frames also count: they would end as a false permission-required.
    let since = max(simaudio_load_relaxed(ioState), simaudio_load_relaxed(ioState + 2))
    if since > 0 && clock_gettime_nsec_np(CLOCK_UPTIME_RAW) > since + SimulatorTap.stoppedNanoseconds {
      onFailure(.failure, .tapFailed, "the tap gave no audio for 2 s")
      return
    }
    // The IOProc and the resampler were set up for one format. If the host output
    // changes it, stop rather than send noise or the wrong pitch; serve-sim can start the helper again.
    if let read = readValue(tapID, kAudioTapPropertyFormat, AudioStreamBasicDescription()),
      TapFormat(read) != format
    {
      onFailure(
        .failure, .tapFailed,
        "the tap's format changed from \(sampleRate) Hz to \(read.mSampleRate) Hz, \(read.mBitsPerChannel)-bit")
      return
    }
    if let rate = readValue(aggregateID, kAudioDevicePropertyNominalSampleRate, Float64(0)), rate != sampleRate {
      onFailure(.failure, .tapFailed, "the aggregate device's rate changed from \(sampleRate) Hz to \(rate) Hz")
      return
    }
    // A failed read is not an empty list: keep the current one, and try again next time.
    guard let processes = simulatorProcesses() else { return }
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
    post(.processes(processes.map(\.name).sorted()))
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
        if let scratch {
          scratch.0.deallocate()
          scratch.1.deallocate()
          self.scratch = nil
        }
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
