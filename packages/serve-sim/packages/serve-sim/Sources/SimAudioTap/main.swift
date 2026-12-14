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
//         Exit 5 with a tap-failed message "the tap's format changed ..." means the host
//         output format changed; it is safe to start the helper again. The change is
//         found within 250 ms, so up to 250 ms of audio before the exit can be wrong.
import Darwin
import Foundation

/// Time for the first IOProc call. The first call waits while macOS shows its prompt.
let permissionTimeout = DispatchTimeInterval.seconds(5)
let helperPath = executablePath() ?? CommandLine.arguments[0]

signal(SIGPIPE, SIG_IGN)

let options: Options
switch parseOptions(Array(CommandLine.arguments.dropFirst())) {
case .success(let parsed): options = parsed
case .failure(let error): fail(.usage, .usage, "\(error.message)\n\(usageText)")
}

if options.source == .tap && options.disclaim && !alreadyDisclaimed() {
  fail(.failure, .tapFailed, reexecDisclaimed())
}

let control = DispatchQueue(label: "serve-sim-audio-tap.control")
// Signals get their own queue, so a blocked Core Audio call on `control` cannot hold them.
let signalQueue = DispatchQueue(label: "serve-sim-audio-tap.signals")
let ring = AudioRing(capacityFrames: 65_536)
var tap: SimulatorTap?
var writer: FrameWriter?
// Global, so the source lives as long as the process; a local one is released and never fires.
var simulatorExit: DispatchSourceProcess?
let firstAudio = DispatchSemaphore(value: 0)

/// Clean stop on `control`. If the stop blocks, the timer exits anyway. Only the first
/// exit request counts.
func shutdown(_ code: ExitCode, error: (ErrorCode, String)? = nil) {
  guard claimExit() else { return }
  armExitTimer(code)
  if let error { emit(.error(error.0, error.1)) }
  control.async {
    tap?.stop()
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
      // Signal first, and post `ready`: a full stderr must not stop the audio
      // or make the 5 s timer report a missing permission.
      onFirstAudio: {
        firstAudio.signal()
        post(.ready)
      },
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
  // @ref LLP 0032#ios-capture-permission — never hang on the prompt; report and exit
  // Armed first, before the process scan, the TCC check, and any Core Audio call,
  // so none of them can hang the helper.
  DispatchQueue.global().async {
    if firstAudio.wait(timeout: .now() + permissionTimeout) == .timedOut {
      fail(
        .permissionRequired, .permissionRequired,
        "no audio within 5 s: allow System Audio Recording for \(helperPath)")
    }
  }

  guard let launchdSim = findLaunchdSim(udid: options.udid) else {
    fail(.deviceNotFound, .deviceNotFound, "no booted simulator has UDID \(options.udid)")
  }
  // launchd_sim ends when the simulator shuts down.
  let exitWatch = DispatchSource.makeProcessSource(identifier: launchdSim, eventMask: .exit, queue: signalQueue)
  simulatorExit = exitWatch
  exitWatch.setEventHandler {
    shutdown(.deviceNotFound, error: (.deviceNotFound, "simulator \(options.udid) shut down"))
  }
  exitWatch.resume()
  if kill(launchdSim, 0) != 0 && errno == ESRCH {
    fail(.deviceNotFound, .deviceNotFound, "simulator \(options.udid) shut down")
  }

  if preflightAudioCapture() == .denied {
    fail(.permissionRequired, .permissionRequired, "macOS denied System Audio Recording for \(helperPath)")
  }

  control.async {
    let made = SimulatorTap(launchdSim: launchdSim, queue: control) { exitCode, code, message in
      shutdown(exitCode, error: (code, message))
    }
    tap = made
    do {
      try made.create()
      let madeWriter = makeWriter(rate: made.sampleRate)
      writer = madeWriter
      madeWriter.start()
      try made.start(ring: ring, onAudio: { madeWriter.notify() })
    } catch let error as TapError {
      // A "Don't Allow" answered during AudioDeviceStart can end it with an error.
      if preflightAudioCapture() == .denied {
        shutdown(.permissionRequired, error: (.permissionRequired, "macOS denied System Audio Recording for \(helperPath)"))
      } else {
        shutdown(.failure, error: (.tapFailed, error.message))
      }
    } catch {
      shutdown(.failure, error: (.tapFailed, "\(error)"))
    }
  }
}

dispatchMain()
