import Foundation
import ObjectiveC

/// Reads the settings behind `simctl ui` with the same `SimDevice` getters that
/// simctl calls, so a read starts no process.
/// @ref LLP 0003#simulator-ui-settings — processes started together stop the video
enum SimulatorUiSettings {
    private static let getters = [
        "appearance": "currentUIInterfaceStyle",
        "increase_contrast": "currentIncreaseContrastMode",
        "content_size": "currentContentSizeCategory",
    ]

    static func read(udid: String, setting: String) throws -> Int {
        SimFrameworks.load()
        guard let device = FrameCapture.findSimDevice(udid: udid) else {
            throw NSError(domain: "SimulatorUiSettings", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "Device \(udid) not found"])
        }
        guard let getter = getters[setting] else {
            throw NSError(domain: "SimulatorUiSettings", code: 2,
                          userInfo: [NSLocalizedDescriptionKey: "Unknown setting \(setting)"])
        }
        let sel = NSSelectorFromString(getter)
        // A getter with another return type would be called with the wrong signature.
        guard let method = class_getInstanceMethod(type(of: device), sel),
              let types = method_getTypeEncoding(method), types[0] == CChar(UInt8(ascii: "q")) else {
            throw NSError(domain: "SimulatorUiSettings", code: 3,
                          userInfo: [NSLocalizedDescriptionKey: "\(getter) not available on this CoreSimulator"])
        }
        typealias Fn = @convention(c) (AnyObject, Selector) -> Int
        return unsafeBitCast(device.method(for: sel), to: Fn.self)(device, sel)
    }
}
