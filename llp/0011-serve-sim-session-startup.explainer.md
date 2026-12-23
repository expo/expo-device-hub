# LLP 0011: serve-sim session startup

**Type:** Explainer
**Status:** Draft
**Systems:** ServeSim
**Author:** Gabe Debes
**Date:** 2026-10-06
**Revised:** 2026-12-17 (await capability teardown and reject preview work during shutdown; a config that cannot be emptied does not skip the `launchctl` spawns); 2026-12-16 (the preview shutdown leaves the clipboard release to the session release; the loader release empties the config before its `launchctl` spawns); 2026-12-14 (the microphone image in the boot insert); 2026-12-10 (orphan egress warmup); 2026-11-10 (direct capability-module imports and host launch boundary)
**Related:** [LLP 0007](0007-serve-sim-capability-loader.explainer.md), [LLP 0005](0005-serve-sim-network-capture.explainer.md)

## Scope

The preview shows `com.apple.springboard` with the SpringBoard name and default
system app icon, without requesting ordinary app metadata. A hint below the card
directs users to drop a Simulator `.app` onto the preview; hosted EAS workers also
show the `eas simulator:control` option. The server supplies the EAS context using
`isRunningOnEAS`, excluding local EAS builds. Other metadata lookup
failures show “Unable to read app details” in the expanded app card [observed:
`src/client/components/app-detection-tool.tsx`, `src/client/utils/app-icon.ts`,
`src/environment.ts`, `src/middleware.ts`].

The foreground CLI can boot a simulator, install a local `.app`, launch an installed
app with arguments, and open a deep link before starting the preview server. The caller
downloads the app and supplies its path; serve-sim owns the simulator operations
[observed: `src/index.ts` CLI action and `src/launch-app.ts`]. Paths in this document
are relative to `packages/serve-sim/packages/serve-sim`.

## Validate before touching a device

`--install-app-path` requires an existing `.app` directory. The CLI reads
`CFBundleIdentifier` from `Info.plist` with `plutil`, supporting XML and binary
plists, and requires a non-empty string before resolving or booting a device
[observed: `src/index.ts` install-flag validation].

Installation and launch are independent: a caller can install one app and launch
another, or install without requesting a launch. The installed app's identifier
does not need to match `--launch-app-identifier`
[confirmed: Gabe Debes, 2026-10-07; observed: `src/index.ts` startup app operations].

Without `--install-app-path`, the startup launch uses an app already installed.
`--launch-arg` and `--open-url` require a launch identifier. Startup installation,
launch and capability flags are rejected with `--detach`, because the detached
helper only streams and cannot own the foreground session's capability teardown
[observed: `src/index.ts` flag validation; LLP 0007, Lifecycle].

## Boot is a readiness barrier

The simulator's `Booted` state does not mean its services have finished starting.
`ensureBooted` requests boot when needed, then always awaits `simctl bootstatus -b`
with the shared 120-second `BOOT_TIMEOUT_MS`. A failed wait stops startup, even
without an app launch flag; continuing could attempt installation or advertise a
server against a device that is not ready [observed: `src/index.ts` `ensureBooted`;
`src/device.ts` `BOOT_TIMEOUT_MS`].

`bootstatus` returning does not mean the device starts processes quickly. After an
iOS 27 boot, the host had no idle CPU for more than a minute, and `simctl spawn`
calls took several seconds each. With no serve-sim running, they took 2 to 11 s
while `simctl list` took about 0.2 s [observed: plain reboot loop on a 6-CPU Tart
VM, iOS 27.0, 2026-11-12]. On EAS 5-CPU 20 GB runners, the first spawn after a
capture reboot took 6.8 s at the median over 34 reboots. The slowest one that
completed took 12.2 s, and one stopped at the 15-second limit [observed: EAS
diagnostic run `01a1cdae`, 2026-11-12]. That limit made rearming fail. In the
Xcode 27 runtime jobs of the serve-sim workflow, from 2026-10-18 to 2026-11-12,
this failure happened in 5 of 5 jobs on 3-CPU 7 GB runners, 2 of 22 on 10 GB
runners and 3 of 89 on 20 GB runners. It did not happen in any of the 77 Xcode 26
runtime jobs [observed: EAS job logs]. It also happened in jobs without native pose
observation. The busy services are probably the simulator's own post-boot work, not
serve-sim [inferred: the in-simulator processes were at the top of `top`].

So the `launchctl` calls that arm the capability loader, or roll an arm back, wait up
to 30 seconds. The limit is not longer, so that a customer does not wait a long time
when a simulator is stuck [confirmed: Gabe Debes, 2026-11-12]. These calls run right
after a boot, for example when a capture reboot rearms the loader. A rearm can make 5 such calls, and the device lock is held during
them. While removing the loader, clearing the config variable and reading the
insert each keep a 15-second limit. Writing the updated insert gets 30 seconds
[observed: `src/capabilities/runtime/manager.ts` `LOADER_SPAWN_TIMEOUT_MS`]. No data shows how
long a spawn takes on a 3-CPU runner, because the old limit stopped every slow
sample there.

## Additional boot dylibs

`SERVE_SIM_ADDITIONAL_DYLIBS` is a colon-separated list of caller-owned dylib paths,
such as build-tools' egress guard. The environment variable extends the existing
loader insertion [confirmed: Gabe Debes, 2026-10-07].

CLI and middleware startup validate each caller entry as an absolute path to an
existing regular file before device operations. Boot environment construction checks
the same rule. `--quiet` CLI failures use the startup JSON error format. This checks
paths, not Mach-O compatibility or whether the file remains available afterward
[observed: `src/capabilities/runtime/additional-dylibs.ts` `validatedAdditionalDylibs`, `src/index.ts`
CLI action and camera injection, `src/middleware.ts` `simMiddleware`]. Camera status,
source switching, and cleanup remain available when a caller file disappears.
The camera command forwards the global quiet option into its dedicated parser.
Preview middleware construction failures also use the startup error handler, so a
file removed during the boot wait produces one JSON error under `--quiet`
[observed: `src/index.ts` `camera` and `serve`;
`src/__tests__/caller-dylib-cli.test.ts` Node regressions]. Cleanup uses the unvalidated parser,
so a caller file removed after startup cannot prevent managed-library teardown
[observed: `src/capabilities/runtime/manager.ts` cleanup calls to `additionalDylibs`].

If a caller file disappears before a later grid start or between boot and bootstatus,
the start route returns a JSON error with HTTP 500 and leaves the preview process alive
[observed: `src/middleware.ts` grid start rejection handler;
`src/__tests__/grid-start-dylibs.test.ts` Node regressions].

Entries retain their path characters, including whitespace; only empty entries
are discarded. Cleanup preserves explicitly requested caller paths even when
they overlap a managed startup image or share the capability loader's filename
[observed: `src/capabilities/runtime/additional-dylibs.ts`, `src/simctl.ts`, `src/capabilities/runtime/manager.ts`
`withoutOurs` and `removeReleasedStartupSync`].

The host passes these paths through `SIMCTL_CHILD_DYLD_INSERT_LIBRARIES` for boot
and `bootstatus -b`, preserving any existing child insert and including the capability
loader, its config path, and the built network-capture and microphone startup images. This applies
to foreground startup, sidebar startup, and capture reboot. After boot, loader
arming and explicit capability/camera launches retain the additional paths
[observed: `src/capabilities/runtime/additional-dylibs.ts`, `src/simctl.ts`, `src/index.ts`,
`src/middleware.ts`, `src/capabilities/runtime/manager.ts`].

Boot-time insertion also needs the loader and capture startup image: a launchd boot
insert can remain inherited by apps instead of the later `launchctl` value. The
capture image consults the capability config before activating, so inserting it does
not enable capture by itself. Supplying the image at boot preserves capture of pre-main
requests when capture is enabled before app launch [observed: `src/capabilities/runtime/additional-dylibs.ts`,
`Sources/ServeSimCapabilityLoader/startup-capability.h`, local Simulator app image and
startup-request readback, 2026-10-07].

The microphone injector is in the boot insert for the same reason. Without it, an
app of such a boot that keeps the boot insert never loads the injector, and a
later enable does not reach it. Like the capture image, it starts through the
capability loader: it does nothing in a process until the capability config
enables `mic` [observed: `src/capabilities/runtime/additional-dylibs.ts`,
`Sources/SimMicInjector/simmic-main.c` `serve_sim_startup`,
`src/__tests__/additional-dylibs.test.ts`]. That apps of this boot keep the boot
insert was observed for the capture image only; for the microphone image it is
[inferred] from the same launchd behavior, and no Simulator run checked it.

Capability liveness reads the runtime `launchctl getenv` values first, then uses
`simctl getenv <udid> <variable>` when they are empty. A cold boot with
`SERVE_SIM_ADDITIONAL_DYLIBS` set can keep
the config and inserts inherited by fresh processes while both `launchctl` values
are empty; treating those empty values as lost injection incorrectly marks capture
failed. An unavailable fallback counts as not armed, so a shutdown during the
probe still contributes to capture's consecutive misses. Runtime values remain
preferred: on a normal session, `simctl getenv` can truncate the insert even though
`launchctl` and fresh processes have the full list
[observed: `src/capabilities/runtime/manager.ts` `isCapabilityArmed`; isolated Tart iOS 26.4 runs
`run-guarded-x4bh4Q` and `run-normal-SbDfWN`, native process environment/image
readback and capture stream, 2026-10-07].

For insertion into processes started during boot, the caller must start with a
shut-down simulator. An already-running process does not receive new images.
These paths remain outside capability ownership, so session cleanup preserves them;
shutting down the simulator clears the boot environment. This interface supplies
libraries, not proof that they loaded or that an egress policy is effective
[observed: `src/capabilities/runtime/manager.ts` insertion and cleanup; dyld loads inserts at exec].

## Startup order

The foreground CLI finishes these operations before entering preview serving or
foreground streaming [observed: `src/index.ts` CLI action]:

1. Resolve targets and register capability teardown handlers.
2. Await boot completion for every target and clean up stale loader state.
3. Arm the session's capability loader, except in re-executed stream helpers.
4. Attempt requested network capture startup.
5. For each target device, except in stream helpers: install the supplied `.app`
   if present. With a launch identifier, apply launch capabilities, restart the
   specified app with its arguments, then open the optional URL. Without a launch
   identifier, apply requested/default capabilities instead.
6. Enter the selected run mode. Preview startup binds the HTTP server and prints
   its ready output only after the requested app operations have succeeded.
   Once it publishes device state, it starts each device's capture session in the
   background, without waiting for the first `/readyz`. `/readyz` awaits that same
   start before it answers ready, and a failed start is retried by the next poll.

Plain foreground preview startup without capture, app startup, or capability
overrides, with the loader and clipboard reader built, prepares defaults while arming
the session and publishes both in one transaction. A missing reader keeps the old
order so an on-demand build cannot delay initial arming. Combined initialization
retains idle-session ownership even when no default prepares.
A failed publication with successful rollback falls back to separate arming and
default initialization. A stop signal prevents fallback, and lock timeouts and
uncertain rollback stop startup. The startup error then lists the failed update and the
failed restore, so a log shows which calls failed. The late live insert
read and ordered environment writes are unchanged [observed: `src/index.ts`
`combineInitialDefaults`; `src/capabilities/runtime/manager.ts` `applyDefaultCapabilities`].

The private preview `serve` function receives the resolved targets from this
foreground caller, after its successful boot wait and stale-loader cleanup. It
does not repeat those operations. Helper, no-preview, and detached processes
still initialize through their own CLI invocation; readiness is never cached
across processes or reboots [observed: `src/index.ts` CLI action and `serve`].

The loader must be inserted before an app starts: dyld reads the insert at `exec`
and cannot add it to an already-running process. See [LLP 0007, The
problem](0007-serve-sim-capability-loader.explainer.md#the-problem). Capture is
attempted before the launch so supported startup requests can use it. Loader
arming and capture startup have best-effort paths that log failures; readiness
does not prove that capture is active [observed: `src/capabilities/runtime/manager.ts`
`armCapabilityLoader`; `src/index.ts` `startNetworkCapture`].

Capability preparation failures during an app launch can also log a diagnostic
and continue: `launchAppAsync` does not check the returned list of applied
capabilities. Without a launch identifier, a missing explicitly requested
capability stops startup. Readiness therefore does not guarantee that every
requested capability was enabled [observed: `src/capabilities/runtime/manager.ts`
`applyDefaultCapabilities`; `src/launch-app.ts`; `src/index.ts` `missingCapabilities` check].

Installation uses the same invocation builder as the authenticated `app.install`
action. `launchAppAsync` awaits launch before opening the URL. These are successful
simctl operations, not proof that the app rendered its UI or handled the deep link
[observed: `src/host-actions-utils.ts` `installAppInvocation`; `src/launch-app.ts`].

## Prepared process adoption

Start a warm server with `serve-sim <udid> --orphan --require-token --transport webrtc`.
Only `--orphan` creates the private one-shot owner channel; matching these settings
without the flag leaves a normal server unadoptable. This makes ownership handoff
an explicit startup choice instead of inferring it from unrelated preview settings
[confirmed: Gabe Debes, 2026-10-26, explicit orphan flag direction].
The flag requires at least one device and a loopback, token-protected WebRTC preview.
The first target boots before server startup; additional targets warm in that same
process after its initial state is published, without delaying the first target.
A private claim cancels future warmup. Adoption of the first target does not join
warmup of the others; adoption of another target joins it. A target this process
already prepared passes only bootstatus again; any other target is prepared fully.
Unused devices are unpublished before the handoff. In the background, after their
warmup drains, adoption drains their native input/video and network capture and
shuts down the exact unused UDIDs; failures are logged and make the session stop exit
non-zero, the session stop joins this work, and the launcher's terminal stop confirms
every shutdown
[confirmed: Gabe Debes, 2026-10-29, hand over warm devices without repeated preparation]. Ownership and
capability configuration stay unchanged if shutdown fails or cannot be confirmed
[observed: `src/capabilities/runtime/manager.ts` `releaseSession`].
Before preparing another target, adoption checks its preview and capability owners
and reserves it under the device lock. Preview publication honors this reservation,
which survives discovery unpublication until shutdown or session cleanup
[observed: `src/capabilities/runtime/manager.ts` `reserveDeviceSession`, `src/state.ts`].
Cancellation is checked again after taking the reservation lock. Preview publication
waits at most one lock poll, so another process's native work cannot freeze adoption
or input for the other devices [observed: `src/capabilities/runtime/manager.ts`, `src/state.ts`].
Adoption refuses foreign live or persistent ownership. The UI grid retains its
explicit user shutdown contract, including a separate detached helper, and its
legacy `Booted` readback recovery after failed bootstatus. Adoption requires a
successful bootstatus instead [observed: `src/device-lifecycle.ts`, `src/device.ts`]. Adoption of a
target that is still warming waits for that warmup; this is distinct from publishing the
first warm device’s initial readiness
[confirmed: Gabe Debes, 2026-10-28, keep the server and select or boot internally].
It cannot accompany `--adopt`, list/kill, `--detach`, `--no-preview` or subcommands
[observed: `packages/serve-sim/packages/serve-sim/src/index.ts`].

`serve-sim <udid> --adopt --require-token --transport webrtc` parses the same
normal startup flags and defaults, then claims that orphan without starting
another server. With an explicit `--port`, discovery uses the private owner record
for that port rather than requiring existing state for the requested UDID. Without
an explicit port, the requested device must already have state to locate its server.
The immutable identity still includes the startup device, PID, package version,
macOS boot, host, port, state directory, temporary directory and process-bound
startup environment. The requested device travels separately in the strict private
configuration [observed: `src/index.ts`, `src/session-owner.ts`].

An unclaimed orphan exposes only GET/HEAD health, readiness and authenticated
state probes; it refuses input, actions and subscriptions until the private handoff
succeeds. Its read-only state probe does not initialize clipboard capabilities.
Consuming the claim synchronously cancels future warmup before parsing or awaiting
configuration. The owner retires prior native input before changing the selection. It uses the normal serve-sim boot/dylib
and capability setup for a new target, then awaits native capture, requested
network capture and recording before confirming adoption. `--single-device`
restricts the adopted session to its selected device. An orphan with resident
egress enrollment accepts only its prepared device and checks the match before
claiming. Other orphans can adopt a different device within their startup
restriction. An explicit startup restriction remains immutable. Failed configuration
remains consumed and unavailable. Shutdown and preview-startup failure both join
in-flight owner configuration before listener and resource teardown [observed: `src/index.ts`, `src/middleware.ts`, `src/session-owner.ts`].

The private Unix-socket owner channel is described in [LLP 0003](0003-serve-sim-http-api.spec.md#prepared-process-handoff).
It is separate from the preview token and never exposed by HTTP or `/exec-ws`.
A compatible claim consumes the local authority once, including when native setup
fails. It updates stream settings including normal encoder defaults, STUN/TURN,
CORS/frame policy, sharing, screenshot directory and capture fields/upstream.
A running native encoder receives the update before the CLI reports success.
Optional paired recording output/ID flags also await the native writer before
success, confirming that output/ID in startup JSON. The same server owns video
until exact-ID finalization or shutdown, without a `record-video` child or
heartbeat; warmup starts no video [observed: `src/device-session.ts`,
`src/middleware.ts`, `src/session-owner.ts`].
Capture restarts with the requested upstream before the CLI succeeds and before app operations; an upstream
failure never selects direct traffic [observed: `src/index.ts`, `src/middleware.ts`,
`src/device-session.ts`, `src/capabilities/network-capture/upstream.ts`].

Adoption rejects helper/detach modes, list/kill combinations, debug logging,
insecure-host policy changes, app-startup flags, capability overrides and
additional boot dylibs. These require the caller to stop its prepared service
and use the existing cold path. It also rejects subcommand combinations before
the subcommand runs. The adoption command never silently falls back or executes
app startup twice; the job continues using authenticated `app.install` and
`app.launch` on `/exec-ws` [observed: `src/index.ts`; confirmed: Gabe Debes,
2026-10-22, CLI adoption direction].

## Failure and teardown

Failed boot, install, launch or `simctl openurl` stops startup with exit code 1,
without publishing preview readiness. Under `--quiet`, those failures and
install-flag validation failures emit a JSON `{ "error": "…" }` line on stdout;
normal mode uses stderr.
Other flag-validation and capability diagnostics may still use stderr
[observed: `src/index.ts` `printStartupError` and its callers].

The foreground session attempts capture teardown on signals or startup failure,
and signal/exit handlers release its capability ownership. It releases only the
devices it armed; another live session's insert remains owned by that session.
During preview shutdown, the CLI stops admitting preview work once resource
disposal begins (after recording finalization, before waiting for background
device retirement and capability teardown) and during preview startup failure.
Queued camera and microphone actions check again before they run. A grid start
checks for shutdown before boot, between capability setup steps and before
publishing ready state [observed: `src/socket/server-control.ts`, `src/device-lifecycle.ts`, `src/middleware.ts`].
Capture gets a bounded head start before capability teardown. The CLI awaits
capability teardown (bounded by lock/simctl timeouts rather than a shorter outer
timer), exits non-zero when cleanup fails, skips duplicate sync exit cleanup for
devices whose async release already failed, and bounds sync exit lock retries
[observed: `src/shutdown-budget.ts`, `src/index.ts`, `src/middleware.ts`, `src/socket/server-control.ts`].
Stopping the host does not uninstall the app or shut down the simulator
[observed: `src/index.ts` startup
signal handlers and `disarmDevicesArmedHere`; `src/capabilities/runtime/manager.ts` `releaseSession`].

Each publication of the launch state under the device lock makes three to five `launchctl`
spawns [observed: `publishLaunchState` in `src/capabilities/runtime/manager.ts`], and one spawn can
take several seconds after an iOS 27 boot ([Boot is a readiness barrier](#boot-is-a-readiness-barrier)).
So the shutdown asks the preview middleware only to stop its clipboard setup:
`dispose({ releaseClipboard: false })` waits for a setup that has already reached the device
lock and releases nothing. A setup that has not reached the lock when the shutdown starts
stops, so it takes no lock during the shutdown. The session release that follows removes the
clipboard reader together with the loader, so the shutdown makes no separate publication for
the reader [observed: `src/index.ts` `disposeSessionResources` and
`disarmDevicesArmedHereAsync`; `src/middleware.ts` `dispose`;
`src/capabilities/runtime/session.ts` `initialize` and `dispose`;
`src/capabilities/runtime/manager.ts` `releaseSession`].

Until 2026-12-17, capture teardown and capability release shared one 20-second budget. When
it ended, the process ran the synchronous release and exited. The synchronous release refuses
a device lock that an update of the same process holds, so the loader insert stayed on the
device. Before 2026-12-16, `dispose()` also published the launch state without the reader,
with three `launchctl` spawns under the device lock. With 7 s for each spawn after a capture
reboot, the budget ended during that publication, and the session stopped with its insert
still set [observed: `src/__tests__/network-request-fixture.slow.e2e.test.ts` with an `xcrun`
shim that delays each `launchctl` spawn, iOS 27.2 on Xcode 27.3, 2026-12-16; the same four
log lines in an EAS Simulator job of 2026-12-16]. Now the CLI waits for capability teardown,
as described above, so a slow publication makes the stop slower but does not end it early.

When no other session owns a capability on the device, the release removes the loader. It
first writes an empty capability config, and only then runs the `launchctl` spawns. If a
spawn fails or passes its timeout, the insert and the config variable can stay in launchd's
environment, but a new app finds no capability in the config, so the clipboard reader does
not load. Before this order, the config kept the reader until the spawns succeeded. That
did not matter while `dispose()` withdrew the reader first [observed:
`src/capabilities/runtime/manager.ts` `removeCapabilityLoaderSync`, `removeCapabilityLoader`
and `withdrawCapabilityConfig`; `src/__tests__/capability-loader-cleanup.test.ts`; the loader
reads only the lines of the config in
`Sources/ServeSimCapabilityLoader/serve-sim-capability-loader.c`]. A resident egress
enrollment keeps its config and its insert, as before
([LLP 0007.000](0007.000-runtime-egress-guard.explainer.md)). If the empty config cannot be
written, the release logs the error and still runs the `launchctl` spawns, so a full disk or
a blocked state directory does not keep the loader inserted [observed:
`withdrawCapabilityConfig` in `src/capabilities/runtime/manager.ts`; the test "a capability
config that cannot be emptied still gets the launchctl cleanup"].

A signal that arrives after the preview server starts to listen, but before the preview
installs its own shutdown, goes to the early signal handler of the CLI. That handler does not
stop the preview server or call the middleware's `dispose`, so a clipboard setup that is still
checking the device can take the device lock after the release [observed: the early handler in
`src/index.ts`; `previewShutdownReady`]. This is not covered.

A stop while network capture is on is slower. Capture teardown still publishes the
launch state without the capture image, with four spawns under the device lock, before the
session release. With 6 s for each spawn, the old 20-second budget ended there [observed: the
same shim run with capture on, 2026-12-16]. Capture teardown now gets a 12-second head start,
and the release then waits for the device lock, so this makes the stop slower
[inferred: `runShutdownSteps` in `src/shutdown-budget.ts`; not run with the shim since
2026-12-17].

## Startup diagnostics

`[startup]` lines on stderr identify the CLI version and report phase start,
completion/failure, device, and monotonic duration in milliseconds. They cover
device resolution, boot request and bootstatus, stale loader cleanup, loader/defaults
publication, app operations, preview imports/construction, HTTP binding, state
publication, and native device options/capture/screen configuration. A started
phase without a completion line identifies work still pending. Host-action
`app.install` and `app.launch` timings also cover apps supplied after the listener
starts. Nested `app.launch.capabilities` and `app.launch.terminate` phases time
capability publication and the stop before a restart.
App timings include the validated target UDID and a device name when available
from existing device snapshots; logging does not add device queries.
Nonzero install/launch results, including timeouts, log failure without changing
the result. A failed stale-loader insert read logs the original error (including
its process-error cause), reports a failed phase, and still lets startup continue.
For best-effort loader arming, completion means the function returned,
not that every capability applied. Phases can overlap; their durations are not an end-to-end sum
[observed: `src/startup-timing.ts`, `src/index.ts`, `src/device-session.ts`,
`src/host-actions.ts`, `src/capabilities/runtime/manager.ts`].

`/readyz` keeps its response contract and logs readiness transitions on stderr.
An unavailable response identifies no usable booted session (`session-unavailable`,
including stopped devices) or capture startup failure; the latter includes the
exception message. Repeated polls with the same outcome are suppressed per request selector,
including unqualified polls across session disappearance and recovery
with a bounded cache. A failed capture start remains cached until the session is
replaced; a later ready response from the replacement logs recovery. The
startup logs leave `--quiet` stdout JSON unchanged
[observed: `src/middleware.ts`, `src/startup-timing.ts`].

## Resident egress startup

An explicit `--enable egressGuard` or `--disable egressGuard` takes a strict path
before boot, app actions or preview readiness. It does not use the ordinary
best-effort capability preparation path. Enable selects block mode and disable
selects pass-through. Either flag requires an explicit Simulator UDID before
device resolution. Conflicting choices fail before device operations.
Eligible single-device orphans with neither flag automatically enroll a fresh
Simulator boot in pass-through mode. See [LLP 0007.000](0007.000-runtime-egress-guard.explainer.md)
for automated enrollment requirements [observed: `src/index.ts`, `src/egress.ts`].

Preboot preparation creates a private set of pinned artifacts and one policy page,
then records enrollment and its startup config before the selected device boots.
Postboot binding records the native `launchd_sim` PID and microsecond start time.
Page replacement, changed artifacts or a different boot invalidate reuse. Session
release retains enrollment; uncertain postboot cleanup retains its files. These
checks establish identity and page validity, not all-process coverage or in-flight
draining [observed: `src/egress-resources.ts`].

Explicit egress startup publishes its selected policy and requires a fresh
Simulator process to verify the pinned image, page identity, mode and generation.
Successful admission reserves the session under the same device lock. Failure
rejects admission. Existing connections and in-flight calls remain alone;
no drain is required. Local native evidence and remaining acceptance gates are in
[LLP 0007.000](0007.000-runtime-egress-guard.explainer.md)
[observed: required startup path and retained validation limits].

Host stream helpers cannot request an egress policy, including through the helper
environment marker. They may only observe a matching existing boot. Device and
shared device-lifecycle boot paths verify resident identity before skipping a redundant boot;
only the locked startup may boot a pending enrollment. Ordinary boot commands
reject a pending enrollment or a bound page. Loader publication rechecks the
bound boot after reading launchctl and before changing the configuration or
insert list. Preview app launch uses the same check for launch environment
snapshot, app actions and rollback. Standalone deep links reject missing launch
metadata when resident config or inserts survive. They check the bound boot before
scheme approval and again before opening the URL. Capture/clipboard health
checks use the same pinned loader path as publication. Policy updates also reject
another live owner using the existing session/capability records
[observed: startup, device, device-lifecycle, `src/launch-app.ts` and
`src/capabilities/runtime/manager.ts`].

Resident readiness waits omit bootstatus's boot-if-needed flag. Raw sync and
async boot-capable waits receive the same old-page protection as explicit boots.
Observers revalidate the native boot before callbacks and ready publication, so a
replacement during a wait cannot inherit the earlier check
[observed: boot-status arguments, simctl wrapper, device and device-lifecycle source].

The CLI helper carries its checked native boot identity through a non-booting
readiness wait and preview setup. It rechecks that same identity before writing
state and before reporting its URL. Failure closes the listener and removes only
its own session state; cleanup failures retain the original error
[observed: `src/index.ts`, `src/egress.ts`, `egress-helper-ready` CLI fixture].

Private one-shot adoption accepts explicit egress policy flags. An orphan that
automatically enrolled one fresh Simulator also accepts an ordinary adoption,
which verifies pass-through on that exact boot without publishing a policy.
A resident request must match the prepared device. Compatibility checks
run before claiming and again under the device lock after the claim. Required policy self-check precedes capture/video setup. The
owner rechecks the same boot after setup, before opening the preview and replying.
Failure consumes the claim without reporting success. A disconnect during compatibility
does not claim or publish a policy. Adapter tests establish ordering; packaged
native evidence is recorded separately in the pull request
[observed: `src/session-owner.ts`, `src/egress.ts`, resident-owner fixtures].

Resident device startup rechecks the captured boot identity immediately before
its setup callback and again before publishing readiness. The CLI also rechecks
before starting capture, installing or launching an app, and opening a deep link.
A replacement detected
before the callback prevents setup; one detected after the callback prevents ready
publication. These checks do not serialize external Simulator tools or undo work
already performed during an asynchronous callback
[observed: `src/device-lifecycle.ts` and callback-boundary regression fixtures].

A prepared resident boot uses a strict `simctl boot` under the existing device
lock. An already-booted response fails; the ordinary boot-or-observe fallback is
not used. The native identity captured after boot must survive the non-booting
readiness wait before binding. Binding is private to that path. This proves
command/identity ordering only, not insertion coverage [observed: resident boot
helper and isolated boot-race fixtures].

Serve-sim camera app injection, direct and preview-grid shutdown, and capture reboot reject resident
enrollment before obtaining camera resources or changing the device/capture
state. Camera launch holds the existing device lock through its insert override.
The resident page and startup record remain intact; dead-boot reclamation is
still a separate lifecycle requirement. Capture-reboot errors report the cause.
If shutdown succeeds and the next boot fails, the error also tells the user to
boot the Simulator from the sidebar [observed: CLI camera, device and preview-grid
shutdown, capture reboot, host-action errors and their regression fixtures].
