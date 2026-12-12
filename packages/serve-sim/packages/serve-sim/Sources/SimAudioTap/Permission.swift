import CoreFoundation
import Darwin
import Foundation
import MachO

/// Set on the re-executed helper so it does not disclaim again. Its value is the PID,
/// which the in-place restart keeps, so a value inherited from a parent does not match.
let disclaimedMarker = "SERVE_SIM_AUDIO_TAP_DISCLAIMED"

func alreadyDisclaimed() -> Bool {
  guard let value = getenv(disclaimedMarker) else { return false }
  return String(cString: value) == String(getpid())
}

/// Starts this executable again in place (same PID, same stdio) as its own
/// responsible process. macOS then asks about this helper, not about the
/// terminal or Node that started serve-sim. Returns only on failure.
// @ref LLP 0032#ios-capture-permission — the helper owns the permission, like turtle-tcc-fda
func reexecDisclaimed() -> String {
  // -2 is RTLD_DEFAULT. The symbol is private, so look it up instead of linking it.
  guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim")
  else { return "responsibility_spawnattrs_setdisclaim is unavailable" }
  typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
  let disclaim = unsafeBitCast(symbol, to: Disclaim.self)

  guard let path = executablePath() else { return "cannot find the helper path" }

  var attributes: posix_spawnattr_t?
  guard posix_spawnattr_init(&attributes) == 0 else { return "posix_spawnattr_init failed" }
  defer { posix_spawnattr_destroy(&attributes) }
  var status = posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETEXEC))
  if status == 0 { status = disclaim(&attributes, 1) }
  guard status == 0 else { return "cannot set spawn attributes: \(String(cString: strerror(status)))" }

  let argv = [path] + CommandLine.arguments.dropFirst()
  var environment = ProcessInfo.processInfo.environment
  environment[disclaimedMarker] = String(getpid())
  let env = environment.map { "\($0.key)=\($0.value)" }
  var argvPointers = argv.map { strdup($0) } + [nil]
  var envPointers = env.map { strdup($0) } + [nil]
  defer {
    argvPointers.forEach { free($0) }
    envPointers.forEach { free($0) }
  }
  var pid: pid_t = 0
  status = posix_spawn(&pid, path, nil, &attributes, &argvPointers, &envPointers)
  return "cannot restart the helper: \(String(cString: strerror(status)))"
}

/// The running executable, not the caller-provided argv[0].
func executablePath() -> String? {
  var size = UInt32(PATH_MAX)
  var buffer = [CChar](repeating: 0, count: Int(size))
  if _NSGetExecutablePath(&buffer, &size) != 0 {
    // `size` now holds the length it needs.
    buffer = [CChar](repeating: 0, count: Int(size))
    guard _NSGetExecutablePath(&buffer, &size) == 0 else { return nil }
  }
  return String(cString: buffer)
}

enum CapturePermission {
  case granted
  case denied
  case unknown
}

/// Reads the "System Audio Recording" decision without prompting, so a known denial
/// fails at once. It runs before the tap, after a failed start, and on every refresh.
/// A denial answered at the prompt was not tested.
private typealias Preflight = @convention(c) (CFString, CFDictionary?) -> Int32

/// Looked up once: the tap checks it again on every refresh.
private let tccPreflight: Preflight? = {
  guard
    let tcc = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW),
    let symbol = dlsym(tcc, "TCCAccessPreflight")
  else { return nil }
  return unsafeBitCast(symbol, to: Preflight.self)
}()

func preflightAudioCapture() -> CapturePermission {
  guard let preflight = tccPreflight else { return .unknown }
  switch preflight("kTCCServiceAudioCapture" as CFString, nil) {
  case 0: return .granted
  case 1: return .denied
  default: return .unknown
  }
}
