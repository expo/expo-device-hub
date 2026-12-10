# Capture tests

Run `bun run test` from this package. It needs a C++ compiler and Bun; macOS checks also use Apple's SDK frameworks. No Android SDK, emulator, or nested virtualization is needed. Linux runs portable protocol/safety tests; the EAS macOS capture workflow also builds the dylib and exercises the real agent queues and sockets with simulated frames, the real frame source with injected failures, and VideoToolbox.

On a physical Apple-silicon Mac, build the package and start a dedicated test emulator with this agent preloaded (README launch example). Install Android tooling and FFmpeg, then run:

```sh
EXPO_EMULATOR_CAPTURE_TEST_SOCKET=/absolute/path/to/test.sock bun run test:emulator:local
```

The local check owns only its capture connections. It decodes native, 1280 and rotated output, reconnects, and verifies that a second connection is rejected while the first stays alive. It does not start, stop, tap or change Android settings. Use the Device panel to check guest rotation, folding, and browser input in the dedicated emulator; record both screens with the independent recorder from #624 for the fixed-canvas recording check.

Keep the native/JS CI results separate from emulator results. Apple virtualized EAS machines cannot boot this Android emulator; synthetic VideoToolbox throughput is not emulator-stream evidence.
