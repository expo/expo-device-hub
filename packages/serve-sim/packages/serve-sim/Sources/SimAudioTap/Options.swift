import Foundation

/// Output format of the helper: the same in tap and tone mode.
enum OutputFormat {
  static let sampleRate = 48_000.0
  static let channels = 2
  /// 10 ms at 48 kHz.
  static let framesPerChunk = 480
  static let bytesPerChunk = framesPerChunk * channels * MemoryLayout<Float>.size
}

enum AudioSource: String {
  case tap
  case tone
}

struct Options: Equatable {
  var udid: String
  var source: AudioSource = .tap
  var frequency: Double = 440
  var disclaim = true
}

let usageText =
  "usage: serve-sim-audio-tap --udid <UDID> [--source tap|tone] [--frequency <Hz>] [--no-disclaim]"

/// Parses argv without the program name. A failure returns the reason; the caller exits 2.
func parseOptions(_ arguments: [String]) -> Result<Options, UsageError> {
  var udid: String?
  var source = AudioSource.tap
  var frequency = 440.0
  var disclaim = true
  var index = 0

  func value(_ flag: String) -> Result<String, UsageError> {
    index += 1
    guard index < arguments.count else { return .failure(UsageError("\(flag) needs a value")) }
    return .success(arguments[index])
  }

  while index < arguments.count {
    let argument = arguments[index]
    switch argument {
    case "--udid":
      switch value(argument) {
      case .failure(let error): return .failure(error)
      case .success(let raw):
        // A UDID is a UUID; matching it in launchd_sim's arguments relies on that shape.
        guard let parsed = UUID(uuidString: raw) else {
          return .failure(UsageError("--udid must be a simulator UDID, not \(raw)"))
        }
        udid = parsed.uuidString
      }
    case "--source":
      switch value(argument) {
      case .failure(let error): return .failure(error)
      case .success(let raw):
        guard let parsed = AudioSource(rawValue: raw) else {
          return .failure(UsageError("--source must be tap or tone, not \(raw)"))
        }
        source = parsed
      }
    case "--frequency":
      switch value(argument) {
      case .failure(let error): return .failure(error)
      case .success(let raw):
        // Below Nyquist (24 kHz) with margin, so the tone is a clean sine.
        guard let parsed = Double(raw), parsed.isFinite, parsed >= 1, parsed <= 20_000 else {
          return .failure(UsageError("--frequency must be a number from 1 to 20000, not \(raw)"))
        }
        frequency = parsed
      }
    case "--no-disclaim":
      disclaim = false
    default:
      return .failure(UsageError("unknown argument \(argument)"))
    }
    index += 1
  }

  guard let udid else { return .failure(UsageError("--udid is required")) }
  return .success(Options(udid: udid, source: source, frequency: frequency, disclaim: disclaim))
}

struct UsageError: Error, Equatable {
  let message: String
  init(_ message: String) { self.message = message }
}
