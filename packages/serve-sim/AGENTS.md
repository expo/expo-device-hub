- Test-driven development where possible.
- Avoid low-opacity for icons.
- Only support maintained Node.js LTS releases (currently Node 20+). Don't add
  workarounds for end-of-life Node versions.

## Native build notes

- Build native changes with `bun run packages/serve-sim/build.ts`. This rebuilds
  the bundled JS, compiled CLI, camera dylib/helper, AX settings helper, and the
  N-API addon at `packages/serve-sim/dist/native/serve-sim-native.node`.
- After changing Swift/ObjC++ native code, restart any running `serve-sim`
  process. The `.node` addon is loaded once per process, so rebuilding alone
  does not update an already-running server.
- When validating local native changes, run the rebuilt local CLI
  (`node packages/serve-sim/dist/serve-sim.js ...` or the compiled binary in
  `packages/serve-sim/dist/`) rather than `npx serve-sim` or a globally
  installed binary.

## Commands

Run these from the repo root. CI runs the same underlying steps: `bun run
lint` and `bun run typecheck` in `.eas/workflows/checks.yml`, and in
`.eas/workflows/sim-test.yml` `bun run test` in two parallel shards that
ignore `*.e2e.test.*` files, plus separate Simulator jobs with
`SERVE_SIM_E2E_REQUIRED=1`. The package and fixtures are built once with pinned
Xcode 26; the Xcode 26 and 27 Simulator jobs use that archive without rebuilding.
Each runtime splits the e2e files over two Simulator jobs: one runs `*.slow.e2e.test.ts`,
the other runs the rest. `.eas/functions/test-sim-runtime` selects each group. The
serve-sim workflow runs on a PR that is ready for review; a draft runs it only with
the `ci-ready` label. `.eas/workflows/sim-test-xcode27.yml` builds with Xcode 27 and
runs the same split on the Xcode 27 image every night, and on a PR with the
`xcode-27` label. [LLP 0014](../../llp/0014-serve-sim-xcode-support-and-ci.decision.md)
states which Xcode versions serve-sim supports and what each CI run tests. Fixture
apps must adopt the scene lifecycle: UIKit stops an app linked with the iOS 27 SDK
at launch if it does not. Test jobs pass `--retry=1`, so a failed test runs once
more; a failed `beforeAll` and a file that fails to load stay red. Local checks do
not replace the CI run.

- `bun run check` — lint, typecheck, and knip. Run before every commit.
- `bun run build` — full build: bundled JS, compiled CLI, native helpers, and
  the N-API addon. Run once before the test commands; several tests drive the
  built artifacts under `packages/serve-sim/dist/`.
- `bun run test` — the isolated run. It uses a private state directory and
  puts an `xcrun` shim first on `PATH` that refuses `simctl`, so no test can
  find another session's server or touch a booted simulator, even on a
  machine where other agents keep simulators running. Simulator-backed
  suites skip deterministically. `TMPDIR` is private to the run too. Pass
  paths to narrow it:
  `bun run test -- packages/serve-sim/src/__tests__/ports.test.ts`. Flags
  alone, such as `bun run test -- --shard=1/2`, keep the whole suite.
  `--shard` needs Bun 1.3.13 or later; older Bun ignores it and runs every file.
- `bun run test:e2e` — the simulator-backed run. It requires
  `SERVE_SIM_TEST_UDID`, the UDID of a simulator you booted for this run, so
  it never drives a device that belongs to another session, and a private
  state directory, so it never kills another session's server. It builds the
  test fixtures, then sets `SERVE_SIM_E2E_REQUIRED=1` so every precondition
  fails instead of skipping. Every suite that picks a device with
  `e2eDevice()` also calls `requireE2E()`, and every suite that calls
  `requireE2E()` (for a simulator or a built artifact) is named `*.e2e.test.*`,
  so CI runs it after the simulator boots, where a missing precondition fails;
  a test enforces both. One
  suite, `ui-settings.e2e`, skips on CI by design because `simctl ui` hangs
  on shared runners; `SERVE_SIM_UI_E2E=1` forces it on. On exit the run
  kills any server it started and removes its state directory. Export
  `SERVE_SIM_STATE_DIR` yourself to point a run at a server you started, and
  it is left alone. Example: `SERVE_SIM_TEST_UDID=<udid> bun run test:e2e --
packages/serve-sim/src/__tests__/permissions.e2e.test.ts`.
- The full `test:e2e` run checks mitmdump before building fixtures. CI checks
  it before each unit or Simulator test job. The shared probe uses capture's
  binary selection
  (including `SERVE_SIM_MITMDUMP`), fails immediately if it is missing, and
  bounds `--version` to 60 seconds. Focused runs retain their own prerequisites.
  It runs `--version` with the runtime's subprocess timeout and inherited output,
  stopping its launcher group on exit or cancellation. Run it alone from
  `packages/serve-sim` with `bun packages/serve-sim/scripts/test/check-mitmproxy.ts`.
- The host-policy fixture runs the real middleware and capture runtime with a
  controlled proxy dependency. Refused hosts never reach it; loopback-only and
  token-gated hosts each reach it without starting mitmproxy or a Simulator.
- `bun run build:fixtures` — the simulator test fixtures on their own.
  `test:e2e` runs this for you.
- The Swift `StreamingPolicyTests` are separate. Run `swift test` in
  `packages/serve-sim`.

## E2E testing with agent-browser

If you are codex, run in the in-app Codex browser instead of using agent-browser. Only use agent-browser when developing from TUIs like Claude Code.

The serve-sim web UI streams the iOS Simulator and forwards clicks, so end-to-end
behavior can be driven from a browser with the `agent-browser` CLI:

1. Build: `bun run packages/serve-sim/build.ts`.
2. Boot a simulator and start the server: `node packages/serve-sim/dist/serve-sim.js --port 3399`.
3. Drive the UI: `agent-browser open http://localhost:3399`, then `snapshot`,
   `click @eN`, `upload input[type=file] <path>`, `screenshot <path>`, etc.
4. Tap inside the simulator with `agent-browser mouse move <x> <y> && mouse down && mouse up`
   — the canvas isn't in the AX tree, so use pixel coordinates from a screenshot.

## E2E testing via the serve-sim CLI

For headless flows that don't need the browser, drive the simulator entirely
through `serve-sim` subcommands against a running server:

- `serve-sim tap <x> <y> [-d udid]` — single-shot tap at normalized (0..1)
  screen coords. Prefer this over `serve-sim gesture` for taps: each `gesture`
  call opens its own WebSocket, so two back-to-back `begin`/`end` invocations
  land far enough apart to register as a long-press.
- `serve-sim gesture '<json>' [-d udid]` — for drags or multi-step gestures
  that need explicit `begin`/`move`/`end` events.
- `serve-sim button [home|lock|…] [-d udid]` — hardware button.
- `serve-sim camera …` — inject the dylib, hot-swap source, toggle mirror.
- `serve-sim ui <option> [value] [-d udid]` — simulator-wide UI options
  (appearance, liquid-glass, color-filter, text-size, reduce-motion,
  increase-contrast, show-borders, reduce-transparency, voiceover,
  hardware-keyboard, time-zone, clock); `ui status
--json` dumps all, plus the read-only `host-time-zone` (the Mac's zone, which
  `host` resolves to), `clock-host-time` (a host-clock sample in the selected zone),
  and `springboard-time-zone-stale`; the text table leaves metadata out. Verify sets via
  `simctl ui <udid> <option>` readback or
  `simctl spawn <udid> defaults read` on com.apple.Accessibility /
  com.apple.mediaaccessibility / com.apple.UIKit.
- `serve-sim ui time-zone <IANA zone | host>` sets `TZ` on the simulator's
  launchd for processes started later. While a serve-sim session owns the
  device (a foreground server or the Hub, not `--detach` alone), it also
  switches running apps through the time-zone capability, with no restart. Only apps that carry the capability loader switch live: start the
  session before opening the app, or relaunch it. The status bar clock keeps
  the old zone until the `springboard.restart` action; until then,
  `ui status --json` reports the read-only `springboard-time-zone-stale` as
  `yes`. Verify with
  `simctl getenv <udid> TZ`. The override lasts until the simulator reboots.
  A simulator booted with `SIMCTL_CHILD_TZ` keeps that zone: `ui time-zone`
  reports it, and `host` is refused until a reboot without `SIMCTL_CHILD_TZ`.
- `serve-sim ui clock <date and time | host>` shifts the wall clock of apps
  through the clock capability, so it needs a serve-sim session that owns the
  device. A time without a zone (`2030-01-01T09:00`) is in the simulator's
  zone; `Z` or an offset makes it absolute. The time keeps ticking, and
  timed waits keep their real length. Only apps that carry the capability
  loader see it, and the status bar clock keeps the Mac's time. When the
  session ends with its teardown, apps go back to the Mac's time. After an
  unclean exit they keep the time until `serve-sim ui clock host` or a
  reboot, or until launchd drops the config. Verify with
  `serve-sim ui clock -d <udid>`.
- `xcrun simctl openurl booted <url>` — deep-link into apps (faster than
  tapping through Expo Go's recent-projects list).

Typical camera e2e flow: rebuild, `camera --stop-webcam`, `simctl terminate`
the app, `camera <bundleId> --file <img> --mirror on` to re-inject, `openurl`
to load the project, `tap 0.5 0.9` for the shutter, then read the saved JPEG
off disk to verify (see the path under "agent-browser" above).

## Definition of done

A change is done when every point below holds. The evidence goes in the PR,
following the template in `.github/PULL_REQUEST_TEMPLATE.md`.

- **The failing test came first** where a cheap test path exists. Prefer no
  new test over a bad one. A test encodes the intended behavior, not the
  current implementation. Never weaken an assertion to match a wrong
  implementation.
- **`bun run check` is green.**
- **`bun run build` then `bun run test` is green.** That run is isolated and
  skips simulator-backed suites on purpose, so also run the ones for the
  touched area on a simulator you booted:
  `SERVE_SIM_TEST_UDID=<udid> bun run test:e2e -- <paths>`. It builds the
  fixtures the launch suites need. Name the tests, the UDID, the device, and
  the Xcode version in the PR. For a change under
  `packages/serve-sim/Sources/StreamingPolicy`, also run
  `swift test --filter StreamingPolicyTests` in `packages/serve-sim`.
- **Evidence matches the change.** A CLI change shows the command and its
  output. A UI change shows a screenshot or video. A native change was
  exercised on a simulator, not only compiled. "It builds" is not evidence.
- **One behavior change per PR, under roughly 400 changed lines.** Split a
  larger change into a stack, each PR green on its own. A fix for one device
  class does not change the path for other device classes. If it must, the
  PR says so and shows a tap, a drag, and a scroll on an unaffected device.
- **Native code changed:** restart any running `serve-sim` process before you
  verify. The addon loads once per process.
- **The PR says how to roll it back** when a plain revert is not enough.

When a reviewer corrects the same thing twice, encode it. Add a lint rule, a
test, or an entry in `REVIEW.md`, then delete the prose that asked for it.
