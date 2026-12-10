import Foundation
import ObjectiveC
import Darwin
import StreamingPolicy
import CoreDeviceShim

/// Per-event HID logging is gated behind `SERVE_SIM_DEBUG_HID`. These lines fire
/// on every touch/move/button/key/crown event — a single drag emits a dozen —
/// so by default they flood stdout (and anything mirroring it) for no benefit.
/// Failure diagnostics ("returned nil", "unavailable", "not found") stay on
/// `print` so real problems are always visible.
private let hidDebugEnabled = ProcessInfo.processInfo.environment["SERVE_SIM_DEBUG_HID"] != nil

@inline(__always)
private func hidLog(_ message: @autoclosure () -> String) {
    guard hidDebugEnabled else { return }
    print(message())
    // Keep debug lines in order with the transport notices on unbuffered stderr.
    fflush(stdout)
}

/// Injects touch, button, and orientation HID events into the iOS Simulator.
///
/// Uses IndigoHIDMessageForMouseNSEvent to create touch messages and
/// IndigoHIDMessageForButton for hardware button presses, sent via
/// SimDeviceLegacyHIDClient. Supported iOS devices use per-display Universal HID
/// touch reports and CoreDevice's HIDKeyboard. Foldables also use CoreDevice
/// vendor control for orientation; other devices use PurpleWorkspacePort / GSEvent.
///
/// The real C signature for touch is:
///   IndigoHIDMessageForMouseNSEvent(CGPoint*, CGPoint*, IndigoHIDTarget, NSEventType, NSSize, IndigoHIDEdge)
/// On arm64: x0=CGPoint*, x1=CGPoint*/NULL, x2=target, x3=eventType, d0/d1=NSSize, x4=edge.
/// Apple's Simulator.app always passes NSSize(1.0, 1.0), making ratio = point / 1.0 = point.
/// The edge parameter (x4) controls whether iOS treats the touch as a system edge gesture
/// (e.g. bottom edge = swipe-to-home on Face ID devices).
actor HIDInjector {
    let queue = DispatchSerialQueue(label: "hid-injector", qos: .userInteractive)
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }

    private var hidClient: NSObject?
    private var sendSel: Selector?
    private var simDevice: NSObject?
    private var deviceUDID: String?
    private var selectedScreenID: UInt32?
    private var singleIntegratedScreenID: UInt32?
    private var nativeScreenRotations: [UInt32: Int] = [:]
    private var isFoldable = false
    private var digitizerCapability: CoreDeviceCapabilityObject?
    private var keyboardCapability: CoreDeviceCapabilityObject?
    private var usesUniversalHID: Bool { digitizerCapability != nil }
    private var touchTarget = HIDTargetPolicy()
    private var multiTouchTarget = HIDTargetPolicy()
    /// CoreDevice services found after a legacy fallback, adopted between gestures.
    private var coreDeviceHandoff = CoreDeviceHIDHandoff<(digitizer: CoreDeviceCapabilityObject, keyboard: CoreDeviceCapabilityObject)>()
    private var coreDeviceRetry: Task<Void, Never>?
    /// Set by dispose; no retry starts after it.
    private var disposed = false
    /// Legacy contacts still down. The shared touch target can end one viewer's
    /// gesture while another viewer's legacy move keeps the contact down.
    private var legacyTouchDown = false
    private var legacyMultiTouchDown = false
    /// Legacy key-downs without their key-up; the transport stays until they are released.
    private var heldLegacyKeys = Set<UInt32>()

    deinit { coreDeviceRetry?.cancel() }

    // IndigoHIDMessageForMouseNSEvent(CGPoint*, CGPoint*, IndigoHIDTarget, NSEventType, NSSize, IndigoHIDEdge)
    // arm64 ABI: pointer/int params → x0-x4, float params → d0-d1 (independent numbering).
    // CGFloat params map to d0 (NSSize.width) and d1 (NSSize.height).
    private typealias IndigoMouseFunc = @convention(c) (
        UnsafePointer<CGPoint>, UnsafePointer<CGPoint>?, UInt32, Int32, CGFloat, CGFloat, UInt32
    ) -> UnsafeMutableRawPointer?
    private var mouseFunc: IndigoMouseFunc?

    // IndigoHIDMessageForButton(int eventSource, int direction, int target) -> IndigoMessage*
    private typealias IndigoButtonFunc = @convention(c) (Int32, Int32, Int32) -> UnsafeMutableRawPointer?
    private var buttonFunc: IndigoButtonFunc?

    // IndigoHIDMessageForHIDArbitrary(uint32 target, uint32 page, uint32 usage, uint32 direction) -> IndigoMessage*
    // direction: 1 = down, 2 = up. Routes any (page, usage) HID pair — used for
    // power / volume / action / side buttons whose codes ship in DeviceKit's
    // chrome.json. Unlike IndigoHIDMessageForButton's home press, these are
    // delivered to the digitizer target and are honored on Xcode 26.
    private typealias IndigoHIDArbitraryFunc = @convention(c) (UInt32, UInt32, UInt32, UInt32) -> UnsafeMutableRawPointer?
    private var hidArbitraryFunc: IndigoHIDArbitraryFunc?

    // IndigoHIDMessageForKeyboardArbitrary(uint32_t keyCode, uint32_t direction) -> IndigoMessage*
    // direction: 1 = key down, 2 = key up
    private typealias IndigoKeyboardFunc = @convention(c) (UInt32, UInt32) -> UnsafeMutableRawPointer?
    private var keyboardFunc: IndigoKeyboardFunc?

    // IndigoHIDMessageForDigitalCrownEvent(double rotationalDelta) -> IndigoMessage*
    private typealias IndigoDigitalCrownFunc = @convention(c) (Double) -> UnsafeMutableRawPointer?
    private var digitalCrownFunc: IndigoDigitalCrownFunc?

    // NOTE: scroll is NOT a native HID event on the simulator — see the "Scroll
    // events" section below. Device Hub's trackpad-capture path requires private
    // Apple HID entitlements an unprivileged helper can't have, and synthetic
    // scroll events are ignored by iOS, so we scroll via a touch drag instead.

    func setup(deviceUDID: String) async throws {
        SimFrameworks.load()
        guard let device = FrameCapture.findSimDevice(udid: deviceUDID) else {
            throw NSError(domain: "HIDInjector", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "Device \(deviceUDID) not found"])
        }
        self.simDevice = device
        self.deviceUDID = deviceUDID
        // Device Hub's physical orientation is relative to each panel's mounting.
        // Read the static device profile once; capture supplies the active screen ID.
        let displayProfile = SimulatorDisplayProfile.read(from: device)
        self.nativeScreenRotations = displayProfile.nativeRotations
        self.isFoldable = displayProfile.isFoldable
        // @ref LLP 0004#touch-transport — ordinary iOS can also have a disconnected legacy digitizer.
        let runtimeSelector = NSSelectorFromString("runtime")
        let runtime = device.responds(to: runtimeSelector)
            ? device.perform(runtimeSelector)?.takeUnretainedValue() as? NSObject : nil
        let runtimeIdentifier = runtime?.value(forKey: "identifier") as? String ?? ""
        let ordinaryIOS = displayProfile.integratedDisplayCount == 1 &&
            runtimeIdentifier.hasPrefix("com.apple.CoreSimulator.SimRuntime.iOS-")
        singleIntegratedScreenID = ordinaryIOS ? displayProfile.singleIntegratedScreenID : nil
        var retryCoreDevice = false
        if isFoldable || ordinaryIOS {
            do {
                useCoreDeviceHID(try await openCoreDeviceHID(deviceUDID: deviceUDID))
                fputs("[hid] Using CoreDevice touch transport\n", stderr)
            } catch {
                // Older host frameworks/runtimes may not expose these capabilities.
                // Duo cannot fall back: its inner legacy service is disconnected.
                // A digitizer without the keyboard service means CoreDevice owns guest
                // input but cannot start delivery; legacy sends would be acknowledged
                // and dropped, so report input as unavailable instead.
                if isFoldable || (error as NSError).code == CoreDeviceHIDServices.keyboardServiceUnavailable { throw error }
                digitizerCapability = nil
                keyboardCapability = nil
                fputs("[hid] CoreDevice HID unavailable; using legacy input: \(error)\n", stderr)
                // @ref LLP 0004#touch-transport — a lookup can fail while CoreDevice is still starting.
                retryCoreDevice = (error as NSError).code == CoreDeviceHIDServices.capabilityLookupFailed
            }
        }
        setScreen(screenID: nil)

        guard let funcPtr = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "IndigoHIDMessageForMouseNSEvent") else {
            throw NSError(domain: "HIDInjector", code: 5,
                          userInfo: [NSLocalizedDescriptionKey: "IndigoHIDMessageForMouseNSEvent not found"])
        }
        self.mouseFunc = unsafeBitCast(funcPtr, to: IndigoMouseFunc.self)

        if let buttonPtr = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "IndigoHIDMessageForButton") {
            self.buttonFunc = unsafeBitCast(buttonPtr, to: IndigoButtonFunc.self)
            hidLog("[hid] IndigoHIDMessageForButton loaded")
        } else {
            print("[hid] Warning: IndigoHIDMessageForButton not found")
        }

        if let arbPtr = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "IndigoHIDMessageForHIDArbitrary") {
            self.hidArbitraryFunc = unsafeBitCast(arbPtr, to: IndigoHIDArbitraryFunc.self)
            hidLog("[hid] IndigoHIDMessageForHIDArbitrary loaded")
        } else {
            print("[hid] Warning: IndigoHIDMessageForHIDArbitrary not found")
        }

        if let keyboardPtr = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "IndigoHIDMessageForKeyboardArbitrary") {
            self.keyboardFunc = unsafeBitCast(keyboardPtr, to: IndigoKeyboardFunc.self)
            hidLog("[hid] IndigoHIDMessageForKeyboardArbitrary loaded")
        } else {
            print("[hid] Warning: IndigoHIDMessageForKeyboardArbitrary not found")
        }

        if let crownPtr = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "IndigoHIDMessageForDigitalCrownEvent") {
            self.digitalCrownFunc = unsafeBitCast(crownPtr, to: IndigoDigitalCrownFunc.self)
            hidLog("[hid] IndigoHIDMessageForDigitalCrownEvent loaded")
        } else {
            print("[hid] Warning: IndigoHIDMessageForDigitalCrownEvent not found")
        }


        guard let hidClass = NSClassFromString("_TtC12SimulatorKit24SimDeviceLegacyHIDClient") else {
            throw NSError(domain: "HIDInjector", code: 2,
                          userInfo: [NSLocalizedDescriptionKey: "SimDeviceLegacyHIDClient not found"])
        }

        let initSel = NSSelectorFromString("initWithDevice:error:")
        typealias HIDInitFunc = @convention(c) (AnyObject, Selector, AnyObject, AutoreleasingUnsafeMutablePointer<NSError?>) -> AnyObject?
        guard let initIMP = class_getMethodImplementation(hidClass, initSel) else {
            throw NSError(domain: "HIDInjector", code: 3,
                          userInfo: [NSLocalizedDescriptionKey: "Cannot get init method"])
        }
        let initFunc = unsafeBitCast(initIMP, to: HIDInitFunc.self)

        var error: NSError?
        let client = initFunc(hidClass.alloc(), initSel, device, &error)
        if let error { throw error }
        guard let clientObj = client as? NSObject else {
            throw NSError(domain: "HIDInjector", code: 4,
                          userInfo: [NSLocalizedDescriptionKey: "Failed to create HID client"])
        }

        self.hidClient = clientObj
        self.sendSel = NSSelectorFromString("sendWithMessage:freeWhenDone:completionQueue:completion:")
        hidLog("[hid] SimDeviceLegacyHIDClient created")
        hidLog("[hid] IndigoHIDMessageForMouseNSEvent loaded (with edge gesture support)")
        // Only a usable injector looks for CoreDevice again; a failed setup stays failed.
        // Setup can finish after a dispose that ran while it waited for CoreDevice.
        if retryCoreDevice && !disposed { retryCoreDeviceHID(deviceUDID: deviceUDID) }
    }

    private func openCoreDeviceHID(deviceUDID: String) async throws
        -> (digitizer: CoreDeviceCapabilityObject, keyboard: CoreDeviceCapabilityObject) {
        // Duo keeps its existing requirement for both transports. Ordinary iOS
        // touch must remain usable when only the optional keyboard is missing.
        guard SSCoreDeviceDigitizerAvailable() else {
            throw NSError(domain: "HIDInjector", code: 6,
                          userInfo: [NSLocalizedDescriptionKey: "CoreDevice touch transport is unavailable (missing symbols or unsupported value layout)"])
        }
        let keyboardAvailable = SSCoreDeviceKeyboardAvailable()
        if isFoldable && !keyboardAvailable {
            throw NSError(domain: "HIDInjector", code: 7,
                          userInfo: [NSLocalizedDescriptionKey: "CoreDevice keyboard transport is unavailable (missing symbols or unsupported value layout)"])
        }
        return try await CoreDeviceHIDServices.open(
            digitizer: {
                try await CoreDeviceBridge.shared.capability(
                    udid: deviceUDID,
                    metadataSymbol: "$s10CoreDevice29UniversalHIDServiceCapabilityVN",
                    witnessSymbol: "$s10CoreDevice29UniversalHIDServiceCapabilityVAA0bE0AAWP"
                )
            },
            keyboard: {
                // Opening this service also starts guest HID delivery. Request
                // it even when the optional key encoder is unavailable.
                try await CoreDeviceBridge.shared.capability(
                    udid: deviceUDID,
                    metadataSymbol: "$s10CoreDevice21KeyboardHIDCapabilityVN",
                    witnessSymbol: "$s10CoreDevice21KeyboardHIDCapabilityVAA0B10CapabilityAAWP"
                )
            }
        )
    }

    private func useCoreDeviceHID(_ services: (digitizer: CoreDeviceCapabilityObject, keyboard: CoreDeviceCapabilityObject)) {
        digitizerCapability = services.digitizer
        keyboardCapability = services.keyboard
        if !SSCoreDeviceKeyboardAvailable() {
            fputs("[hid] CoreDevice keyboard unavailable; touch input remains available\n", stderr)
        }
    }

    /// Keeps looking up CoreDevice HID after a legacy fallback. Legacy input stops
    /// reaching UIKit once CoreDevice owns guest input.
    private func retryCoreDeviceHID(deviceUDID: String) {
        coreDeviceRetry = Task { [weak self] in
            var retry = CoreDeviceHIDRetry()
            let clock = ContinuousClock()
            let start = clock.now
            while true {
                guard let delay = retry.nextDelay(after: clock.now - start) else {
                    fputs("[hid] CoreDevice HID retry stopped: still unavailable; keeping legacy input\n", stderr)
                    return
                }
                do { try await Task.sleep(for: delay) } catch { return }
                guard let self else { return }
                do {
                    let services = try await self.openCoreDeviceHID(deviceUDID: deviceUDID)
                    await self.offerCoreDeviceHID(services)
                    return
                } catch {
                    // dispose cancels the task; a lookup cut short then is not a failure.
                    if Task.isCancelled || error is CancellationError { return }
                    let code = (error as NSError).code
                    guard code == CoreDeviceHIDServices.capabilityLookupFailed
                        || code == CoreDeviceHIDServices.keyboardServiceUnavailable else {
                        fputs("[hid] CoreDevice HID retry stopped: \(error)\n", stderr)
                        return
                    }
                    hidLog("[hid] CoreDevice HID still unavailable: \(error)")
                    retry.recordFailure()
                }
            }
        }
    }

    private func offerCoreDeviceHID(_ services: (digitizer: CoreDeviceCapabilityObject, keyboard: CoreDeviceCapabilityObject)) {
        guard !Task.isCancelled, !disposed else { return }
        coreDeviceHandoff.offer(services)
        fputs("[hid] CoreDevice HID became available; input moves to it when no touch, scroll, or key is in progress\n", stderr)
        adoptPendingCoreDeviceHID()
    }

    /// Switches from legacy input only between gestures and key presses, so every
    /// touch, scroll drag, and key that started on legacy input also ends there.
    /// Called when the services open, and again before any new touch, Home swipe, scroll drag, or key.
    private func adoptPendingCoreDeviceHID() {
        guard coreDeviceHandoff.hasPending,
              let services = coreDeviceHandoff.take(
                  touchActive: touchTarget.isGestureActive || legacyTouchDown,
                  multiTouchActive: multiTouchTarget.isGestureActive || legacyMultiTouchDown,
                  scrollActive: scrollDrag != nil,
                  heldLegacyKeys: heldLegacyKeys.count)
        else { return }
        useCoreDeviceHID(services)
        setScreen(screenID: selectedScreenID)
        fputs("[hid] Using CoreDevice touch transport\n", stderr)
    }

    /// Stops looking for CoreDevice HID when the session replaces or closes this injector.
    func stopCoreDeviceRetry() {
        disposed = true
        coreDeviceRetry?.cancel()
        coreDeviceRetry = nil
        coreDeviceHandoff.cancel()
    }

    // Touch and key sends report keyboard availability in the same actor turn,
    // so a background transport move cannot fall between the send and the read.
    func sendTouchReportingKeyboard(type: String, x: Double, y: Double,
                                    screenWidth: Int, screenHeight: Int, edge: UInt32) -> Bool {
        sendTouch(type: type, x: x, y: y, screenWidth: screenWidth, screenHeight: screenHeight, edge: edge)
        return supportsKeyboard()
    }

    func sendMultiTouchReportingKeyboard(type: String, x1: Double, y1: Double, x2: Double, y2: Double,
                                         screenWidth: Int, screenHeight: Int) -> Bool {
        sendMultiTouch(type: type, x1: x1, y1: y1, x2: x2, y2: y2,
                       screenWidth: screenWidth, screenHeight: screenHeight)
        return supportsKeyboard()
    }

    func sendKeyReportingKeyboard(type: String, usage: UInt32) -> Bool {
        sendKey(type: type, usage: usage)
        return supportsKeyboard()
    }

    /// Keep panel metadata aligned with capture and select the transport’s service.
    /// Existing gestures retain their target until their corresponding touch-up.
    func setScreen(screenID: UInt32?) {
        let screenID = screenID ?? singleIntegratedScreenID
        if scrollIdle.selectScreen(screenID) { finishInterruptedScroll(wasActive: true) }
        selectedScreenID = screenID
        touchTarget.setScreen(screenID, universalHID: usesUniversalHID)
        multiTouchTarget.setScreen(screenID, universalHID: usesUniversalHID)
    }

    // IndigoHIDEdge values (x4 param to IndigoHIDMessageForMouseNSEvent).
    // These control system edge gesture recognition in the simulated iOS device.
    // Determined by disassembling IndigoHIDMessageForMouseNSEvent and testing
    // each value against a booted Face ID simulator.
    static let edgeNone: UInt32   = 0  // No edge — regular touch
    static let edgeBottom: UInt32 = 3  // Bottom edge — swipe-to-home on Face ID devices
    static let edgeTop: UInt32    = 2  // Top edge (notification center)
    static let edgeLeft: UInt32   = 1  // Left edge
    static let edgeRight: UInt32  = 4  // Right edge

    // Preserve the original Down encoding for begin and move for compatibility
    // with older runtimes. CoreDevice-capable iOS devices use Universal HID instead.
    private static let touchDownEvent: Int32 = 1
    private static let touchUpEvent: Int32 = 2

    /// Synchronously hand an already-built Indigo message to the guest, freeing it.
    /// Must run on `inputQueue`.
    private func rawSend(_ msg: UnsafeMutableRawPointer) {
        guard let client = hidClient, let sendSel = sendSel else { free(msg); return }
        typealias SendFunc = @convention(c) (AnyObject, Selector, UnsafeMutableRawPointer, ObjCBool, AnyObject?, AnyObject?) -> Void
        guard let sendIMP = class_getMethodImplementation(object_getClass(client)!, sendSel) else {
            free(msg)
            return
        }
        unsafeBitCast(sendIMP, to: SendFunc.self)(client, sendSel, msg, ObjCBool(true), nil, nil)
    }

    private func sendUniversalTouches(target: UInt32, type: String, contacts: [SSCoreDeviceTouch], edge: UInt32 = 0) {
        guard let digitizerCapability else { return }
        let sent = contacts.withUnsafeBufferPointer {
            SSCoreDeviceSendTouches(digitizerCapability.storage, target, $0.baseAddress,
                                    UInt8($0.count), type != "end", edge)
        }
        if !sent { fputs("[hid] Universal HID touch delivery failed for service \(target)\n", stderr) }
    }

    /// All single-finger sources use this path: taps, gestures, wheel drags,
    /// idle touch-up, and swipe-home. Routing is pinned until touch-up.
    private func rawSendTouch(type: String, x: Double, y: Double, edge: UInt32 = 0) {
        guard let target = touchTarget.target(for: type) else { return }
        if usesUniversalHID {
            sendUniversalTouches(target: target, type: type, contacts: [.init(x: x, y: y)], edge: edge)
            return
        }
        guard let mouseFunc else { return }
        let eventType: Int32
        switch type {
        case "begin", "move": eventType = Self.touchDownEvent
        case "end":   eventType = Self.touchUpEvent
        default: return
        }
        legacyTouchDown = eventType == Self.touchDownEvent
        var point = CGPoint(x: x, y: y)
        if let message = mouseFunc(&point, nil, target, eventType, 1.0, 1.0, edge) {
            rawSend(message)
        }
    }

    func sendTouch(type: String, x: Double, y: Double, screenWidth: Int, screenHeight: Int, edge: UInt32 = 0) {
        if type == "begin" {
            interruptScroll()
            adoptPendingCoreDeviceHID()
        }
        hidLog("[hid] Sending \(type) at (\(String(format:"%.3f",x)),\(String(format:"%.3f",y)))\(edge > 0 ? " edge=\(edge)" : "")")
        rawSendTouch(type: type, x: x, y: y, edge: edge)
    }

    func sendMultiTouch(type: String, x1: Double, y1: Double, x2: Double, y2: Double, screenWidth: Int, screenHeight: Int) {
        if type == "begin" {
            interruptScroll()
            adoptPendingCoreDeviceHID()
        }
        guard let target = multiTouchTarget.target(for: type) else { return }
        if usesUniversalHID {
            sendUniversalTouches(target: target, type: type,
                                 contacts: [.init(x: x1, y: y1), .init(x: x2, y: y2)])
            return
        }
        guard let mouseFunc else { return }

        let eventType: Int32
        switch type {
        case "begin", "move": eventType = Self.touchDownEvent
        case "end":   eventType = Self.touchUpEvent
        default: return
        }
        legacyMultiTouchDown = eventType == Self.touchDownEvent

        // Pass both CGPoints to create a 3-block multi-touch message.
        var point1 = CGPoint(x: x1, y: y1)
        var point2 = CGPoint(x: x2, y: y2)
        guard let rawMsg = mouseFunc(&point1, &point2, target, eventType, 1.0, 1.0, 0) else {
            print("[hid] IndigoHIDMessageForMouseNSEvent returned nil for multi-touch \(type)")
            return
        }

        hidLog("[hid] Multi-touch \(type) f1=(\(String(format:"%.3f",x1)),\(String(format:"%.3f",y1))) f2=(\(String(format:"%.3f",x2)),\(String(format:"%.3f",y2)))")
        rawSend(rawMsg)
    }

    // MARK: - Button events

    // idb eventSource constants (first arg to IndigoHIDMessageForButton)
    private static let buttonSourceHome: Int32 = 0x0
    private static let buttonSourceLock: Int32 = 0x1
    private static let buttonSourceSideButton: Int32 = 0xbb8
    private static let buttonSourceSiri: Int32 = 0x400002
    // Software-keyboard toggle — the event source Simulator.app's ⌘K sends.
    private static let buttonSourceSoftwareKeyboard: Int32 = 0x3f0

    // idb direction constants (second arg)
    private static let buttonDown: Int32 = 1
    private static let buttonUp: Int32 = 2

    // idb target constant (third arg)
    private static let buttonTargetHardware: Int32 = 0x33

    // Target for arbitrary (page, usage) HID — the digitizer, matching the touch
    // path that's honored on Xcode 26 (0x32).
    private static let buttonHIDTarget: UInt32 = 0x32

    /// Synchronously build + send a hardware-button message. Call only inside an
    /// `inputQueue` block (button sequences below run there).
    private func sendHIDButton(eventSource: Int32, direction: Int32) {
        guard let buttonFunc = buttonFunc else { return }
        guard let msg = buttonFunc(eventSource, direction, Self.buttonTargetHardware) else {
            print("[hid] IndigoHIDMessageForButton returned nil")
            return
        }
        rawSend(msg)
    }

    // MARK: - Keyboard events

    /// Inject a USB HID keyboard key event (Usage Page 0x07).
    /// - Parameters:
    ///   - type: "down" or "up"
    ///   - usage: HID usage code (e.g. 0x04 = 'A', 0x28 = Enter, 0xE1 = LeftShift)
    func sendKey(type: String, usage: UInt32) {
        let direction: UInt32
        switch type {
        case "down": direction = 1
        case "up":   direction = 2
        default: return
        }
        if direction == 1 { adoptPendingCoreDeviceHID() }

        // Legacy keys also disappear while CoreDevice owns guest input.
        // Report unavailable key encoding separately without disabling touch.
        if usesUniversalHID {
            guard let keyboardCapability,
                  SSCoreDeviceSendKey(keyboardCapability.storage, usage, direction == 1) else {
                fputs("[hid] CoreDevice keyboard injection failed (usage=0x\(String(usage, radix: 16)))\n", stderr)
                return
            }
            hidLog("[hid] Key \(type) usage=0x\(String(usage, radix: 16))")
            return
        }

        // A failed key-up must not block adoption for the rest of the boot.
        if direction == 2 { heldLegacyKeys.remove(usage) }
        guard let keyboardFunc = keyboardFunc else {
            print("[hid] Keyboard injection unavailable")
            return
        }
        guard let msg = keyboardFunc(usage, direction) else {
            print("[hid] IndigoHIDMessageForKeyboardArbitrary returned nil (usage=0x\(String(usage, radix: 16)))")
            return
        }

        hidLog("[hid] Key \(type) usage=0x\(String(usage, radix: 16))")
        rawSend(msg)
        if direction == 1 { heldLegacyKeys.insert(usage) }
    }

    func supportsKeyboard() -> Bool {
        usesUniversalHID
            ? keyboardCapability != nil && SSCoreDeviceKeyboardAvailable()
            : keyboardFunc != nil
    }

    // MARK: - Digital Crown events

    /// Inject a Digital Crown rotation event.
    /// - Parameter delta: Raw scroll delta, matching SimulatorKit's wheel-to-crown path.
    func sendDigitalCrown(delta: Double) {
        guard delta.isFinite, delta != 0 else { return }
        guard let digitalCrownFunc else {
            print("[hid] Digital Crown injection unavailable")
            return
        }

        guard let msg = digitalCrownFunc(delta) else {
            print("[hid] IndigoHIDMessageForDigitalCrownEvent returned nil (delta=\(delta))")
            return
        }

        hidLog("[hid] Digital Crown delta=\(String(format:"%.4f", delta))")
        rawSend(msg)
    }

    // MARK: - Scroll events
    //
    // iOS treats the simulator display as a touchscreen — there is no hardware
    // scroll wheel. Device Hub scrolls by capturing a real Mac trackpad and
    // forwarding genuine HID scroll events through a privileged pointer service
    // (`com.apple.private.hid.client.event-filter`); an unprivileged helper can't
    // capture host HID or synthesize events iOS accepts (synthetic scroll to the
    // pointer service 0x35 is silently dropped).
    // @ref LLP 0006#resolution-touch-drag-scroll-shipped — why scroll is a touch drag, not pointer events
    //
    // So we scroll the way a finger does: translate the wheel delta into a touch
    // drag on the selected screen's digitizer — the same path taps/swipes use, which
    // is verified to scroll on iOS 27. A wheel burst becomes one continuous drag
    // (begin → moves → end on idle), re-anchoring to center when it nears an edge
    // so long scrolls aren't capped by the screen bounds.

    // Fraction of the display a finger travels per pixel of wheel delta. Wheel
    // deltas are large (~120/notch); 1.0 maps a notch to a full-screen drag, which
    // matches the feel of a wheel "page". Tunable.
    private static let scrollDragGain: Double = 1.0
    private static let scrollEdgeMargin: Double = 0.08   // re-anchor inside this margin
    private static let scrollGestureIdle: TimeInterval = 0.1
    private static let scrollMoveInterval: Duration = .milliseconds(20)

    private var scrollIdle = ScrollGestureIdle()
    private var scrollDrag: ScrollDragBuffer?
    private var scrollLastMove: ContinuousClock.Instant?
    private var scrollMoveTask: Task<Void, Never>?
    private var scrollEndTask: Task<Void, Never>?

    func cancelScroll() {
        interruptScroll()
    }

    private func interruptScroll() {
        finishInterruptedScroll(wasActive: scrollIdle.interrupt())
    }

    private func finishInterruptedScroll(wasActive: Bool) {
        scrollEndTask?.cancel()
        scrollEndTask = nil
        scrollMoveTask?.cancel()
        scrollMoveTask = nil
        if wasActive, let drag = scrollDrag {
            // Keep the final movement alive for one pacing interval so UIKit
            // can commit the pan before a new touch releases this contact.
            if let lastMove = scrollLastMove {
                let remaining = Self.scrollMoveInterval - lastMove.duration(to: .now)
                if remaining > .zero {
                    usleep(UInt32(remaining.components.attoseconds / 1_000_000_000_000))
                }
            }
            rawSendTouch(type: "end", x: drag.x, y: drag.y)
        }
        scrollDrag = nil
        scrollLastMove = nil
    }

    private func endScrollIfIdle(_ generation: UInt64) {
        guard scrollIdle.isCurrent(generation) else { return }
        guard scrollDrag?.hasPendingMovement != true else {
            scheduleScrollEnd()
            return
        }
        _ = scrollIdle.expire(generation)
        scrollEndTask = nil
        scrollMoveTask?.cancel()
        scrollMoveTask = nil
        if let drag = scrollDrag { rawSendTouch(type: "end", x: drag.x, y: drag.y) }
        scrollDrag = nil
        scrollLastMove = nil
    }

    private func scheduleScrollEnd() {
        scrollEndTask?.cancel()
        let generation = scrollIdle.extend()
        scrollEndTask = Task {
            do {
                try await Task.sleep(for: .seconds(Self.scrollGestureIdle))
            } catch {
                return
            }
            endScrollIfIdle(generation)
        }
    }

    private func scheduleScrollMoves() {
        guard scrollMoveTask == nil, scrollDrag?.hasPendingMovement == true else { return }
        let gesture = scrollIdle.gestureGeneration
        scrollMoveTask = Task {
            let elapsed = scrollLastMove?.duration(to: .now) ?? Self.scrollMoveInterval
            do {
                try await Task.sleep(for: max(.zero, Self.scrollMoveInterval - elapsed))
            } catch {
                return
            }
            while scrollIdle.isCurrentGesture(gesture) {
                guard let previous = scrollDrag else { return }
                var drag = previous
                guard let step = drag.nextMove() else {
                    scrollDrag = drag
                    scrollMoveTask = nil
                    return
                }
                if step.shouldReanchor {
                    rawSendTouch(type: "end", x: previous.x, y: previous.y)
                    beginDrag(x: drag.anchorX, y: drag.anchorY)
                }
                scrollDrag = drag
                rawSendTouch(type: "move", x: step.x, y: step.y)
                scrollLastMove = .now
                scheduleScrollEnd()
                guard drag.hasPendingMovement else {
                    scrollMoveTask = nil
                    return
                }
                do {
                    try await Task.sleep(for: Self.scrollMoveInterval)
                } catch {
                    return
                }
            }
        }
    }

    private func clampFinger(_ v: Double) -> Double {
        min(max(v, HIDInjector.scrollEdgeMargin), 1 - HIDInjector.scrollEdgeMargin)
    }

    /// Touch down to (re)start the scroll drag, then let iOS register the
    /// touch-down before the finger moves. Runs on `inputQueue`.
    private func beginDrag(x: Double, y: Double) {
        rawSendTouch(type: "begin", x: x, y: y)
        // Indigo throttles dragged events within 16 ms of the previous event.
        // Let even a single wheel event send its initial movement before lift.
        usleep(20_000)
    }

    /// Inject a scroll-wheel / trackpad pan as a touch drag on the digitizer.
    /// - Parameters:
    ///   - dx: Horizontal scroll delta in device pixels (positive = content right).
    ///   - dy: Vertical scroll delta in device pixels (positive = content down).
    ///   - anchorX/anchorY: Normalized (0–1) cursor position to begin the drag
    ///     under, so iOS pans the view beneath the pointer. Nil = screen center.
    func sendScroll(dx: Double, dy: Double, anchorX: Double?, anchorY: Double?, screenWidth: Int, screenHeight: Int) {
        guard dx.isFinite, dy.isFinite, (dx != 0 || dy != 0), screenWidth > 0, screenHeight > 0 else { return }

        // Finger moves opposite to content: scrolling content down = swipe up.
        let stepX = -(dx / Double(screenWidth)) * HIDInjector.scrollDragGain
        let stepY = -(dy / Double(screenHeight)) * HIDInjector.scrollDragGain
        let aX = clampFinger(anchorX.flatMap { $0.isFinite ? $0 : nil } ?? 0.5)
        let aY = clampFinger(anchorY.flatMap { $0.isFinite ? $0 : nil } ?? 0.5)
        if var drag = scrollDrag {
            drag.add(dx: stepX, dy: stepY)
            scrollDrag = drag
        } else {
            var drag = ScrollDragBuffer(anchorX: aX, anchorY: aY, margin: Self.scrollEdgeMargin,
                                        minimumTravelX: 1 / Double(screenWidth),
                                        minimumTravelY: 1 / Double(screenHeight))
            drag.add(dx: stepX, dy: stepY)
            guard let step = drag.nextMove() else { return }
            adoptPendingCoreDeviceHID()
            beginDrag(x: aX, y: aY)
            scrollDrag = drag
            rawSendTouch(type: "move", x: step.x, y: step.y)
            scrollLastMove = .now
        }

        // UIKit can consume a burst as one batch even when every HID report
        // arrives. Pace emitted movement while accumulating deltas, including
        // the remainder beyond an edge. Neither timer holds the JS input queue.
        scheduleScrollEnd()
        scheduleScrollMoves()
    }

    /// Press an arbitrary hardware button identified by its HID (page, usage),
    /// as shipped in DeviceKit chrome.json (`usagePage`/`usage`). Covers power,
    /// volume up/down, the action button, and the watch side button.
    /// - phase: "down" / "up" hold the button for natural long-presses (power
    ///   off slider, side-button menus); "press" sends a momentary down+up.
    func sendButtonHID(page: UInt32, usage: UInt32, phase: String) async {
        guard let arb = hidArbitraryFunc else {
            print("[hid] Arbitrary HID injection unavailable (page=\(page) usage=\(usage))")
            return
        }
        let target = Self.buttonHIDTarget
        func emit(_ direction: UInt32) {
            guard let msg = arb(target, page, usage, direction) else {
                print("[hid] IndigoHIDMessageForHIDArbitrary returned nil (page=\(page) usage=\(usage) dir=\(direction))")
                return
            }
            rawSend(msg)
        }
        hidLog("[hid] HID button page=\(page) usage=\(usage) phase=\(phase)")
        switch phase {
        case "down": emit(1)
        case "up":   emit(2)
        default:
            emit(1)
            try? await Task.sleep(for: .seconds(0.05))
            emit(2)
        }
    }

    func sendButton(button: String, deviceUDID: String) async {
        hidLog("[hid] Sending button: \(button)")

        switch button {
        case "home":
            interruptScroll()
            // Xcode 26+ silently drops the Indigo HID home-button press, so the
            // press is delivered but never reaches SpringBoard. Relaunching
            // SpringBoard foregrounds the home screen reliably on every Xcode
            // version (it's what the buttonFunc-missing fallback always used),
            // and is functionally identical to a single home press, so use it
            // unconditionally rather than depending on whether the HID symbol
            // resolved.
            launchSpringBoard(deviceUDID: deviceUDID)

        case "swipe_home":
            sendSwipeHome()

        case "app_switcher":
            interruptScroll()
            if buttonFunc != nil {
                // Double home press with delay for app switcher
                sendHIDButton(eventSource: Self.buttonSourceHome, direction: Self.buttonDown)
                sendHIDButton(eventSource: Self.buttonSourceHome, direction: Self.buttonUp)
                try? await Task.sleep(for: .seconds(0.15))
                sendHIDButton(eventSource: Self.buttonSourceHome, direction: Self.buttonDown)
                sendHIDButton(eventSource: Self.buttonSourceHome, direction: Self.buttonUp)
            } else {
                print("[hid] App switcher not available (IndigoHIDMessageForButton not loaded)")
            }

        case "lock":
            sendHIDButton(eventSource: Self.buttonSourceLock, direction: Self.buttonDown)
            sendHIDButton(eventSource: Self.buttonSourceLock, direction: Self.buttonUp)

        case "siri":
            // Holding Siri for ~300ms matches Simulator.app's "hold side button
            // to invoke Siri" gesture; a tap is ignored.
            sendHIDButton(eventSource: Self.buttonSourceSiri, direction: Self.buttonDown)
            try? await Task.sleep(for: .seconds(0.3))
            sendHIDButton(eventSource: Self.buttonSourceSiri, direction: Self.buttonUp)

        case "side_button":
            sendHIDButton(eventSource: Self.buttonSourceSideButton, direction: Self.buttonDown)
            sendHIDButton(eventSource: Self.buttonSourceSideButton, direction: Self.buttonUp)

        default:
            print("[hid] Unknown button: \(button)")
        }
    }

    // MARK: - SimDevice private control

    func setHingeAngle(_ angle: Double) async -> Bool {
        guard isFoldable, let deviceUDID, angle.isFinite, (0...180).contains(angle) else { return false }
        // Device Hub releases the table sensor when a manual slider edit
        // begins, including edits that remain within a tabletop-capable pose.
        guard await CoreDeviceBridge.shared.setTableMode(udid: deviceUDID, enabled: false) else { return false }
        return await CoreDeviceBridge.shared.setHingeAngle(udid: deviceUDID, angle: angle)
    }

    func supportsHingeAngle() async -> Bool {
        isFoldable
    }

    func supportsPhysicalOrientation() async -> Bool {
        guard isFoldable, let deviceUDID else { return false }
        return await CoreDeviceBridge.shared.tableModeAvailable(udid: deviceUDID)
    }

    func setPhysicalOrientation(_ value: String) async -> Bool {
        guard isFoldable, let deviceUDID else { return false }
        guard await CoreDeviceBridge.shared.tableModeAvailable(udid: deviceUDID) else { return false }
        guard await CoreDeviceBridge.shared.setTableMode(udid: deviceUDID, enabled: false) else { return false }
        guard await CoreDeviceBridge.shared.setPhysicalOrientation(udid: deviceUDID, value: value) else { return false }
        // A half-open Duo elects its outer surface through the same table state
        // used by the native Tent pose. Orientation alone does not switch it.
        if value == "facedown" {
            return await CoreDeviceBridge.shared.setTableMode(udid: deviceUDID, enabled: true)
        }
        return true
    }

    func setHingePose(_ pose: String) async -> Bool {
        guard isFoldable, let deviceUDID else { return false }
        return await CoreDeviceBridge.shared.setHingePose(udid: deviceUDID, pose: pose)
    }

    func setTableMode(_ enabled: Bool) async -> Bool {
        guard isFoldable, let deviceUDID else { return false }
        return await CoreDeviceBridge.shared.setTableMode(udid: deviceUDID, enabled: enabled)
    }

    /// Toggle a CoreAnimation render debug flag on the simulator. Names are the
    /// strings Simulator.app's Debug menu passes to `-[SimDevice
    /// setCADebugOption:enabled:]` (CoreSimulator private category):
    ///   debug_color_blended / debug_color_copies / debug_color_misaligned
    ///   debug_color_offscreen / debug_slow_animations
    func setCADebugOption(name: String, enabled: Bool) -> Bool {
        guard let device = simDevice else {
            fputs("[sim] setCADebugOption: no SimDevice\n", stderr)
            return false
        }
        let sel = NSSelectorFromString("setCADebugOption:enabled:")
        guard device.responds(to: sel) else {
            fputs("[sim] setCADebugOption: selector not available on SimDevice\n", stderr)
            return false
        }
        typealias Fn = @convention(c) (AnyObject, Selector, NSString, ObjCBool) -> ObjCBool
        let imp = device.method(for: sel)
        let fn = unsafeBitCast(imp, to: Fn.self)
        let result = fn(device, sel, name as NSString, ObjCBool(enabled))
        hidLog("[sim] setCADebugOption(\(name), \(enabled)) → \(result.boolValue)")
        return result.boolValue
    }

    /// Toggle the on-screen software keyboard, exactly like Simulator.app's
    /// I/O → Keyboard → Toggle Software Keyboard (⌘K): a momentary Indigo HID
    /// button press (event source 0x3f0) sent through the legacy HID client.
    /// Instant, and leaves the hardware-keyboard state untouched.
    func toggleSoftwareKeyboard() {
        guard buttonFunc != nil else {
            print("[hid] Software keyboard toggle unavailable (IndigoHIDMessageForButton not loaded)")
            return
        }
        sendHIDButton(eventSource: Self.buttonSourceSoftwareKeyboard, direction: Self.buttonDown)
        sendHIDButton(eventSource: Self.buttonSourceSoftwareKeyboard, direction: Self.buttonUp)
    }

    /// Ask CoreSimulator to broadcast a memory warning to the simulated OS.
    /// Equivalent to Debug → Simulate Memory Warning and idb's
    /// FBSimulatorMemoryCommands.simulateMemoryWarning.
    func simulateMemoryWarning() {
        guard let device = simDevice else {
            fputs("[sim] simulateMemoryWarning: no SimDevice\n", stderr)
            return
        }
        let sel = NSSelectorFromString("simulateMemoryWarning")
        guard device.responds(to: sel) else {
            fputs("[sim] simulateMemoryWarning: selector not available on SimDevice\n", stderr)
            return
        }
        _ = device.perform(sel)
        hidLog("[sim] simulateMemoryWarning dispatched")
    }

    /// Synthesize a swipe-up-from-bottom gesture (Face ID "go home" gesture).
    /// Uses IndigoHIDEdge.bottom to flag touches as system edge gestures,
    /// which iOS interprets as the home indicator swipe.
    private func sendSwipeHome() {
        interruptScroll()
        // The whole swipe runs in this actor turn, so it stays on one transport.
        adoptPendingCoreDeviceHID()
        let xPos = 0.5
        let yStart = 0.95
        let yEnd = 0.35
        let steps = 10
        let stepDelay: TimeInterval = 0.016  // ~16ms per step
        let edge = Self.edgeBottom

        // Touch down at bottom edge
        rawSendTouch(type: "begin", x: xPos, y: yStart, edge: edge)
        Thread.sleep(forTimeInterval: stepDelay)

        // Interpolated moves upward
        for i in 1...steps {
            let t = Double(i) / Double(steps)
            let y = yStart + (yEnd - yStart) * t
            rawSendTouch(type: "move", x: xPos, y: y, edge: edge)
            Thread.sleep(forTimeInterval: stepDelay)
        }

        // Touch up
        rawSendTouch(type: "end", x: xPos, y: yEnd, edge: edge)
    }

    private func launchSpringBoard(deviceUDID: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        process.arguments = ["simctl", "launch", deviceUDID, "com.apple.springboard"]
        try? process.run()
    }

    // MARK: - Orientation (GSEvent via PurpleWorkspacePort)

    // UIDeviceOrientation values accepted by the guest's GraphicsServices.
    static let orientationPortrait: UInt32 = 1
    static let orientationPortraitUpsideDown: UInt32 = 2
    static let orientationLandscapeRight: UInt32 = 3
    static let orientationLandscapeLeft: UInt32 = 4

    // GSEvent wire-format constants. Reverse-engineered by idb from
    // Simulator.app's ARM64 disassembly; see idb's SimulatorApp/GSEvent.h.
    private static let gsEventTypeDeviceOrientationChanged: UInt32 = 50
    private static let gsEventHostFlag: UInt32 = 0x20000
    private static let gsEventMachMessageID: mach_msg_id_t = 0x7B

    /// Send a device-orientation command to the simulator.
    ///
    /// GSEvent messages travel a different path from Indigo HID: they go
    /// through `mach_msg_send` → `PurpleWorkspacePort` →
    /// `GraphicsServices._PurpleEventCallback` → backboardd. This is how
    /// Simulator.app itself rotates the device, and how idb's
    /// `FBSimulatorPurpleHID.orientationEvent:` is delivered.
    func sendOrientation(orientation: UInt32) async -> Bool {
        if isFoldable, let deviceUDID {
            // Modern foldable simulators acknowledge legacy GSEvent delivery
            // without changing orientation. Use the same vendor channel as
            // Device Hub and report its failure without a legacy fallback.
            let nativeRotation = selectedScreenID.flatMap { nativeScreenRotations[$0] } ?? 0
            guard await CoreDeviceBridge.shared.setOrientation(
                udid: deviceUDID, deviceOrientation: orientation, nativeRotation: nativeRotation
            ) else { return false }
            // A user rotation exits Table Mode, matching Device Hub's rotate
            // control. Preset physical rotations bypass this screen API.
            return await CoreDeviceBridge.shared.setTableMode(udid: deviceUDID, enabled: false)
        }
        guard let device = simDevice else {
            fputs("[hid] sendOrientation: no SimDevice (setup not called?)\n", stderr)
            return false
        }

        let lookupSel = NSSelectorFromString("lookup:error:")
        typealias LookupFunc = @convention(c) (
            AnyObject, Selector, NSString, AutoreleasingUnsafeMutablePointer<NSError?>
        ) -> mach_port_t
        guard let lookupIMP = class_getMethodImplementation(object_getClass(device)!, lookupSel) else {
            fputs("[hid] sendOrientation: -[SimDevice lookup:error:] not found\n", stderr)
            return false
        }
        let lookup = unsafeBitCast(lookupIMP, to: LookupFunc.self)

        var lookupError: NSError?
        let purplePort = lookup(device, lookupSel, "PurpleWorkspacePort" as NSString, &lookupError)
        if purplePort == 0 {
            fputs("[hid] sendOrientation: PurpleWorkspacePort not found (\(lookupError?.localizedDescription ?? "no error")). Simulator.app must be running.\n", stderr)
            return false
        }

        // 112-byte aligned buffer (>= 108 = align4(4 + 0x6B), the msgh_size
        // for a GSEvent with a 4-byte orientation payload).
        var buf = [UInt8](repeating: 0, count: 112)
        return buf.withUnsafeMutableBufferPointer { ptr in
            let base = UnsafeMutableRawPointer(ptr.baseAddress!)
            let header = base.assumingMemoryBound(to: mach_msg_header_t.self)
            header.pointee.msgh_bits = mach_msg_bits_t(MACH_MSG_TYPE_COPY_SEND)
            header.pointee.msgh_size = 108
            header.pointee.msgh_remote_port = purplePort
            header.pointee.msgh_local_port = mach_port_t(MACH_PORT_NULL)
            header.pointee.msgh_voucher_port = mach_port_t(MACH_PORT_NULL)
            header.pointee.msgh_id = Self.gsEventMachMessageID

            // GSEvent type at offset 0x18 — record_info_size at 0x48 — payload at 0x4C.
            base.storeBytes(
                of: Self.gsEventTypeDeviceOrientationChanged | Self.gsEventHostFlag,
                toByteOffset: 0x18, as: UInt32.self)
            base.storeBytes(of: UInt32(4), toByteOffset: 0x48, as: UInt32.self)
            base.storeBytes(of: orientation, toByteOffset: 0x4C, as: UInt32.self)

            let kr = mach_msg_send(header)
            if kr != KERN_SUCCESS {
                fputs("[hid] sendOrientation: mach_msg_send failed (\(kr))\n", stderr)
                return false
            } else {
                hidLog("[hid] Orientation set to \(orientation)")
                return true
            }
        }
    }
}
