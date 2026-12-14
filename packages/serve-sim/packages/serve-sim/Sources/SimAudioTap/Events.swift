import Darwin
import Foundation

/// Exit codes of the process contract with serve-sim.
enum ExitCode: Int32 {
  case clean = 0
  case usage = 2
  case permissionRequired = 3
  case deviceNotFound = 4
  case failure = 5
}

enum ErrorCode: String {
  case usage
  case permissionRequired = "permission-required"
  case deviceNotFound = "device-not-found"
  case tapFailed = "tap-failed"
}

/// One stderr line. stdout carries only audio, so every message goes here as JSON.
enum Event: Equatable {
  case ready
  case processes([String])
  case error(ErrorCode, String)

  var jsonLine: String {
    switch self {
    case .ready:
      return #"{"event":"ready"}"#
    case .processes(let names):
      return #"{"event":"processes","names":["#
        + names.map(jsonString).joined(separator: ",") + "]}"
    case .error(let code, let message):
      return #"{"event":"error","code":"# + jsonString(code.rawValue)
        + #","message":"# + jsonString(message) + "}"
    }
  }
}

/// Encodes a JSON string literal. Non-ASCII text stays UTF-8, which JSON allows.
func jsonString(_ value: String) -> String {
  var out = "\""
  for scalar in value.unicodeScalars {
    switch scalar {
    case "\"": out += "\\\""
    case "\\": out += "\\\\"
    case "\n": out += "\\n"
    case "\r": out += "\\r"
    case "\t": out += "\\t"
    case _ where scalar.value < 0x20:
      out += String(format: "\\u%04x", scalar.value)
    default: out.unicodeScalars.append(scalar)
    }
  }
  return out + "\""
}

private let stderrLock = NSLock()

/// Writes one event as a whole line; the lock keeps lines from different threads apart.
func emit(_ event: Event) {
  let bytes = Array((event.jsonLine + "\n").utf8)
  stderrLock.lock()
  defer { stderrLock.unlock() }
  _ = bytes.withUnsafeBytes { writeAll(2, $0) }
}
private let eventQueue = DispatchQueue(label: "serve-sim-audio-tap.events")  // Non-fatal events, in order.
func post(_ event: Event) { eventQueue.async { emit(event) } }  // A full stderr blocks no caller.

/// Writes all of `bytes`. A non-blocking fd that is full waits in poll(). False when the reader is gone.
func writeAll(_ fd: Int32, _ bytes: UnsafeRawBufferPointer) -> Bool {
  var offset = 0
  while offset < bytes.count {
    let count = write(fd, bytes.baseAddress! + offset, bytes.count - offset)
    if count < 0 && errno == EINTR { continue }
    if count < 0 && errno == EAGAIN {
      var ready = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
      _ = poll(&ready, 1, -1)
      continue
    }
    if count <= 0 { return false }
    offset += count
  }
  return true
}

private let exitLatch: UnsafeMutablePointer<UInt64> = {
  let latch = UnsafeMutablePointer<UInt64>.allocate(capacity: 1)
  latch.initialize(to: 0)
  return latch
}()

/// True for the first caller only. Every exit path claims it, so a signal during
/// teardown or a timeout that fires late cannot change the exit code or add an event.
func claimExit() -> Bool { simaudio_exchange(exitLatch, 1) == 0 }

/// The longest an exit may take. A reader that stops reading stderr can block `emit`,
/// and a Core Audio call can block a stop; the timer exits anyway.
let exitTimeout = DispatchTimeInterval.seconds(2)

/// Exits with `code` after `exitTimeout`, whatever the calling thread is blocked on.
/// Arm it before the first `emit` of an exit path.
func armExitTimer(_ code: ExitCode) {
  DispatchQueue.global().asyncAfter(deadline: .now() + exitTimeout) { _exit(code.rawValue) }
}

/// Reports a failure and exits without teardown. Use only where teardown could block,
/// or where nothing needs it: the tap and aggregate device are private to this process.
/// If another exit is already under way, this thread waits for it instead.
func fail(_ exitCode: ExitCode, _ code: ErrorCode, _ message: String) -> Never {
  guard claimExit() else { while true { pause() } }
  armExitTimer(exitCode)
  emit(.error(code, message))
  _exit(exitCode.rawValue)
}
