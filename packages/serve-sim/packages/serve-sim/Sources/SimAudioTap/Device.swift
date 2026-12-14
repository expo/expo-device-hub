import Darwin
import Foundation

enum HostProcesses {
  static func all() -> [pid_t] {
    let count = proc_listallpids(nil, 0)
    guard count > 0 else { return [] }
    // Room for processes that start between the two calls.
    var pids = [pid_t](repeating: 0, count: Int(count) + 64)
    let filled = pids.withUnsafeMutableBytes {
      proc_listallpids($0.baseAddress, Int32($0.count))
    }
    return Array(pids.prefix(Int(max(filled, 0)))).filter { $0 > 0 }
  }

  static func name(_ pid: pid_t) -> String {
    var buffer = [CChar](repeating: 0, count: 256)
    guard proc_name(pid, &buffer, UInt32(buffer.count)) > 0 else { return "" }
    return String(cString: buffer)
  }

  static func parent(_ pid: pid_t) -> pid_t? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
    return pid_t(info.pbi_ppid)
  }

  /// argv, without the environment that follows it, or nil when unreadable.
  static func arguments(_ pid: pid_t) -> [String]? {
    var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
    var size = 0
    guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 4 else { return nil }
    var buffer = [UInt8](repeating: 0, count: size)
    guard sysctl(&mib, 3, &buffer, &size, nil, 0) == 0, size > 4 else { return nil }
    return parseArguments(Array(buffer.prefix(size)))
  }

  /// argv from a KERN_PROCARGS2 buffer: argc (Int32), the executable path, NUL
  /// padding, then argc NUL-ended strings. The environment after them is left out.
  static func parseArguments(_ buffer: [UInt8]) -> [String]? {
    let size = buffer.count
    guard size > 4 else { return nil }
    let argc = buffer.withUnsafeBytes { Int($0.loadUnaligned(as: Int32.self)) }
    var index = 4
    while index < size && buffer[index] != 0 { index += 1 }
    while index < size && buffer[index] == 0 { index += 1 }
    var argv: [String] = []
    while argv.count < argc && index < size {
      let start = index
      while index < size && buffer[index] != 0 { index += 1 }
      argv.append(String(decoding: buffer[start..<index], as: UTF8.self))
      index += 1
    }
    return argv
  }

  /// True when `root` is `pid` or one of its ancestors.
  static func descends(_ pid: pid_t, from root: pid_t) -> Bool {
    var current = pid
    for _ in 0..<64 {
      if current == root { return true }
      guard current > 1, let next = parent(current), next != current else { return false }
      current = next
    }
    return false
  }
}

/// Finds the `launchd_sim` of one simulator. Its argument is the bootstrap plist
/// inside the device's data folder, `.../Devices/<UDID>/data/...`. A child that
/// launchd_sim has forked but not yet exec'd has the same name and arguments, so
/// the match whose parent is not itself a match is the real one.
func findLaunchdSim(udid: String) -> pid_t? {
  let marker = "/\(udid.uppercased())/"
  let matches = Set(
    HostProcesses.all().filter { pid in
      HostProcesses.name(pid) == "launchd_sim"
        && (HostProcesses.arguments(pid)?.contains { $0.uppercased().contains(marker) } ?? false)
    })
  return rootMatch(matches, parent: HostProcesses.parent)
}

/// The match whose parent is known and is not itself a match.
func rootMatch(_ matches: Set<pid_t>, parent: (pid_t) -> pid_t?) -> pid_t? {
  matches.first { pid in parent(pid).map { !matches.contains($0) } ?? false }
}
