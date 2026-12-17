import { statSync } from "fs";
import { resolve } from "path";
import { validatedAdditionalDylibs } from "./capabilities/runtime/additional-dylibs";
import { findBootedDevice, resolveCliDeviceAsync } from "./device";
import { stopCapabilityFeed } from "./capabilities/runtime/manager";
import {
  isMicHelperAlive,
  readMicHelperPid,
  readMicStatus,
  sendMicHelperCommand,
  type MicHelperReply,
} from "./capabilities/mic/helper";
import {
  enableMic,
  micCapability,
  type EnsureMicHelperResult,
  type MicSourceKind,
  type ResolvedMicSource,
} from "./capabilities/mic/runtime";
import { ensureStateDir } from "./state-paths";

// The host microphone is never a source: the feed is silence, a file, or client-sent audio.
const SOURCES: readonly MicSourceKind[] = ["silence", "file", "stream"];
const SWITCH_USAGE =
  "Usage: serve-sim mic switch <silence|file|stream> [path] [--loop] [-d udid] [--quiet]";

const HELP = `Usage: serve-sim mic enable [-d udid] [--file <path> [--loop] | --stream] [--build]
       serve-sim mic switch <silence|file|stream> [path] [--loop] [-d udid]
       serve-sim mic play [-d udid]
       serve-sim mic status [-d udid]
       serve-sim mic disable [-d udid]

Sets the simulated microphone feed for user apps on the simulator. Safari and
system apps do not get it. A serve-sim session arms the microphone before apps
start. Start the session before opening apps so they carry the capability
loader. Enable, disable, and source changes never restart apps or change
microphone permissions. Disable stops the feed: apps that carry the microphone
record silence until the next enable.

File sources arm at frame 0 and begin playing automatically when an app starts
recording (pausing when recording stops and resuming where they left off). Use
\`serve-sim mic play\` to start or replay the loaded file from frame 0 immediately.

The host microphone is never used. Sources are silence, a file, or a stream.

Source options for enable (pick one; default is silence):
  -f, --file <path>          Audio file to play as microphone input
      --loop                 Repeat the file (only with a file source)
      --stream               Receive PCM audio that a client sends to the helper

Other:
  -d, --device <udid|name>   Target a specific simulator (default: booted)
      --build                Rebuild dylib + helper from source
  -q, --quiet                JSON-only output

Examples:
  serve-sim mic enable                               # silence
  serve-sim mic enable --file ~/Music/speech.wav     # arm file, play on record
  serve-sim mic enable --file ~/Music/tone.wav --loop
  serve-sim mic enable --stream                      # audio that a client sends
  serve-sim mic switch silence                       # hot-swap to silence
  serve-sim mic switch ~/Music/speech.wav --loop     # hot-swap to a file
  serve-sim mic play                                 # start or replay loaded file
  serve-sim mic status                               # JSON: alive, source, playbackState, hookHealth
  serve-sim mic disable`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function isMicSource(value: string | undefined): value is MicSourceKind {
  return SOURCES.includes(value as MicSourceKind);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRegularFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function assertRegularFile(path: string): void {
  const stats = statSync(path, { throwIfNoEntry: false });
  if (!stats) fail(`File not found: ${path}`);
  if (!stats.isFile()) fail(`Not a regular file: ${path}`);
}

export async function mic(args: string[], globalQuiet = false) {
  let deviceArg: string | undefined;
  let fileFlag = false;
  let filePath: string | undefined;
  let stream = false;
  let loop = false;
  let forceBuild = false;
  let quiet = globalQuiet;
  const filtered: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--device" || a === "-d") {
      deviceArg = args[++i];
      if (!deviceArg || deviceArg.startsWith("-")) fail(`${a} requires a simulator udid or name.`);
      continue;
    }
    if (a === "--file" || a === "-f") {
      fileFlag = true;
      filePath = args[++i];
      if (!filePath || filePath.startsWith("-")) fail(`${a} requires a path.`);
      continue;
    }
    if (a === "--stream") {
      stream = true;
      continue;
    }
    if (a === "--loop") {
      loop = true;
      continue;
    }
    if (a === "--build") {
      forceBuild = true;
      continue;
    }
    if (a === "--quiet" || a === "-q") {
      quiet = true;
      continue;
    }
    if (a === "--help" || a === "-h") {
      console.log(HELP);
      return;
    }
    // An unknown flag must not fall through as a positional and select a source.
    if (a.startsWith("-")) fail(`Unknown mic option '${a}'. See \`serve-sim mic --help\`.`);
    filtered.push(a);
  }

  const targetDevice = async () =>
    deviceArg ? await resolveCliDeviceAsync(deviceArg) : findBootedDevice();

  if (filtered[0] === "disable") {
    if (filtered.length > 1 || fileFlag || stream || loop || forceBuild) {
      fail("Usage: serve-sim mic disable [-d udid] [--quiet]");
    }
    const udid = (await targetDevice()) ?? fail("No booted simulator.");
    let kept: boolean;
    try {
      kept = await stopCapabilityFeed(udid, micCapability);
    } catch (error) {
      fail(errorMessage(error));
    }
    if (quiet) console.log(JSON.stringify({ udid, stopped: true, enabled: false, present: kept }));
    else if (kept) console.log(`Microphone feed stopped on ${udid}; apps record silence`);
    else console.log(`Microphone disabled on ${udid}; running apps record silence`);
    return;
  }

  // `serve-sim mic switch <source> [path] [--loop] [-d udid]`
  // Hot-swap the helper's source without touching the simulator app.
  if (filtered[0] === "switch") {
    if (fileFlag || stream || forceBuild || filtered.length > 3) fail(SWITCH_USAGE);
    let wanted = filtered[1];
    let arg = filtered[2];
    if (!wanted) fail(SWITCH_USAGE);
    // `mic switch /path/to/audio.wav` — an existing regular file selects the file source.
    if (!isMicSource(wanted) && arg === undefined && isRegularFile(resolve(wanted))) {
      arg = wanted;
      wanted = "file";
    }
    if (!isMicSource(wanted)) {
      fail(
        `Unsupported mic source '${wanted}'. Use silence|file|stream; the host microphone is not a source.\n${SWITCH_USAGE}`,
      );
    }
    if (wanted === "file") {
      if (!arg) fail("Usage: serve-sim mic switch file <path> [--loop] [-d udid]");
      arg = resolve(arg);
      assertRegularFile(arg);
    } else {
      if (arg !== undefined) fail(`Mic source '${wanted}' does not take an argument.`);
      if (loop) fail("--loop requires the file source.");
    }
    const udid = (await targetDevice()) ?? fail("No booted simulator.");
    if (!isMicHelperAlive(udid)) {
      fail("mic helper not running for this device — run `serve-sim mic enable` first.");
    }
    let reply: MicHelperReply;
    try {
      reply = await sendMicHelperCommand(udid, {
        action: "switch",
        source: wanted,
        ...(arg ? { arg } : {}),
        ...(wanted === "file" ? { loop } : {}),
      });
    } catch (error) {
      fail(`switch failed: ${errorMessage(error)}`);
    }
    if (!reply.ok) fail(`switch failed: ${reply.error ?? "?"}`);
    if (quiet) console.log(JSON.stringify({ ...reply, udid }));
    else {
      const detail = reply.arg ? ` (${reply.arg}${reply.loop ? ", loop" : ""})` : "";
      console.log(`Switched ${udid} → ${reply.source ?? wanted}${detail}`);
    }
    return;
  }

  // `serve-sim mic play [-d udid]` — start or replay the loaded audio file immediately from frame 0.
  if (filtered[0] === "play") {
    if (filtered.length > 1 || fileFlag || stream || loop || forceBuild) {
      fail("Usage: serve-sim mic play [-d udid] [--quiet]");
    }
    const udid = (await targetDevice()) ?? fail("No booted simulator.");
    if (!isMicHelperAlive(udid)) {
      fail("mic helper not running for this device — run `serve-sim mic enable` first.");
    }
    let reply: MicHelperReply;
    try {
      reply = await sendMicHelperCommand(udid, { action: "play" });
    } catch (error) {
      fail(`play failed: ${errorMessage(error)}`);
    }
    if (!reply.ok) fail(`play failed: ${reply.error ?? "?"}`);
    if (quiet) console.log(JSON.stringify({ ...reply, udid }));
    else {
      const target = reply.arg ?? "audio file";
      console.log(`Playing ${target} on ${udid}${reply.loop ? " (loop)" : ""}`);
    }
    return;
  }

  // `serve-sim mic status [-d udid]` — JSON probe for scripts and humans.
  // The preview UI reads the same shared implementation through middleware.
  if (filtered[0] === "status") {
    if (filtered.length > 1 || fileFlag || stream || loop || forceBuild) {
      fail("Usage: serve-sim mic status [-d udid]");
    }
    const udid = await targetDevice();
    if (!udid) {
      console.log(JSON.stringify({ alive: false, error: "no booted simulator" }));
      return;
    }
    console.log(JSON.stringify(await readMicStatus(udid)));
    return;
  }

  // Everything else already returned, so a leftover word is a typo, not a request to enable.
  if (filtered.length !== 1 || filtered[0] !== "enable") {
    const what = filtered.length === 1 ? ` '${filtered[0]}'` : "";
    fail(
      `Unknown mic command${what}. Use enable, disable, switch, play, or status. ` +
        "`mic enable [-d udid] [--file path]` enables the microphone for user apps.",
    );
  }

  if (filePath && stream) fail("Choose one mic source: --file or --stream.");
  if (loop && !filePath) fail("--loop requires --file.");
  if (filePath) {
    filePath = resolve(filePath);
    assertRegularFile(filePath);
  }

  try {
    validatedAdditionalDylibs();
    ensureStateDir();
  } catch (error) {
    // These messages name paths of the host. A host action shows stdout to a remote viewer as it
    // is, and takes paths out of stderr only. So with --quiet too, an error goes to stderr.
    // @ref LLP 0026#ios-cli-host-actions-and-status — rule 1: an error goes to stderr, also with --quiet
    fail(errorMessage(error));
  }

  const udid =
    (await targetDevice()) ?? fail("No booted simulator. Boot one or pass -d <udid|name>.");

  const source: ResolvedMicSource = filePath
    ? { kind: "file", arg: filePath, loop }
    : { kind: stream ? "stream" : "silence" };
  let committed: EnsureMicHelperResult;
  try {
    // `ownerPid: null` records an enable that outlives this command.
    committed = await enableMic(udid, { source, forceBuild, ownerPid: null });
  } catch (error) {
    fail(errorMessage(error));
  }
  const shm = committed.shmName;
  const helperPid = committed.spawnedPid ?? readMicHelperPid(udid);
  // The token of a stream selection comes from the switch that this enable committed. A status
  // read after the enable can give the token of another client's selection.
  // @ref LLP 0026#ios-cli-host-actions-and-status — rule 3: the token comes from the enable, not from a status read
  const { streamSelection } = committed;

  // How a file plays is not part of the selection: it is `armed` until an app records. This read
  // is only a hint for the client that shows the state, so a reply for another source is dropped.
  let playback: Pick<MicHelperReply, "playbackState" | "connected"> = {};
  if (quiet && source.kind === "file") {
    try {
      const status = await sendMicHelperCommand(udid, { action: "status" });
      if (status.source === "file" && status.arg === source.arg) {
        playback = {
          ...(status.playbackState !== undefined ? { playbackState: status.playbackState } : {}),
          ...(typeof status.connected === "boolean" ? { connected: status.connected } : {}),
        };
      }
    } catch {}
  }

  if (quiet) {
    console.log(
      JSON.stringify({
        udid,
        enabled: true,
        source: source.kind,
        arg: filePath ?? null,
        loop,
        shm,
        helperPid,
        helperRelaunched: committed.spawnedPid !== null,
        ...(streamSelection !== undefined ? { streamSelection } : {}),
        ...playback,
      }),
    );
  } else {
    console.log(`Microphone enabled for user apps on ${udid}`);
    console.log(
      `   source: ${source.kind}${filePath ? ` (${filePath}${loop ? ", loop" : ""})` : ""}`,
    );
    if (helperPid) console.log(`   helper pid: ${helperPid}  (shm ${shm})`);
  }
}
