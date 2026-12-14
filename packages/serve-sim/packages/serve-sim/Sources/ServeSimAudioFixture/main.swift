// Test app for the audio tap e2e. Launch arguments:
//   -freq F             plays a looping F Hz sine in the app (AVAudioPlayer)
//   -systemSoundFreq G  plays a 1 s G Hz sine as a system sound every 2 s, which
//                       the simulator renders in systemsoundserver-simd
import AVFoundation
import AudioToolbox
import SwiftUI

/// A mono 16-bit WAV file of a sine, written to the app's temporary folder.
func writeTone(_ frequency: Double, seconds: Double, name: String) -> URL {
  let rate = 44_100
  let count = Int(Double(rate) * seconds)
  var data = Data()
  func u32(_ value: UInt32) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
  func u16(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
  data.append(contentsOf: Array("RIFF".utf8)); u32(UInt32(36 + count * 2))
  data.append(contentsOf: Array("WAVEfmt ".utf8)); u32(16); u16(1); u16(1)
  u32(UInt32(rate)); u32(UInt32(rate * 2)); u16(2); u16(16)
  data.append(contentsOf: Array("data".utf8)); u32(UInt32(count * 2))
  for index in 0..<count {
    let sample = sin(2 * .pi * frequency * Double(index) / Double(rate)) * 0.5 * 32_767
    u16(UInt16(bitPattern: Int16(sample)))
  }
  let url = FileManager.default.temporaryDirectory.appendingPathComponent(name)
  try? data.write(to: url)
  return url
}

final class TonePlayer {
  static let shared = TonePlayer()
  private var player: AVAudioPlayer?
  private var timer: Timer?
  private var started = false

  func start() {
    guard !started else { return }
    started = true
    let defaults = UserDefaults.standard
    try? AVAudioSession.sharedInstance().setCategory(.playback)
    try? AVAudioSession.sharedInstance().setActive(true)

    let frequency = defaults.double(forKey: "freq")
    if frequency > 0 {
      player = try? AVAudioPlayer(contentsOf: writeTone(frequency, seconds: 2, name: "tone.wav"))
      player?.numberOfLoops = -1
      player?.play()
      NSLog("ServeSimAudioFixture playing \(frequency) Hz")
    }

    let systemFrequency = defaults.double(forKey: "systemSoundFreq")
    if systemFrequency > 0 {
      var sound: SystemSoundID = 0
      AudioServicesCreateSystemSoundID(
        writeTone(systemFrequency, seconds: 1, name: "system.wav") as CFURL, &sound)
      AudioServicesPlaySystemSound(sound)
      timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in
        AudioServicesPlaySystemSound(sound)
      }
      NSLog("ServeSimAudioFixture playing system sound \(systemFrequency) Hz")
    }
  }
}

@main
struct ServeSimAudioFixture: App {
  var body: some Scene {
    WindowGroup {
      Color.orange.ignoresSafeArea().onAppear { TonePlayer.shared.start() }
    }
  }
}
