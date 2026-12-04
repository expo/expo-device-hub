# LLP 0007: The capability loader

**Type:** Explainer
**Status:** Active
**Systems:** ServeSim
**Author:** Imported from expo/serve-sim in #79 (original authors are in that repo); later edits by Gabe Debes
**Date:** 2026-09-23
**Revised:** 2026-10-06 (added startup installation to the detached-mode restrictions and linked the startup explainer); 2026-11-10 (internal manager, direct module imports and capability migration order); 2026-12-01 (the camera is armed by default and stays present, LLP 0020); 2026-12-02 (added the time-zone capability, records owned by the device's session, and the wall clock wrappers for the clock capability); 2026-12-14 (the microphone module, and capability records at a grid stop); 2026-12-15 (the microphone's published sources)

> File paths such as `src/…` are relative to `packages/serve-sim/packages/serve-sim`, unless the text gives a path from the repository root.

The capability loader loads capabilities into eligible simulator apps while keeping
system daemons free of framework dependencies.

## Internal capability module

`src/capabilities/` is an internal module inside serve-sim. It adds no workspace,
npm package, import alias or release boundary. Its public entry point is
`src/capabilities/index.ts`, reached by `./capabilities` imports. There is no root
forwarding file. The module has one registry in `runtime/registry.ts`.
Definition and preparation types live beside
the runtime code in `runtime/capability.ts`, without a separate contracts file
[observed: those modules].

Importing the module does not import concrete capabilities, install process handlers,
arm a device, start a server or build native assets. The CLI still explicitly registers
`clipboardCapability` and `captureRuntime.capability`; their IDs, defaults and override
selection are unchanged [observed: `src/index.ts`, `src/capabilities/runtime/registry.ts`,
`src/capabilities/clipboard/definition.ts`, `src/capabilities/network-capture/runtime.ts`].

### Dependency direction

The host composes the generic runtime and concrete capabilities. Each migrated
capability gets one entry point, such as `./capabilities/clipboard` or
`./capabilities/network-capture`. Generic runtime code must not import those implementations.
Capability types belong with the runtime implementation and may be imported with
`import type`; there is no second registry or cache of shared enabled state.
Each capability's `index.ts` explicitly exports its host-facing API. Its implementation
files import sibling leaves directly, avoiding cycles through the public entry point.
Capability-owned code and its callers move together; old root forwarding files and
the old `src/capture/` public barrel are removed. The network capture folder is named
`network-capture`; its registered capability ID remains `networkCapture`.
CLI, HTTP, WebSocket, security and UI adapters stay with the host
[confirmed: Gabe Debes, 2026-11-10].

The foundation includes the capability manager, not only its types and registry.
`runtime/manager.ts` owns preparation/publication/rollback transactions, loader
insertion and session ownership. `runtime/resources.ts`, `config.ts`, `state.ts`
and `lock.ts` own their existing helpers. `runtime/additional-dylibs.ts` retains the
concrete Simulator boot-inheritance policy. Callers import these modules directly;
the registry, armed-device set, pending-update
set, state filenames and lock namespace each have one implementation
[confirmed: Gabe Debes, 2026-11-10; observed: `src/capabilities/runtime/`].
The runtime and host state reader use `src/state-paths.ts` for the same state
directory and preview filename. The runtime can resolve those paths without
loading the host's preview discovery and cleanup code [observed: `src/state.ts`,
`src/capabilities/runtime/{state,lock,config}.ts`].

App launching stays in the host. `src/launch-app.ts` owns its launch, stop and
URL entry points; `src/app-launch-host.ts` supplies the existing native app operations.
The internal `withAppLaunchState` transaction publishes before the host launch callback,
rolls back publication or launch failures, then calls the URL continuation outside
that rollback catch but under the same device lock. Capability-triggered relaunch and
device shutdown also keep their existing position inside the ownership transaction;
their native calls remain in the host helpers. Do not split these into separately
locked preparation and launch operations
[observed: `src/capabilities/runtime/manager.ts`, `src/launch-app.ts`, `src/app-launch-host.ts`].

### Migration order

Move the existing code in serial, independently reviewable layers. Do not begin the
next layer until the current head has been reviewed and its relevant CI is clear
[confirmed: Gabe Debes, 2026-11-10].

1. **Module foundation:** extract the unchanged types, registry/selection, capability
   manager and its preparation, config, ownership and lock helpers. Expose the module
   entry point and retarget all callers/tests before removing the old root modules. This is the
   implemented boundary; Clipboard and Network Capture below are implemented
   [observed: `src/capabilities/`].
2. **Clipboard:** `capabilities/clipboard/index.ts` exposes its definition, session,
   read/write, Copy/Paste and shortcut APIs. `runtime/session.ts` owns the shared
   setup/recheck/retry/disposal policy derived from the original Clipboard session.
   Host input arbitration and process-handler ownership stay outside the generic
   manager. The module preserves setup coalescing, reboot repair,
   disabled versus unmanaged behavior, foreign setup and owned cleanup; see
   [LLP 0010](0010-serve-sim-clipboard.explainer.md#set-up-at-session-start-re-checked-every-30-s).
   The reader, session, pasteboard I/O, native artifact lookup/build helper,
   Copy, Paste and shortcut policy live in that folder. The old reader/session,
   `sim-pasteboard*` and `sim-command-shortcut.ts` root files are removed. Actual
   HID dispatch, input turns and HTTP/UI adaptation remain with the host
   [observed: `src/capabilities/clipboard/`, `src/device-session.ts`].
   The host action dispatcher uses narrow Clipboard imports to keep
   foreground-app lookup lazy [observed: `src/host-actions.ts`].
3. **Network Capture:** the full existing implementation lives in
   `capabilities/network-capture/`. Its `index.ts` explicitly exports the existing
   runtime/factory, errors, types and host-facing helpers. Keep implementation in
   sibling leaves, including the engine and store. The old public barrel is removed.
   It reuses the runtime definition/preparation API while preserving Capture's public
   cancellation queue and resource lifecycle; preserve
   [host resource lifecycle](#host-resource-lifecycle) and the policy in
   [LLP 0005](0005-serve-sim-network-capture.explainer.md).
   There is one canonical `captureRuntime` instance. Native/Python lookup uses the
   source/bundle/executable anchor; the Python copy source moves, while native
   `Sources/` trees and all build/output paths stay in place. Browser values use
   the pure `fields.ts`/`store.ts` leaves [confirmed: Gabe Debes, 2026-11-10].
   Host validation uses the field and upstream parser leaves so it can load
   without the proxy runtime. Capture operations use `index.ts`
   [observed: `src/session-configuration.ts`, `src/host-actions.ts`].

Here `capabilities/network-capture` means network capture. Native screen/video capture,
streaming and recording are separate subsystems and stay outside this module
[confirmed: Gabe Debes, 2026-11-10; observed: `src/capabilities/network-capture/runtime.ts`, `src/native.ts`].

Camera's capability runtime, helper control, native asset lookup, media detection
and frame relay live in `capabilities/camera/`. CLI and device lifecycle callers
use the module entry point. The published middleware source imports the helper
and frame relay leaves. The host owns CLI parsing, WebSocket authentication and
the preview UI. The helper reads state paths directly. Assets use the shared
source, bundle and compiled executable anchor. Camera's session ownership, feed
and startup policy follow [LLP 0007.001](0007.001-serve-sim-camera-lifecycle.explainer.md)
[observed: `src/capabilities/camera/`, `src/camera-command.ts`, `src/middleware.ts`].

The microphone's capability runtime, helper control and native asset lookup live
in `capabilities/mic/`, with the same files as the camera: `assets.ts`,
`helper.ts`, `runtime.ts`, `frames.ts` and `index.ts`, and two more:
`preview.ts` reduces what a client sees, and `stream-selection.ts` keeps the
stream token of an action result. The CLI entry and the device
lifecycle use the module entry point. `helper.ts` reads state paths directly, and is
in the published source list, like the camera's helper. `frames.ts` sends the audio
of a viewer's browser microphone to the helper, and is in that list too, with
`stream-selection.ts`, which it imports
([LLP 0026](0026-device-audio-input.decision.md#ios-browser-microphone-transport)). How serve-sim starts, adopts and
stops the helper, and what a grid stop and a grid start do, is in
[LLP 0026](0026-device-audio-input.decision.md#ios-host-side-helper-lifecycle)
[observed: `src/capabilities/mic/`, `src/index.ts`, `src/device-lifecycle.ts`, `package.json` `files`].

Keychain stays outside this foundation. Do not add runtime controls or lifecycle
features solely for a future consumer. If either existing consumer needs new lifecycle
semantics, stop that extraction and identify the concrete behavior change first
[confirmed: Gabe Debes, 2026-11-10].

### Native paths and validation

Source ownership does not require changing native build or output directories.
Keep the existing `Sources/` trees, dylib/helper names and `dist/` paths during the
first moves. Moving a TypeScript file must not silently change asset resolution;
use the capability-local `runtime/assets.ts` anchor: the former `src/` base for source,
the output directory for flattened ESM/CJS bundles, and the real executable directory
for Bun-compiled programs. Compiled modules otherwise resolve beneath `/$bunfs/`,
where the native files are absent. A baseline probe reproduced that existing loader
lookup failure; using the executable directory fixes it while retaining `dist/`
and the shipped `Sources/` layout. The asset test exercises source, relocated
ESM/CJS and two-stage compiled output from an unrelated working directory.
Each fixture bundle runs in a fresh Bun process to avoid the pinned bundler's
[file descriptor reuse bug](https://github.com/oven-sh/bun/pull/33102)
[observed: `src/capabilities/runtime/assets.ts`, `src/__tests__/capability-assets.test.ts`].
In particular,
do not import the host's HTTP/WebSocket `src/runtime.ts` just to obtain a path helper
[confirmed: Gabe Debes, 2026-11-10; observed: `src/capabilities/runtime/config.ts`, `src/runtime.ts`].

Each layer checks its public entry point against the canonical implementation, then runs the
existing capability, Clipboard and Capture ownership/rollback tests as applicable.
Validate source typechecking, lint and LLP references, plus the Node ESM/CJS
middleware, CLI, compiled executable and packed/vendored native asset paths.
Simulator CI remains a separate gate from the isolated test run
[confirmed: Gabe Debes, 2026-11-10].

## The problem

serve-sim fakes things inside apps: the camera, the pasteboard, whatever comes
next. Faking them means running code inside the app's own process, because the
APIs being replaced are in-process ones such as `AVCaptureDevice`.

The only mechanism for that is `DYLD_INSERT_LIBRARIES`, which dyld applies when
a process starts. Two facts follow, and they shape everything else:

- **A dylib cannot be inserted into a process that is already running.** The
  variable is read at `exec`. An app that is already up can only be reached by
  restarting it.
- **A device-wide insert reaches every process, not just apps.** Setting it with
  `launchctl setenv` means daemons and system services load it too.

## Why a capability loader at all

The second fact is the reason this indirection exists. A capability dylib links
real frameworks: the camera injector pulls in UIKit, AVFoundation, CoreMedia and
others. Inserting _that_ device-wide crash-loops system daemons. This was
observed as GSSCred crash-looping when an inserted image linked Foundation.

So the inserted image must be inert and dependency-free, and something else must
load the real work. That is the capability loader:

```
launchctl setenv DYLD_INSERT_LIBRARIES  →  libServeSimCapabilityLoader.dylib   (libSystem only)
                                              ↓ reads a config file
                                           dlopen(libSimCameraInjector.dylib)   (UIKit, AVFoundation, …)
```

The capability loader links **only libSystem**. Deferred capabilities are loaded through it. Startup capabilities are preloaded alongside
it and must also link only libSystem; their constructors delegate scope and configuration
checks to the loader before initializing.

## What the capability loader does

1. Its constructor runs, before `main`, in every process the simulator starts.
2. It refuses to do anything unless `TMPDIR` sits under
   `/Containers/Data/Application/`. That is what distinguishes an app from a
   daemon, and it is why daemons are unaffected.
3. It reads `SERVE_SIM_CAPABILITIES_CONFIG`, which must be an absolute path.
4. It hands off to the **main queue** and loads capabilities from there.
5. It watches the config directory for changes and reloads the config on that
   queue. The file may not exist yet, and atomic replacement keeps the watch
   intact because it follows the directory.

### Why the main queue

Loading from the constructor deadlocks. The app's launch holds the ObjC
`load_images` lock and wants dyld's loader lock; a `dlopen` running at the same
time holds dyld's and wants ObjC's. Neither proceeds, and FrontBoard kills the
app after 20 seconds with `0x8BADF00D`. This was observed in
`WidgetRenderer_Default`, which SpringBoard spawns for the home screen, and
presented as the whole simulator appearing frozen.

A background thread does not fix it, because the race is with the app's own
launch rather than with the constructor specifically. The main queue does fix
it: the block does not run until the app is past dyld and ObjC initialisation,
and it is queued at process start so it runs before work the app queues later.

The load happens **on** the main queue, not hopping to a background queue from
it. Hopping off reintroduces the race in a milder form. The `dlopen` is still in
flight when the app asks for a camera, and the ordering guarantee that makes
this work is lost.

## The config

One file per simulator, `capabilities-<udid>.conf`, written atomically by
serve-sim. One capability per line, tab-separated:

```
<scope>\t<dylib>\t<env>\t<delay-ms>
```

- **scope**: `all` for every app, `user` for apps the user installed and no
  Apple ones. A user app's executable lives under
  `/Containers/Bundle/Application/`; an Apple app ships inside the runtime, under
  `RuntimeRoot`. Anything else in this field loads nothing, so a config written
  by an older serve-sim is refused rather than misread.
- **dylib**: absolute path. A relative path is refused.
- **env**: `NAME=VALUE` pairs joined by `;`, applied with `setenv` before the
  `dlopen`.
- **delay-ms**: how long to wait before loading this one. Optional, defaults to 0. Delayed loads are scheduled on the main queue without blocking it.
  Pending and loaded paths are deduplicated, and delayed callbacks reject
  removed or reconfigured entries.

The capability loader reads at most 64KB and loads at most 64 capabilities, and says so
on stderr rather than truncating silently.

## Scopes, and what a capability may assume

A capability declares its scope; the caller does not choose it. Neither scope
needs the app to exist yet, so a capability can be armed before anything is
installed. That is what makes serve-sim usable in agent flows, where the app is
installed later by the agent rather than by the workflow.

Scope decides _which processes load the dylib_. It is not the same as "which app
this is about": the optional bundle id is a launch target and never narrows what loads.

## Arriving late

A capability loaded after the app has already asked a question cannot retract the
answer the app was given. An app that looks for cameras during launch and is told
there are none will show no camera, however correctly the dylib loads afterwards.

For the camera, the session prevents this case: it arms the camera as a default
capability before apps start, so apps that the session starts carry the injector
from launch ([LLP 0020](0020-serve-sim-camera-matches-a-phone.decision.md)).
For an app that started earlier, two things mitigate it, and neither is perfect:

- The injector posts `AVCaptureDeviceWasConnectedNotification` once its swizzles
  are installed. That is AVFoundation's hot-plug signal, so an app that watches
  for cameras appearing, which is standard practice for camera UIs, picks it up
  without restarting.
- A command that targets one app can restart it, which puts the capability loader in at
  `exec` and removes the timing question for that app.

An app that asks once at launch and never listens again can only be reached by
restarting it. That is a property of the app, not something serve-sim can fix.

The clipboard reader is armed the same way, but a clipboard read never restarts
an app. An app that already has the capability loader picks up the reader when
its config changes. An app that started before the session armed the loader has
no loader, so it has no reader until the user restarts it.
[LLP 0010](0010-serve-sim-clipboard.explainer.md#reads-never-restart-apps)
explains why.

## Lifecycle

The insert is machine-wide state on the simulator, so it must be owned by
something that reliably removes it:

- The session arms the capability loader before apps launch, even with no capabilities
  enabled. Stopping the camera leaves it armed until session teardown.
- A one-shot enable of a capability that sessions own keeps those owners, so the
  capability still ends with its sessions.
- A stop from the preview grid shuts the Simulator down and releases no capability
  record. launchd's environment ended with the device, so only the list of managed
  startup images and the config file are cleared. The records of a live session and
  the standalone records apply again at the next publication, and their host helpers
  keep running until the last owner releases the record. In a session, a grid start
  applies the default `mic` capability again, so the injector is in launchd's
  environment before an app starts
  ([LLP 0026](0026-device-audio-input.decision.md#ios-host-side-helper-lifecycle))
  [observed: `src/capabilities/runtime/manager.ts` `retainCapabilitiesAfterShutdown`,
  `src/middleware.ts` grid start route, `src/__tests__/fixtures/grid-mic-lifecycle.child.ts`].
- Re-executed stream helpers carry `SERVE_SIM_STREAM_HELPER=1` and skip arming,
  because they can outlive the session that owns the insert.
- The process that arms it registers the teardown first, on `exit` and on
  `SIGINT`/`SIGTERM`/`SIGHUP`. The signal handlers disarm directly, because
  spawning `simctl` from an exit handler does not always finish.
- An embedded `simMiddleware` does not own the host's signals, so its clipboard
  setup registers only the `exit` teardown. That teardown is synchronous, like
  the serve-sim CLI's own `exit` fallback. It runs when the host ends with
  `process.exit` or returns normally
  ([LLP 0010](0010-serve-sim-clipboard.explainer.md)).
- `--detach` never arms. The command exits once the helper is streaming, so no process
  is left to disarm it. `--install-app-path`, `--launch-app-identifier`, `--launch-arg`,
  `--open-url`, `--enable` and `--disable` are rejected with `--detach`.
- On startup, a capability loader left behind by an earlier session whose dylib no
  longer exists is cleaned up.
- Live session PIDs are recorded independently of capabilities, so an idle
  session still owns the insert. State updates and teardown share a device lock.
- Capability records list the session pids that own them (`ownerPids`). An empty
  list, from a one-shot enable, outlives the command that created it. A record
  owned by sessions is released, with its host helper, when its last owner exits.
  The insert is removed only when no live session or capability needs it.
- A one-shot command, such as `ui time-zone` or `ui clock`, may instead record a
  capability under the live session that owns the device, adding that session to
  the record's owners, so the record ends with its sessions
  (`configureSessionCapability` in `src/capabilities/runtime/manager.ts`). It picks that session
  under the device lock and changes nothing when no live session owns the device,
  so a session that has already released the device is never named. `ui clock`
  also checks for one before it writes its offset file, which apps of a session
  that died may still follow.

For the CLI's boot/install/launch ordering and readiness boundary, see
[LLP 0011](0011-serve-sim-session-startup.explainer.md) (Draft).

## The time zone

`serve-sim ui time-zone` sets `TZ` on the simulator's launchd, then writes the zone to a
file per device. While a session owns the device, the time-zone capability (scope
`allApps`) is recorded under that session. Its dylib watches the file's directory and, on
a change, sets `TZ` in the app, resets the system time zone and posts the zone-change
notifications, so a running app switches without a restart. `TZ` goes first, so an app
that starts between the two steps gets the new zone from launchd. At load, the dylib
applies the file only when it is newer than the process: after a reboot clears `TZ`, the
file still names the zone set before it. A failed change restores launchd's `TZ` first,
then the file, for the same reason. Restoring `host` only unsets launchd's `TZ`: the read before
the change found no boot `TZ`, so it is not read again. When launchd's `TZ` cannot be restored, the
file is left as it is, since launchd may hold the new zone, and the error names both failures.
`host` writes the file and publishes the time-zone capability under the session too. An app
that launched after the session started can load the dylib on reset, even if the earlier zone
was set before the session. The capability remains registered until session teardown.
SpringBoard keeps the zone it inherited at launch. Each zone write samples its process ID
before and after the transaction, including rollback. If it starts during that window, it
might have inherited either the previous or attempted zone. When a process ID read fails,
the record keeps any earlier possibilities and both transaction zones. The warning clears
when every recorded possibility matches the current zone, when a successful read finds no
SpringBoard, or when a later read sees a new process ID after the transaction. A failed
status read leaves a warning visible. The explicit SpringBoard restart and its record clear
share the time-zone write lock, so the action cannot clear a warning from a concurrent write
[observed:
`src/ui-settings.ts`, `src/host-actions.ts`, `src/time-zone-capability.ts`,
`Sources/ServeSimTimeZone/ServeSimTimeZone.m`].

The zone-change notification stays in the app that applied the change. The significant time
change, which apps such as Calendar refresh on, is a Darwin notification that every process
receives, so the dylib posts it once for each change, as iOS does. If each loaded app posted it,
each app would get one post per loaded app for one change. Each dylib waits 250 ms after it
applies a change, for the other apps to apply it too, then claims the change by creating a marker
file next to the zone file. The marker is named from the identity of the file it applied: device,
inode and modification time, which differ for each write because serve-sim replaces the file by
rename. The dylib that creates the marker posts, one that finds it does not, and one that cannot
create it posts anyway, so the refresh is never lost. A claim waits while a newer file replaces
the one it applied: the newer change has its own claim, and a rewrite with the zone the app
already has takes the claim over. The dylib checks the file again after it creates the marker,
because a marker made after serve-sim removed the markers could repeat a post.
An app can apply a change after its post went out. The loader never unloads a dylib, so an app
keeps the one an earlier session loaded and applies the next zone write at once. An app that
loads the dylib with the next session's record applies the same change only at load, after that
record reaches the config. That app still needs a post after its own apply: on an iOS 26.5
simulator, a Calendar that applied a zone change after the only post kept the old day and time.
So the marker also names the post it claims: each dylib claims the first post whose marker did
not exist when it applied the change. The apps that apply a change before its post goes out share
that post, and a later app claims the next one. Each zone write removes the markers of earlier
changes [observed:
`Sources/ServeSimCapabilityLoader/significant-time-change.h`,
`Sources/ServeSimCapabilityLoader/serve-sim-capability-loader.c`, `src/time-zone-capability.ts`].

## Camera lifecycle

The capability loader loads capability code; it does not unload swizzles or control
camera device availability. The camera owns runtime enable/disable, frame
liveness, and session interruptions. The cameras stay present once the injector
loads; Disable stops the feed and, while a session owns the camera, keeps the
capability record ([LLP 0020](0020-serve-sim-camera-matches-a-phone.decision.md)).
See [LLP 0007.001](0007.001-serve-sim-camera-lifecycle.explainer.md).

Camera commands use only the capability loader loading path. They do not insert a
camera dylib alongside it, change permissions, or restart a process.

## Startup capabilities

`loadPhase: "startup"` preloads a dependency-free capability image so its hooks can run
before app constructors and Objective-C `+load`. Its constructor calls
`serve_sim_startup` through `startup-capability.h`; the loader matches the callback's
actual image against configuration, checks app scope, and applies environment values
before invoking initialization. This path never calls `dlopen` or waits for the loader's
constructor. An absent loader or config leaves the startup image inert.

The config record is `startup\t<scope>\t<dylib>\t<env>\t0`. Older loaders reject its
unknown leading token instead of silently loading startup work later. The deferred path
ignores these records, including config updates in already-running apps. Capabilities
with only a startup record require an app relaunch; removing config cannot undo
existing session state.

Network capture uses `startupAndDeferred`: the manager writes both the startup record
and a deferred record for the same image. New apps receive the image at `exec`, so
startup requests can be captured. An app that already carries the loader sees the
new deferred record and `dlopen`s the image on its main queue. The image's startup
callback then checks the startup record and installs the proxy hook. An image
already inserted at `exec` is deduplicated by dyld. Sessions or configurations
created before a late load remain unchanged, so those requests can be missed.

The capability manager owns all insert-list updates. A separate insert ownership file
retains startup paths until launchd cleanup succeeds, even when their capability owner
has exited or their config has been removed. Unrelated inserted libraries are preserved.
Each update reads the insert fresh and skips a `launchctl setenv` whose value is already
in place, so a launch with unchanged capabilities does not write launchd state. A reboot
clears those values, so the next update writes them again.
`SERVE_SIM_ADDITIONAL_DYLIBS` adds caller-owned paths to that insert list alongside
the loader and startup capability images. Cleanup by a process with that variable set
preserves its explicitly requested paths, even when an enabled capability also records
one as a managed image. Caller paths are excluded from stale-loader detection
[observed: `src/capabilities/runtime/manager.ts` `armInsert`, `withoutOurs`,
`removeReleasedStartupSync`, `disarmStaleCapabilityLoader`].

Capture's startup image resolves existing Objective-C runtime functions and enumerates
session factory methods without sending Objective-C messages during initialization.
Proxy dictionaries are constructed only when those factories are called. Its build checks
that no framework or Objective-C runtime dependency has been linked into the image.

## The wall clock

dyld interposes functions only for images inserted at `exec`. A capability that the loader
`dlopen`s later cannot replace a C function in other images, and `dyld_dynamic_interpose`
had no effect on iOS 26.5. So the loader carries the clock capability's hooks itself: it
interposes `clock_gettime`, `clock_gettime_nsec_np`, `gettimeofday`, `time` and
`timespec_get`, and adds an offset for `CLOCK_REALTIME` only. Monotonic clocks stay real, so
timers and animations are not affected. Foundation's `NSDate` and JavaScriptCore's `Date` read
these functions, so they move too.

Deadlines need the real clock. libpthread and the kernel judge an absolute deadline with it, so
`pthread_cond_timedwait` and `dispatch_walltime` move a deadline back by the offset. libdispatch
also reads the wall clock itself to judge its deadlines, so its own reads, from its `__TEXT`, stay
real. Without this, a later time hangs timed waits, and an earlier one ends them at once.

The offset is 0 until the clock capability calls `serve_sim_set_wall_clock_offset`, through
`wall-clock.h`, and with 0 each wrapper passes straight through. The wrappers are in every
process that carries the loader, daemons included, at the cost of one atomic read per call.
The clock capability is `startupAndDeferred` and links libSystem only, so an app launched after
a change reads the new time from its first call, and an app that was running loads it later.
An app that loads it later, or that started between the offset write and the config record,
gets `NSSystemClockDidChangeNotification` and the significant time change: the image posts them
when the offset file or the config is newer than the app.
When the loader's config no longer names a clock image, the session has ended, and the app
goes back to the host time. The image of any serve-sim install counts, because the Hub vendors
its own and a session that died leaves the image it inserted
[observed: `Sources/ServeSimCapabilityLoader/serve-sim-capability-loader.c`,
`Sources/ServeSimClock/ServeSimClock.c`].
The clock-change notification stays in the app. The significant time change goes out once for
the apps that apply a change before its post, and again for an app that applies it later, each
post claimed as for the [time zone](#the-time-zone), with a marker next to the offset file. Its
name adds the offset the image applied to the identity of the offset file, because the end of a
session moves apps back to the host time with the offset file unchanged. Each offset write removes
the markers of earlier changes [observed:
`Sources/ServeSimCapabilityLoader/significant-time-change.h`, `src/capability-files.ts`].
A clock record names its simulator boot through `launchctl managerpid`, the same identity used
by UI settings. Readback rejects a record from another boot, even while its owning preview
process remains alive. Before any capability publication, including clipboard setup,
capture rearming, and app launch, the launch manager removes clock records from earlier boots
before validating startup image paths. A removed old install's clock image therefore does not
block a later launch; missing images for the current boot and other startup capabilities still
fail before changing launch configuration or stopping an app. A new explicit clock set records
the current boot. Other capabilities retain their existing reboot behavior.
Sessions also record the ABI of the loader they arm, including the default Hub clipboard setup. A
process records that ABI only for itself, never for a foreign capability owner. A clock command
refuses an older owning session before writing its offset; a one-shot command cannot upgrade
the loader already loaded by that session's apps. Each live session counts, and so does each
owner of a capability record, because sessions can share a record. The user must upgrade and
restart the owning session and relaunch its apps.
A resident egress boot arms the loader copy pinned at enrollment, not the loader of the install
that runs the session ([LLP 0007.000](0007.000-runtime-egress-guard.explainer.md)). Enrollment
records the ABI of that copy, and a session that arms it records that ABI. An enrollment without
an ABI comes from an older install: one that enrolled the boot and pinned its own loader, or one
whose commands rewrote the launch state, as its schema drops the field it does not know. Then
the pinned copy itself tells. serve-sim reads the copy's Mach-O symbol table (`LC_SYMTAB`, thin
or universal, without running a tool), and the copy has the wall-clock ABI only when it exports
`serve_sim_set_wall_clock_offset`: an external symbol defined in a section. The answer is kept
for the file's path, size and modification time. A session that arms the copy records that ABI,
and the clock command checks it, so restarting the session recovers the clock after such a
rewrite. A copy that does not export the hook has no ABI: a clock command refuses before writing
its offset, and a restart does not help, because only a cold start with a fresh egress
enrollment pins a newer loader
[observed: `src/capabilities/runtime/config.ts`, `src/capabilities/runtime/mach-o.ts`,
`src/capabilities/runtime/manager.ts`, `src/capabilities/runtime/state.ts`,
`src/egress-resources.ts`, `src/clock-capability.ts`].

A new time from a compatible install keeps a clock record the session already holds, when its
boot identity matches, its image follows the same offset file, and launchd still hands apps the
loader's config, and only writes the offset. The record keeps the image of the
install that made it, and apps follow the new offset through that image. Recording it again from
another install would withdraw the record while the loader is armed, and apps would show the host
time until it is back. The image of the install that sets the time is recorded only when the
session holds no clock record yet. Every image follows the same offset file, so an app that
loaded another install's image, such as one a session that died left, takes that time too
[observed: `src/clock-capability.ts`, `setClockCapability`].

## Host resource lifecycle

Capability preparation runs under the device launch-state lock. Resource callbacks
must not reacquire that lock or enqueue a runtime operation. A preparation may
return `committed`, `failed`, and `rollback` callbacks: publication calls
`committed` after configuration is installed, reports errors through `failed`,
and calls `rollback` only when the prior configuration was restored. Rollback
releases only resources allocated by that preparation. An uncertain rollback
retains resources for a later explicit cleanup.

Disabling removes the capability configuration before stopping its host resources.
Exclusive capabilities, including network capture, cannot replace another live
session's registration; local cleanup preserves a foreign registration. Capture
keeps its public request queue for cancellation while the registry and runtime
share the same resource callbacks and launch-state lock.

## Resident startup scope

The loader has a separate `serve_sim_startup_all_processes` entry point for
libSystem-only resident images. It accepts only `startup\tprocess` records and
runs before app code in processes outside app containers too. Existing startup
callbacks and deferred loading still accept only their original app scopes.
The TypeScript config writer rejects `allProcesses` with deferred or hybrid load
phases [observed: loader C, `startup-capability.h`, `src/capabilities/runtime/config.ts`].

A resident egress enrollment stays in the existing per-device launch state and
startup config after ordinary session release. Its mutable policy is separate
from enrollment: generic capability removal cannot withdraw the record. Later
helper processes must discover the same page. Older loaders lack the new entry
point, so a guard using it cannot silently fall back to app-only initialization.
These source changes do not establish all-process enforcement or a drained
transition; required admission checks are described in
[LLP 0007.000](0007.000-runtime-egress-guard.explainer.md)
[observed: `src/capabilities/runtime/{state,manager}.ts`].

If an inserted resident loader has disappeared, stale-loader cleanup rejects
under the device lock without changing enrollment, startup config or inserts.
Startup arming checks for surviving resident config or inserts before choosing
the ordinary missing-loader path. A resident rearm failure stops startup
[observed: `armCapabilityLoader`].
Removing only the missing loader would leave later guard processes without their
startup callback. This rejection does not repair or validate that boot; assets
remain until its death is confirmed [observed: `disarmStaleCapabilityLoader` and
its missing-loader regression fixture].

App-only readers recognize the process-wide token and skip it silently; only the
all-process startup entry point may activate that record [observed: scope parser
and host parser regression].
