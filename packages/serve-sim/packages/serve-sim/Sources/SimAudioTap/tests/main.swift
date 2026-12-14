// Host tests for the parts of serve-sim-audio-tap that need no simulator and no
// macOS permission. run.sh compiles them with every source file except main.swift.
import Darwin
import CoreAudio
import Foundation

// A closed pipe must return EPIPE to the writer, not stop the test run.
signal(SIGPIPE, SIG_IGN)
var failures = 0
var pending: [(Bool, String, Int)]?  // Set while `timed` runs a scenario.
func check(_ condition: @autoclosure () -> Bool, _ name: String, line: Int = #line) {
  if pending != nil { return pending!.append((condition(), name, line)) }
  if condition() {
    print("ok   \(name)")
  } else {
    failures += 1
    print("FAIL \(name) (line \(line))")
  }
}

/// A timing scenario gets 3 attempts: a thread that the host runs late can fail one attempt,
/// and a defect fails all three. Only the last attempt's checks are reported.
func timed(_ scenario: () -> Void) {
  for attempt in 1...3 {
    pending = []
    scenario()
    let results = pending!
    pending = nil
    let failed = results.filter { !$0.0 }.map { "\($0.1) (line \($0.2))" }
    if attempt < 3 && !failed.isEmpty { print("retry after attempt \(attempt): \(failed)"); continue }
    return results.forEach { check($0.0, "\($0.1) (attempt \(attempt))", line: $0.2) }
  }
}

let udid = "2A7F27FD-2859-4016-9819-7AA5BA773844"

// MARK: Options

check(parseOptions(["--udid", udid]) == .success(Options(udid: udid)), "defaults: tap, 440 Hz, disclaim")
check(
  parseOptions(["--udid", udid.lowercased(), "--source", "tone", "--frequency", "1000.5", "--no-disclaim"])
    == .success(Options(udid: udid, source: .tone, frequency: 1000.5, disclaim: false)),
  "every flag, and the UDID in upper case")
for (arguments, name) in [
  ([], "no --udid"),
  (["--udid"], "--udid without a value"),
  (["--udid", "booted"], "a UDID that is not a UUID"),
  (["--udid", udid, "--source", "mic"], "an unknown source"),
  (["--udid", udid, "--frequency", "0"], "frequency 0"),
  (["--udid", udid, "--frequency", "20001"], "frequency above 20 kHz"),
  (["--udid", udid, "--frequency", "nan"], "frequency NaN"),
  (["--udid", udid, "--frequency", "abc"], "frequency that is not a number"),
  (["--udid", udid, "--verbose"], "an unknown flag"),
] {
  check((try? parseOptions(arguments).get()) == nil, "usage error: \(name)")
}

// MARK: Events

check(Event.ready.jsonLine == #"{"event":"ready"}"#, "ready event")
check(
  Event.error(.permissionRequired, "a\"b\none\u{1}").jsonLine
    == #"{"event":"error","code":"permission-required","message":"a\"b\none\u0001"}"#,
  "error event escapes quotes and control characters")
check(
  Event.processes(["SpringBoard", "a\"b"]).jsonLine
    == #"{"event":"processes","names":["SpringBoard","a\"b"]}"#,
  "processes event escapes quotes")
for event in [Event.ready, .processes(["é", "\\"]), .error(.tapFailed, "x")] {
  let parsed = try? JSONSerialization.jsonObject(with: Data(event.jsonLine.utf8))
  check(parsed is [String: Any], "valid JSON: \(event.jsonLine)")
}

// MARK: AudioRing

func readAll(_ ring: AudioRing, maxBacklog: Int = 1_000, keep: Int = 500) -> ([Float], UInt64) {
  let buffer = UnsafeMutablePointer<Float>.allocate(capacity: 8_192)
  defer { buffer.deallocate() }
  var samples: [Float] = []
  var dropped: UInt64 = 0
  while true {
    let result = ring.read(into: buffer, maxFrames: 4_096, maxBacklog: maxBacklog, keep: keep)
    dropped += result.dropped
    if result.frames == 0 { return (samples, dropped) }
    samples += UnsafeBufferPointer(start: buffer, count: result.frames * 2)
  }
}

do {
  let ring = AudioRing(capacityFrames: 65_536)
  let stereo: [Float] = [1, -1, 2, -2, 3, -3]
  ring.write(interleaved: stereo, frames: 3, channels: 2)
  let (out, dropped) = readAll(ring)
  check(out == stereo && dropped == 0, "ring returns stereo frames in order")

  let mono: [Float] = [5, 6]
  ring.write(interleaved: mono, frames: 2, channels: 1)
  check(readAll(ring).0 == [5, 5, 6, 6], "ring copies mono to both channels")

  let quad: [Float] = [1, 2, 3, 4, 5, 6, 7, 8]
  ring.write(interleaved: quad, frames: 2, channels: 4)
  check(readAll(ring).0 == [1, 2, 5, 6], "ring keeps the first two of four channels")

  let left: [Float] = [1, 2]
  let right: [Float] = [-1, -2]
  ring.write(left: left, right: right, frames: 2)
  check(readAll(ring).0 == [1, -1, 2, -2], "ring interleaves one buffer per channel")
}

do {
  // The reader fell behind by more than the backlog limit: only the newest `keep` frames remain.
  let ring = AudioRing(capacityFrames: 65_536)
  let frames = (0..<800).flatMap { [Float($0), Float($0)] }
  ring.write(interleaved: frames, frames: 800, channels: 2)
  let (out, dropped) = readAll(ring, maxBacklog: 600, keep: 300)
  check(dropped == 500, "ring reports the dropped frames")
  check(out.first == 500 && out.last == 799 && out.count == 600, "ring drops the oldest frames, not the newest")
}

do {
  // A reader far behind (more than a whole lap) gets only the newest frames.
  let ring = AudioRing(capacityFrames: 65_536)
  let piece = (0..<8_000).flatMap { [Float($0), Float($0)] }
  for _ in 0..<10 { ring.write(interleaved: piece, frames: 8_000, channels: 2) }
  let (out, dropped) = readAll(ring, maxBacklog: 1_000, keep: 500)
  check(out.count == 1_000 && out.first == 7_500 && out.last == 7_999, "ring after a lap returns only the newest frames")
  check(dropped == 79_500, "ring counts every frame it skipped (\(dropped))")
}

do {
  // One write over the cap keeps only its newest frames.
  let ring = AudioRing(capacityFrames: 65_536)
  let big = (0..<10_000).flatMap { [Float($0), Float($0)] }
  ring.write(interleaved: big, frames: 10_000, channels: 2)
  let (out, _) = readAll(ring, maxBacklog: 20_000, keep: 20_000)
  check(out.count == AudioRing.maxWriteFrames * 2 && out.first == Float(10_000 - AudioRing.maxWriteFrames),
        "a write over maxWriteFrames keeps its newest frames")
}

do {
  // The producer laps the copy while the reader is "preempted": the copied frames are dropped.
  let ring = AudioRing(capacityFrames: 65_536)
  var position = 0
  func produce(_ frames: Int) {
    let values = (position..<position + frames).flatMap { [Float($0), Float($0)] }
    ring.write(interleaved: values, frames: frames, channels: 2)
    position += frames
  }
  for _ in 0..<8 { produce(8_000) }
  let buffer = UnsafeMutablePointer<Float>.allocate(capacity: 65_536 * 2)
  let lapped = ring.read(
    into: buffer, maxFrames: 65_536, maxBacklog: ring.safeSpan, keep: ring.safeSpan,
    afterCopy: { for _ in 0..<3 { produce(8_000) } })
  check(lapped.frames == 0 && lapped.dropped > 0, "a read lapped during its copy returns no frames")
  let next = ring.read(into: buffer, maxFrames: 65_536, maxBacklog: ring.safeSpan, keep: ring.safeSpan)
  let inOrder = (0..<next.frames).allSatisfy { buffer[$0 * 2] == Float(position - next.frames + $0) }
  check(next.frames > 0 && inOrder, "the next read resumes at the newest frames, in order")
  buffer.deallocate()
}

do {
  // A lap during an unfinished write larger than `keep` resumes at the finished writes,
  // not inside the unfinished one, so the next read cannot underflow and trap.
  let ring = AudioRing(capacityFrames: 65_536)
  let piece = [Float](repeating: 1, count: 8_000 * 2)
  let fill = { for _ in 0..<8 { ring.write(interleaved: piece, frames: 8_000, channels: 2) } }
  fill()
  let buffer = UnsafeMutablePointer<Float>.allocate(capacity: 65_536 * 2)
  let lapped = ring.read(
    into: buffer, maxFrames: 65_536, maxBacklog: 1_000, keep: 500, afterCopy: { fill(); _ = ring.claim(8_192) })
  check(lapped.frames == 0 && ring.read(into: buffer, maxFrames: 1, maxBacklog: 1, keep: 1).frames == 0, "a lap during an unfinished write resumes at the finished writes")
  buffer.deallocate()
}

do {
  // Smoke test: a producer and a reader thread at full speed check ordering and that nothing
  // crashes. Each frame holds its position, so a torn read shows up as a value out of sequence.
  let ring = AudioRing(capacityFrames: 65_536)
  let stop = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
  stop.initialize(to: 0)
  let producerDone = DispatchSemaphore(value: 0)
  let producer = Thread {
    var position = 0
    let chunk = UnsafeMutablePointer<Float>.allocate(capacity: 512 * 2)
    while simaudio_load_acquire(stop) == 0 && position < 16_000_000 {
      for frame in 0..<512 {
        chunk[frame * 2] = Float(position + frame)
        chunk[frame * 2 + 1] = Float(position + frame)
      }
      ring.write(interleaved: chunk, frames: 512, channels: 2)
      position += 512
    }
    chunk.deallocate()
    producerDone.signal()
  }
  producer.start()
  let readFrames = 32_768
  let buffer = UnsafeMutablePointer<Float>.allocate(capacity: readFrames * 2)
  var torn = 0
  var returned = 0
  var previous: Float = -1
  let deadline = DispatchTime.now().uptimeNanoseconds + 1_000_000_000
  while DispatchTime.now().uptimeNanoseconds < deadline {
    // Each read starts a whole safe span behind and copies a lot, so the producer laps it often.
    let result = ring.read(into: buffer, maxFrames: readFrames, maxBacklog: ring.safeSpan, keep: ring.safeSpan)
    for frame in 0..<result.frames {
      let left = buffer[frame * 2]
      let right = buffer[frame * 2 + 1]
      // Within one read, positions must rise by exactly one; across a drop they jump forward.
      if left != right || left <= previous || (frame > 0 && left != previous + 1) { torn += 1 }
      previous = left
    }
    returned += result.frames
  }
  simaudio_store_release(stop, 1)
  producerDone.wait()
  buffer.deallocate()
  stop.deallocate()
  check(returned > 10_000, "concurrent reader got frames (\(returned))")
  check(torn == 0, "concurrent reader never returns a torn or reordered frame (\(torn) bad)")
}

// MARK: ChunkBuffer

do {
  var chunks = ChunkBuffer()
  chunks.append([Float](repeating: 1, count: 1_000 * 2))
  let first = chunks.takeChunks()
  check(first.count == 2 && first.allSatisfy { $0.count == 960 }, "two whole 480-frame chunks from 1,000 frames")
  chunks.append([Float](repeating: 2, count: 440 * 2))
  let second = chunks.takeChunks()
  check(second.count == 1 && second[0].prefix(80) == ArraySlice(repeating: 1, count: 80), "the remainder leads the next chunk")
  check(chunks.samples.isEmpty, "no frames left over")
  check(chunks.takePadded() == nil, "nothing to pad when no frames wait")
  chunks.append([Float](repeating: 3, count: 100 * 2))
  let padded = chunks.takePadded()
  check(
    padded?.count == 960 && padded?.prefix(200) == ArraySlice(repeating: 3, count: 200)
      && padded?.suffix(760) == ArraySlice(repeating: 0, count: 760),
    "a partial chunk is padded with silence")
  check(chunks.samples.isEmpty, "padding takes the partial chunk")
}

// MARK: SineOscillator and Resampler

func zeroCrossingFrequency(_ left: [Float], rate: Double) -> Double {
  var crossings = 0
  for index in 1..<left.count where (left[index] >= 0) != (left[index - 1] >= 0) { crossings += 1 }
  return Double(crossings) / 2 / (Double(left.count) / rate)
}

do {
  var oscillator = SineOscillator(frequency: 1_000)
  var samples: [Float] = []
  let chunk = UnsafeMutablePointer<Float>.allocate(capacity: 960)
  for _ in 0..<100 {
    oscillator.fill(chunk, frames: 480)
    samples += UnsafeBufferPointer(start: chunk, count: 960)
  }
  chunk.deallocate()
  let left = stride(from: 0, to: samples.count, by: 2).map { samples[$0] }
  let jumps = (1..<left.count).map { abs(left[$0] - left[$0 - 1]) }.max() ?? 1
  check(abs(zeroCrossingFrequency(left, rate: 48_000) - 1_000) < 2, "tone is 1,000 Hz")
  // A 1 kHz sine at amplitude 0.25 moves at most 0.033 per sample at 48 kHz; a phase break moves more.
  check(jumps < 0.04, "tone phase is continuous across chunks")
  check(samples.allSatisfy { abs($0) <= 0.25 }, "tone stays at amplitude 0.25")
}

do {
  guard let resampler = Resampler(inputRate: 44_100) else {
    check(false, "resampler for 44.1 kHz")
    exit(1)
  }
  var output: [Float] = []
  let chunkFrames = 441
  let input = UnsafeMutablePointer<Float>.allocate(capacity: chunkFrames * 2)
  var phase = 0.0
  for _ in 0..<100 {  // 1 s at 44.1 kHz in 10 ms chunks
    for frame in 0..<chunkFrames {
      let value = Float(0.25 * sin(phase))
      input[frame * 2] = value
      input[frame * 2 + 1] = value
      phase += 2 * .pi * 1_000 / 44_100
    }
    resampler.process(input, frames: chunkFrames, appendingTo: &output)
  }
  input.deallocate()
  let frames = output.count / 2
  check(abs(frames - 48_000) < 256, "resampler turns 1 s at 44.1 kHz into about 48,000 frames (\(frames))")
  let left = stride(from: 2_000, to: output.count, by: 2).map { output[$0] }
  check(abs(zeroCrossingFrequency(left, rate: 48_000) - 1_000) < 5, "resampler keeps the 1,000 Hz pitch")
}

do {
  // Downsampling: 1 s at 96 kHz becomes about 48,000 frames at the same pitch.
  guard let resampler = Resampler(inputRate: 96_000) else {
    check(false, "resampler for 96 kHz")
    exit(1)
  }
  var output: [Float] = []
  let chunkFrames = 4_096
  let input = UnsafeMutablePointer<Float>.allocate(capacity: chunkFrames * 2)
  var phase = 0.0
  var fed = 0
  while fed < 96_000 {
    let frames = min(chunkFrames, 96_000 - fed)
    for frame in 0..<frames {
      let value = Float(0.25 * sin(phase))
      input[frame * 2] = value
      input[frame * 2 + 1] = value
      phase += 2 * .pi * 1_000 / 96_000
    }
    resampler.process(input, frames: frames, appendingTo: &output)
    fed += frames
  }
  input.deallocate()
  let frames = output.count / 2
  check(abs(frames - 48_000) < 256, "resampler turns 1 s at 96 kHz into about 48,000 frames (\(frames))")
  let left = stride(from: 2_000, to: output.count, by: 2).map { output[$0] }
  check(abs(zeroCrossingFrequency(left, rate: 48_000) - 1_000) < 5, "downsampling keeps the 1,000 Hz pitch")
}

// MARK: FrameWriter

/// Reads until a non-blocking pipe is empty, or until a blocking pipe is closed.
func drain(_ fd: Int32) -> [UInt8] {
  var out: [UInt8] = []
  var buffer = [UInt8](repeating: 0, count: 65_536)
  while true {
    let count = read(fd, &buffer, buffer.count)
    if count <= 0 { return out }
    out += buffer.prefix(count)
  }
}

timed {
  var fds: [Int32] = [0, 0]
  _ = pipe(&fds)
  _ = fcntl(fds[0], F_SETFL, O_NONBLOCK)
  let ring = AudioRing(capacityFrames: 65_536)
  var readyCount = 0
  let writer = FrameWriter(
    ring: ring, inputRate: 48_000, fd: fds[1], onFirstAudio: { readyCount += 1 }, onClosed: {})!
  writer.start()
  usleep(100_000)
  check(drain(fds[0]).isEmpty, "writer writes nothing before the first audio")

  // 25 ms of audio, then the producer stops: the writer keeps real-time pace with silence.
  let audio = [Float](repeating: 0.5, count: 1_200 * 2)
  ring.write(interleaved: audio, frames: 1_200, channels: 2)
  writer.notify()
  // Drain often: 0.5 s of output is larger than the pipe's 64 KB buffer.
  let begin = DispatchTime.now().uptimeNanoseconds
  var bytes = 0
  for _ in 0..<25 {
    usleep(20_000)
    bytes += drain(fds[0]).count
  }
  let elapsedChunks = Int((DispatchTime.now().uptimeNanoseconds - begin) / 10_000_000)
  check(bytes % OutputFormat.bytesPerChunk == 0, "writer writes whole 3,840-byte chunks (\(bytes))")
  let chunks = bytes / OutputFormat.bytesPerChunk
  // 2 chunks of audio, then one silent chunk for each 10 ms that passed.
  check(
    abs(chunks - 2 - elapsedChunks) <= 6,
    "a stalled producer gets silence at 10 ms per chunk (\(chunks) chunks, \(elapsedChunks) expected)")
  check(writer.stop(), "writer stops")
  check(readyCount == 1, "first audio is reported once")

  close(fds[0])
  close(fds[1])
}

do {
  var fds: [Int32] = [0, 0]
  _ = pipe(&fds)
  close(fds[0])
  let ring = AudioRing(capacityFrames: 65_536)
  let closed = DispatchSemaphore(value: 0)
  let writer = FrameWriter(
    ring: ring, inputRate: 48_000, fd: fds[1], onFirstAudio: {}, onClosed: { closed.signal() })!
  writer.start()
  let audio = [Float](repeating: 0.5, count: 480 * 2)
  ring.write(interleaved: audio, frames: 480, channels: 2)
  writer.notify()
  check(closed.wait(timeout: .now() + 2) == .success, "a closed stdout ends the writer")
  close(fds[1])
}

timed {
  // A producer with large buffers: 4,096 frames (85 ms) per write, longer than the
  // 50 ms base stall limit. Its gaps are its period, not a stall: no silence, real-time pace.
  var fds: [Int32] = [0, 0]
  _ = pipe(&fds)
  let ring = AudioRing(capacityFrames: 65_536)
  let writer = FrameWriter(ring: ring, inputRate: 48_000, fd: fds[1], onFirstAudio: {}, onClosed: {})!
  writer.start()
  var received: [UInt8] = []
  let reading = DispatchSemaphore(value: 0)
  Thread { received = drain(fds[0]); reading.signal() }.start()
  let audio = [Float](repeating: 0.5, count: 4_096 * 2)
  let start = Date()
  for index in 0..<15 {
    // Write 1 is 70 ms late, inside the 170 ms stall limit: late audio is jitter, not lost time.
    Thread.sleep(until: start + Double(index) * 4_096 / 48_000 + (index == 1 ? 0.07 : 0))
    ring.write(interleaved: audio, frames: 4_096, channels: 2)
    writer.notify()
  }
  // Then the producer stops: silence follows at real-time pace, from where its audio ends.
  Thread.sleep(forTimeInterval: 0.5)
  check(writer.stop(), "large-buffer writer stops")
  let elapsed = Date().timeIntervalSince(start)
  close(fds[1])
  reading.wait()
  close(fds[0])
  let samples = received.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
  let audioEnd = (samples.lastIndex { $0 != 0 } ?? 0) + 1
  check(audioEnd == 15 * 4_096 * 2 && !samples[..<audioEnd].contains(0), "a producer with 85 ms buffers gets its frames, with no silence in them (\(audioEnd / 2) frames)")
  check(abs(Double(samples.count / 2) / 48_000 - elapsed) < 0.05, "after it stops, the output keeps real-time pace (\(samples.count / 2) frames in \(elapsed) s)")
}

timed {
  // A 44.1 kHz producer through the whole writer: whole 48 kHz chunks, one "ready",
  // the same pitch, and about 48,000 frames per second of input.
  var fds: [Int32] = [0, 0]
  _ = pipe(&fds)
  let ring = AudioRing(capacityFrames: 65_536)
  var readyCount = 0
  let writer = FrameWriter(
    ring: ring, inputRate: 44_100, fd: fds[1], onFirstAudio: { readyCount += 1 }, onClosed: {})
  check(writer != nil, "writer accepts 44.1 kHz")
  writer?.start()
  var received: [UInt8] = []
  let reading = DispatchSemaphore(value: 0)
  Thread { received = drain(fds[0]); reading.signal() }.start()
  var chunk = [Float](repeating: 0, count: 441 * 2)
  var phase = 0.0
  let start = Date()
  for index in 0..<100 {
    Thread.sleep(until: start + Double(index) * 0.01)
    for frame in 0..<441 {
      chunk[frame * 2] = Float(0.25 * sin(phase))
      chunk[frame * 2 + 1] = chunk[frame * 2]
      phase += 2 * .pi * 1_000 / 44_100
    }
    ring.write(interleaved: chunk, frames: 441, channels: 2)
    writer?.notify()
  }
  // stop() does not drain the ring, so give the writer time; after the input ends it writes silence.
  Thread.sleep(forTimeInterval: 0.3)
  check(writer?.stop() == true, "44.1 kHz writer stops")
  close(fds[1])
  reading.wait()
  close(fds[0])
  check(received.count % OutputFormat.bytesPerChunk == 0, "44.1 kHz input comes out in whole chunks (\(received.count) bytes)")
  check(readyCount == 1, "44.1 kHz input reports ready once")
  let samples = received.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
  let lastSound = samples.lastIndex { $0 != 0 } ?? 0
  let frames = lastSound / 2 + 1
  check(abs(frames - 48_000) < 600, "1 s at 44.1 kHz comes out as about 48,000 frames before the silence (\(frames))")
  let left = stride(from: 4_000, to: lastSound, by: 2).map { samples[$0] }
  check(abs(zeroCrossingFrequency(left, rate: 48_000) - 1_000) < 10, "44.1 kHz input keeps the 1,000 Hz pitch")
}

do {
  let ring = AudioRing(capacityFrames: 65_536)
  for rate in [Double.nan, .infinity, 0, -48_000, 1e9] {
    check(FrameWriter(ring: ring, inputRate: rate, onFirstAudio: {}, onClosed: {}) == nil, "writer refuses rate \(rate)")
  }
}

// MARK: TapFormat

func pcm(_ flags: AudioFormatFlags, bits: UInt32, channels: UInt32 = 2, interleaved: Bool = true) -> AudioStreamBasicDescription {
  let perFrame = (interleaved ? channels : 1) * bits / 8
  return AudioStreamBasicDescription(
    mSampleRate: 48_000, mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: flags | kAudioFormatFlagIsPacked | (interleaved ? 0 : kAudioFormatFlagIsNonInterleaved),
    mBytesPerPacket: perFrame, mFramesPerPacket: 1, mBytesPerFrame: perFrame, mChannelsPerFrame: channels,
    mBitsPerChannel: bits, mReserved: 0)
}

func converted(_ format: TapFormat?, _ bytes: [UInt8]) -> [Float] {
  guard let format else { return [] }
  let count = bytes.count / format.sample.bytes
  var out = [Float](repeating: .nan, count: count)
  bytes.withUnsafeBytes { raw in out.withUnsafeMutableBufferPointer { format.convert(raw.baseAddress!, count: count, into: $0.baseAddress!) } }
  return out
}

do {
  let float32 = TapFormat(pcm(kAudioFormatFlagIsFloat, bits: 32))
  check(float32?.sample == .float32 && float32?.interleaved == true && float32?.channels == 2, "tap format: 32-bit float")
  check(TapFormat(pcm(kAudioFormatFlagIsFloat, bits: 32, interleaved: false))?.interleaved == false, "tap format: one buffer per channel")
  check(converted(float32, withUnsafeBytes(of: Float(0.5)) { Array($0) }) == [0.5], "32-bit float copies through")
  check(converted(TapFormat(pcm(kAudioFormatFlagIsFloat, bits: 64)), withUnsafeBytes(of: -0.25) { Array($0) }) == [-0.25], "64-bit float converts")
  let int16 = TapFormat(pcm(kAudioFormatFlagIsSignedInteger, bits: 16))
  check(converted(int16, [0x00, 0x40, 0x00, 0x80]) == [0.5, -1], "16-bit integers convert")
  let int24 = TapFormat(pcm(kAudioFormatFlagIsSignedInteger, bits: 24))
  check(converted(int24, [0x00, 0x00, 0x40, 0x00, 0x00, 0xC0]) == [0.5, -0.5], "24-bit packed integers convert")
  let int32 = TapFormat(pcm(kAudioFormatFlagIsSignedInteger, bits: 32))
  check(converted(int32, [0x00, 0x00, 0x00, 0x40]) == [0.5], "32-bit integers convert")
  check(TapFormat(pcm(kAudioFormatFlagIsFloat | kAudioFormatFlagIsBigEndian, bits: 32)) == nil, "tap format: big-endian is refused")
  check(TapFormat(pcm(0, bits: 16)) == nil, "tap format: unsigned integers are refused")
  check(TapFormat(pcm(kAudioFormatFlagIsSignedInteger, bits: 8)) == nil, "tap format: 8-bit is refused")
  var padded = pcm(kAudioFormatFlagIsSignedInteger, bits: 24)
  padded.mBytesPerFrame = 8
  check(TapFormat(padded) == nil, "tap format: 24 bits in 32 is refused")
  var noRate = pcm(kAudioFormatFlagIsFloat, bits: 32)
  noRate.mSampleRate = .infinity
  check(TapFormat(noRate) == nil, "tap format: an infinite rate is refused")
}

// MARK: Device and Permission

func procArgs(argc: Int32, _ strings: [String]) -> [UInt8] {
  var bytes = withUnsafeBytes(of: argc) { Array($0) }
  for (index, string) in strings.enumerated() {
    bytes += Array(string.utf8) + [0]
    // The executable path is followed by NUL padding.
    if index == 0 { bytes += [0, 0, 0] }
  }
  return bytes
}

do {
  let udid = "/2A7F27FD-2859-4016-9819-7AA5BA773844/"
  let buffer = procArgs(argc: 2, ["/sim/launchd_sim", "launchd_sim", "/Devices\(udid)data/plist", "HOME=/Devices\(udid)data"])
  check(
    HostProcesses.parseArguments(buffer) == ["launchd_sim", "/Devices\(udid)data/plist"],
    "argv parsing stops before the environment")
  let envOnly = procArgs(argc: 1, ["/sim/launchd_sim", "launchd_sim", "HOME=/Devices\(udid)data"])
  check(HostProcesses.parseArguments(envOnly)?.contains { $0.contains(udid) } == false, "a UDID only in the environment does not match")
  check(HostProcesses.parseArguments([1, 0]) == nil, "a short buffer has no arguments")

  // 100 is launchd_sim (parent 1); 200 is its forked child before exec (parent 100).
  let parents: [pid_t: pid_t] = [100: 1, 200: 100]
  check(rootMatch([100, 200], parent: { parents[$0] }) == 100, "the forked child is not taken for launchd_sim")
  check(rootMatch([200], parent: { _ in nil }) == nil, "a match without a known parent is not taken")

  setenv(disclaimedMarker, String(getpid()), 1)
  check(alreadyDisclaimed(), "the marker with this PID means already restarted")
  setenv(disclaimedMarker, String(getpid() + 1), 1)
  check(!alreadyDisclaimed(), "a marker inherited from another PID does not count")
  unsetenv(disclaimedMarker)
  check(!alreadyDisclaimed(), "no marker means not restarted")
}

print(failures == 0 ? "all passed" : "\(failures) failed")
exit(failures == 0 ? 0 : 1)
