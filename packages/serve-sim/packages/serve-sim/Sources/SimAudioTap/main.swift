// serve-sim-audio-tap: sends one simulator's audio output to stdout.
//
//   serve-sim-audio-tap --udid <UDID> [--source tap|tone] [--frequency <Hz>] [--no-disclaim]
//
// stdout: interleaved 32-bit float little-endian, 2 channels, 48 kHz, in chunks of
//         480 frames (3,840 bytes), at real-time pace. Nothing else.
// stderr: JSON lines: {"event":"ready"}, {"event":"processes","names":[...]},
//         {"event":"error","code":...,"message":...}.
//         The caller must keep reading stderr. A full stderr pipe stops the helper's
//         events; an exit still happens within 2 s.
// Exit:   0 after SIGTERM or SIGINT, 2 usage, 3 permission required,
//         4 simulator not found or shut down, 5 other failure.
import Darwin
import Foundation

signal(SIGPIPE, SIG_IGN)

let options: Options
switch parseOptions(Array(CommandLine.arguments.dropFirst())) {
case .success(let parsed): options = parsed
case .failure(let error): fail(.usage, .usage, "\(error.message)\n\(usageText)")
}

let control = DispatchQueue(label: "serve-sim-audio-tap.control")
// Signals get their own queue, so a blocked Core Audio call on `control` cannot hold them.
let signalQueue = DispatchQueue(label: "serve-sim-audio-tap.signals")
let ring = AudioRing(capacityFrames: 65_536)
var writer: FrameWriter?

/// Clean stop on `control`. If the stop blocks, the timer exits anyway. Only the first
/// exit request counts.
func shutdown(_ code: ExitCode, error: (ErrorCode, String)? = nil) {
  guard claimExit() else { return }
  armExitTimer(code)
  if let error { emit(.error(error.0, error.1)) }
  control.async {
    writer?.stop()
    _exit(code.rawValue)
  }
}

var signalSources: [DispatchSourceSignal] = []
for number in [SIGTERM, SIGINT] {
  signal(number, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: number, queue: signalQueue)
  source.setEventHandler { shutdown(.clean) }
  source.resume()
  signalSources.append(source)
}

func makeWriter(rate: Double) -> FrameWriter {
  guard
    let made = FrameWriter(
      ring: ring, inputRate: rate,
      onFirstAudio: { post(.ready) },  // A full stderr must not stop audio.
      // The reader closed stdout: nobody listens, so stop quietly.
      onClosed: { shutdown(.clean) })
  else { fail(.failure, .tapFailed, "cannot convert \(rate) Hz audio to 48000 Hz") }
  return made
}

switch options.source {
case .tone:
  let made = makeWriter(rate: OutputFormat.sampleRate)
  control.sync { writer = made; made.start() }  // `shutdown` reads both on `control`.
  ToneSource(frequency: options.frequency, ring: ring, writer: made).start()

case .tap:
  fail(.failure, .tapFailed, "this build has no Core Audio tap yet; use --source tone")
}

dispatchMain()
