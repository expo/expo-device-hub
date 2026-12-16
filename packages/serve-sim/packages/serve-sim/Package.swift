// swift-tools-version:6.0
//
// Builds serve-sim-native — the in-process N-API addon that replaces the
// spawned serve-sim-bin helper. The JS bindings are written directly in Swift
// with node-swift (NodeAPI): SimHID /
// SimCapture are NodeClasses and the accessibility dumps are async NodeFunctions
// (see Sources/SimNative/sim-module.swift). The reverse-engineered streaming
// logic originates in SimStreamHelper and is adapted for the in-process API.
// CoreDeviceShim isolates the private Swift calling convention used for
// foldable-device controls and active display metadata.
//
// The actual .node is produced by Sources/SimNative/build.sh, which drives
// `swift build --arch arm64` and links
// napi_* with `-undefined dynamic_lookup` (resolved against the host Node/Bun
// at dlopen). `node-swift rebuild` is intentionally not used: it builds a single
// arch only, and cross-compiling per-arch with `--triple` breaks the
// `#NodeModule` macro.

import PackageDescription

let package = Package(
    name: "serve-sim-native",
    platforms: [.macOS(.v14)],
    products: [
        .library(
            name: "serve-sim-native",
            type: .dynamic,
            targets: ["SimNative"]
        ),
    ],
    dependencies: [
        .package(path: "node_modules/node-swift"),
        .package(url: "https://github.com/livekit/webrtc-xcframework.git", exact: "144.7559.10"),
    ],
    targets: [
        .target(
            name: "StreamingPolicy"
        ),
        .target(
            name: "CoreDeviceShim",
            linkerSettings: [.linkedFramework("Foundation"), .linkedFramework("IOKit")]
        ),
        // Declares libwebrtc's RTCAudioDevice protocol, which LiveKitWebRTC compiles but
        // does not ship a header for, and the push-only audio device that implements it.
        .target(
            name: "WebRTCAudioShim",
            dependencies: [
                .product(name: "LiveKitWebRTC", package: "webrtc-xcframework"),
            ]
        ),
        .target(
            name: "SimNative",
            dependencies: [
                "StreamingPolicy",
                "CoreDeviceShim",
                "WebRTCAudioShim",
                .product(name: "NodeAPI", package: "node-swift"),
                .product(name: "NodeModuleSupport", package: "node-swift"),
                .product(name: "LiveKitWebRTC", package: "webrtc-xcframework"),
            ],
            exclude: [
                "build.sh",
            ],
            linkerSettings: [
                .unsafeFlags([
                    "-Xlinker", "-undefined",
                    "-Xlinker", "dynamic_lookup",
                ]),
                .linkedFramework("CoreVideo"),
                .linkedFramework("CoreMedia"),
                .linkedFramework("IOSurface"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("VideoToolbox"),
                .linkedFramework("ImageIO"),
                .linkedFramework("AppKit"),
                .linkedFramework("Accelerate"),
            ]
        ),
        .testTarget(
            name: "StreamingPolicyTests",
            dependencies: ["StreamingPolicy"]
        ),
        .testTarget(
            name: "SimNativeTests",
            dependencies: [
                "SimNative",
                "WebRTCAudioShim",
                .product(name: "LiveKitWebRTC", package: "webrtc-xcframework"),
            ]
        ),
    ],
    // The reused SimStreamHelper logic was written against the standalone helper
    // (plain swiftc, which defaults to Swift 5 mode). Build in Swift 5 mode so its
    // benign cross-queue captures stay warnings rather than Swift 6 errors;
    // node-swift's API works in v5. Declared at package level so the target's
    // language mode is valid under stricter toolchains — CI rejects a target
    // language mode that isn't among the package's declared modes.
    swiftLanguageModes: [.v5]
)
