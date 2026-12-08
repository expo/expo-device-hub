#!/usr/bin/env bun
/**
 * Temporary CI probe for ENG-29849. Not for merge.
 *
 * Question: does the Linux x86_64 CI emulator support live camera frames through
 * `-camera-back environment -camera-front environment` and
 * `android.emulation.control.incubating.VirtualSceneService/reloadEnvironment`?
 *
 * Run after `eas/start_android_emulator`. The probe records that emulator's command
 * line, stops it, relaunches the same AVD in `environment` camera mode, and checks:
 * emulator version, guest camera count, gRPC auth, colour changes in a camera app,
 * a 15 fps live feed (latency, CPU), log volume, `videofile:`, and a long path.
 * Results go to $PROBE_OUT/results.json (default /tmp/android-camera-probe).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import http2 from "node:http2";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { cpus, homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ensureEmulatorGrpcEndpoint,
  type GrpcEndpoint,
} from "../../../packages/serve-emu/packages/serve-emu/src/emulator-grpc.ts";

const OUT = process.env.PROBE_OUT ?? "/tmp/android-camera-probe";
const PORT = 5560;
const SERIAL = `emulator-${PORT}`;
mkdirSync(join(OUT, "frames"), { recursive: true });
mkdirSync(join(OUT, "shots"), { recursive: true });

const results: Record<string, unknown> = { startedAt: new Date().toISOString() };
const failures: string[] = [];
function record(key: string, value: unknown): void {
  results[key] = value;
  console.log(`[probe] ${key}: ${JSON.stringify(value)}`);
  writeFileSync(join(OUT, "results.json"), JSON.stringify({ ...results, failures }, null, 2));
}
function fail(message: string): void {
  failures.push(message);
  console.log(`[probe] FAIL: ${message}`);
  writeFileSync(join(OUT, "results.json"), JSON.stringify({ ...results, failures }, null, 2));
}

type RunResult = { code: number; stdout: string; stderr: string };
function run(
  cmd: string,
  args: string[],
  timeoutMs = 30_000,
  binary = false,
): Promise<RunResult & { buf: Buffer }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "buffer" },
      (error, stdout, stderr) => {
        const code = error
          ? typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : 1
          : 0;
        resolve({
          code,
          stdout: binary ? "" : stdout.toString(),
          stderr: stderr.toString(),
          buf: stdout,
        });
      },
    );
  });
}
const adb = (args: string[], timeoutMs = 30_000) => run("adb", ["-s", SERIAL, ...args], timeoutMs);
const shell = async (command: string, timeoutMs = 30_000) =>
  (await adb(["shell", command], timeoutMs)).stdout.trim();

// ---------- SDK and AVD ----------
function sdkRoot(): string {
  const env = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  if (env && existsSync(env)) return env;
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (existsSync(join(dir, "adb"))) return dirname(dir);
  }
  throw new Error("Android SDK not found");
}
const SDK = sdkRoot();
const EMULATOR = join(SDK, "emulator", "emulator");

async function qemuProcesses(): Promise<Array<{ pid: number; args: string }>> {
  const r = await run("ps", ["-eo", "pid=,args="]);
  return r.stdout
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m && /qemu-system/.test(m[2]) && !/\bps\b/.test(m[2]))
    .map((m) => ({ pid: Number(m[1]), args: m[2] }));
}

function avdDirectory(name: string): string {
  const userHome = process.env.ANDROID_USER_HOME ?? join(homedir(), ".android");
  const avdHome = process.env.ANDROID_AVD_HOME ?? join(userHome, "avd");
  const ini = join(avdHome, `${name}.ini`);
  if (existsSync(ini)) {
    const path = readFileSync(ini, "utf8")
      .match(/^path=(.*)$/m)?.[1]
      ?.trim();
    if (path && existsSync(path)) return path;
  }
  return join(avdHome, `${name}.avd`);
}

// ---------- gRPC (hand-encoded protobuf, Bearer token) ----------
function varint(n: number): number[] {
  const out: number[] = [];
  while (n > 127) {
    out.push((n & 127) | 128);
    n >>>= 7;
  }
  out.push(n);
  return out;
}
function stringField(field: number, text: string): Buffer {
  const bytes = Buffer.from(text);
  return Buffer.from([...varint((field << 3) | 2), ...varint(bytes.length), ...bytes]);
}
function grpcFrame(message: Buffer): Buffer {
  const out = Buffer.alloc(5 + message.length);
  out.writeUInt32BE(message.length, 1);
  message.copy(out, 5);
  return out;
}

let session: http2.ClientHttp2Session | null = null;
function client(endpoint: GrpcEndpoint): http2.ClientHttp2Session {
  if (!session || session.closed || session.destroyed) {
    session = http2.connect(`http://127.0.0.1:${endpoint.port}`);
    session.on("error", () => {
      session = null;
    });
  }
  return session;
}

type Reload = { status: string; message: string; success: boolean; ms: number };
function reloadEnvironment(
  endpoint: GrpcEndpoint,
  ini: string,
  token: string | null = endpoint.token,
): Promise<Reload> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const headers: http2.OutgoingHttpHeaders = {
      ":method": "POST",
      ":path": "/android.emulation.control.incubating.VirtualSceneService/reloadEnvironment",
      "content-type": "application/grpc",
      te: "trailers",
    };
    if (token) headers.authorization = `Bearer ${token}`;
    let status = "none";
    let message = "";
    let body = Buffer.alloc(0);
    let request: http2.ClientHttp2Stream;
    try {
      request = client(endpoint).request(headers);
    } catch (error) {
      resolve({
        status: "error",
        message: String(error),
        success: false,
        ms: performance.now() - t0,
      });
      return;
    }
    const timer = setTimeout(() => request.close(), 10_000);
    request.on("response", (h) => {
      if (h["grpc-status"] !== undefined) {
        status = String(h["grpc-status"]);
        message = String(h["grpc-message"] ?? "");
      }
    });
    request.on("trailers", (h) => {
      status = String(h["grpc-status"]);
      message = String(h["grpc-message"] ?? "");
    });
    request.on("data", (chunk: Buffer) => {
      body = Buffer.concat([body, chunk]);
    });
    const done = () => {
      clearTimeout(timer);
      // ReloadEnvironmentResponse { bool success = 1; } -> bytes 08 01
      const payload =
        body.length >= 5 ? body.subarray(5, 5 + body.readUInt32BE(1)) : Buffer.alloc(0);
      const success = payload.length >= 2 && payload[0] === 0x08 && payload[1] === 0x01;
      resolve({ status, message, success, ms: performance.now() - t0 });
    };
    request.on("close", done);
    request.on("error", (error) => {
      message = String(error);
    });
    request.end(grpcFrame(stringField(1, ini)));
  });
}
const sceneIni = (mode: string) => `version = 1\nscene.mode = ${mode}\n`;

// ---------- screen and camera state ----------
type Rgb = [number, number, number];
async function screenColor(
  label: string,
): Promise<{ mean: Rgb; pixels: Buffer; width: number; height: number } | null> {
  const raw = await run("adb", ["-s", SERIAL, "exec-out", "screencap"], 30_000, true);
  const png = await run("adb", ["-s", SERIAL, "exec-out", "screencap", "-p"], 30_000, true);
  if (png.buf.length) writeFileSync(join(OUT, "shots", `${label}.png`), png.buf);
  const buf = raw.buf;
  if (buf.length < 16) return null;
  const width = buf.readUInt32LE(0);
  const height = buf.readUInt32LE(4);
  const header = buf.length - width * height * 4;
  if (header < 12 || header > 16) return null;
  const pixels = buf.subarray(header);
  // Mean over a grid in the middle 60 % of the screen.
  const sum: Rgb = [0, 0, 0];
  let n = 0;
  for (let gy = 0; gy < 24; gy++) {
    for (let gx = 0; gx < 24; gx++) {
      const x = Math.floor(width * (0.2 + (0.6 * gx) / 23));
      const y = Math.floor(height * (0.2 + (0.6 * gy) / 23));
      const i = (y * width + x) * 4;
      sum[0] += pixels[i];
      sum[1] += pixels[i + 1];
      sum[2] += pixels[i + 2];
      n++;
    }
  }
  return { mean: sum.map((v) => Math.round(v / n)) as Rgb, pixels, width, height };
}
function dominant(c: Rgb): "red" | "green" | "blue" | "none" {
  const [r, g, b] = c;
  if (r > 120 && r > g * 1.8 && r > b * 1.8) return "red";
  if (g > 120 && g > r * 1.8 && g > b * 1.8) return "green";
  if (b > 120 && b > r * 1.8 && b > g * 1.8) return "blue";
  return "none";
}
function meanAbsDiff(a: Buffer, b: Buffer): number {
  let total = 0;
  let n = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 4 * 97) {
    total += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    n += 3;
  }
  return n ? total / n : 0;
}
async function activeCameraClients(): Promise<string> {
  const dump = await shell("dumpsys media.camera", 30_000);
  // Closed: "Active Camera Clients: []". Open: "[" then one "(Camera ID: 10, ...)" line per client, then "]".
  const start = dump.indexOf("Active Camera Clients:");
  if (start < 0) return "(section not found)";
  const end = dump.indexOf("]", start);
  return dump.slice(start, end < 0 ? start + 600 : end + 1).trim();
}
const cameraIsOpen = (section: string) => /Camera ID:\s*\d+/.test(section);

// Text and clickable nodes on screen, from a uiautomator dump.
type UiNode = { text: string; x: number; y: number };
async function uiNodes(): Promise<UiNode[]> {
  const xml = await shell(
    "uiautomator dump /sdcard/ui.xml >/dev/null 2>&1; cat /sdcard/ui.xml",
    30_000,
  );
  const nodes: UiNode[] = [];
  for (const m of xml.matchAll(/<node [^>]*>/g)) {
    const attr = (name: string) => m[0].match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? "";
    const text = attr("text") || attr("content-desc");
    const b = attr("bounds").match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!text || !b) continue;
    nodes.push({
      text,
      x: (Number(b[1]) + Number(b[3])) >> 1,
      y: (Number(b[2]) + Number(b[4])) >> 1,
    });
  }
  return nodes;
}
async function resumedActivity(): Promise<string> {
  const dump = await shell("dumpsys activity activities", 30_000);
  return dump.match(/(?:mResumedActivity|topResumedActivity)[^\n]*/)?.[0]?.trim() ?? "(unknown)";
}
/Camera ID: \d+/.test(section) || /CameraDeviceClient|Client\[/.test(section);

// ---------- CPU ----------
const TICKS = 100; // USER_HZ on Linux x86_64
function cpuTicks(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return Number(fields[11]) + Number(fields[12]); // utime + stime
}
function rssMb(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  return Math.round(Number(status.match(/VmRSS:\s+(\d+)/)?.[1] ?? 0) / 1024);
}
async function measureCpu(
  pid: number,
  seconds: number,
): Promise<{ cpuPctOfOneCore: number; rssMb: number; seconds: number }> {
  const t0 = performance.now();
  const c0 = cpuTicks(pid);
  await sleep(seconds * 1000);
  const wall = (performance.now() - t0) / 1000;
  return {
    cpuPctOfOneCore: Math.round(((cpuTicks(pid) - c0) / TICKS / wall) * 1000) / 10,
    rssMb: rssMb(pid),
    seconds: Math.round(wall),
  };
}
async function loadAvg(): Promise<string> {
  return readFileSync("/proc/loadavg", "utf8").trim();
}

// ---------- frames ----------
async function ffmpeg(args: string[]): Promise<void> {
  const r = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], 120_000);
  if (r.code !== 0) throw new Error(`ffmpeg ${args.join(" ")}: ${r.stderr}`);
}
function jpegComplete(bytes: Buffer): boolean {
  return (
    bytes.length > 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9
  );
}

// ---------- main ----------
let emulator: ChildProcess | null = null;
async function main(): Promise<void> {
  record("host", {
    cpus: cpus().length,
    cpuModel: cpus()[0]?.model,
    loadavg: await loadAvg(),
    kvm: existsSync("/dev/kvm"),
  });
  record("sdk", SDK);
  const version = await run(EMULATOR, ["-version"]);
  const revision = readFileSync(join(SDK, "emulator", "source.properties"), "utf8").match(
    /Pkg\.Revision=(.*)/,
  )?.[1];
  record("emulatorVersion", {
    revision,
    firstLine: version.stdout
      .split("\n")
      .find((l) => /version/i.test(l))
      ?.trim(),
  });

  const avds = (await run(EMULATOR, ["-list-avds"])).stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(INFO|WARNING|ERROR)/.test(l));
  record("avds", avds);
  if (!avds.length) throw new Error("no AVD found");
  const avd = avds[0];
  const avdDir = avdDirectory(avd);
  const config = existsSync(join(avdDir, "config.ini"))
    ? readFileSync(join(avdDir, "config.ini"), "utf8")
    : "";
  record("avdConfig", {
    dir: avdDir,
    lines: config
      .split("\n")
      .filter((l) =>
        /^(hw\.camera|hw\.gpu|image\.sysdir|abi\.type|tag\.id|hw\.lcd|hw\.ramSize)/.test(l),
      ),
  });

  // Record and stop the emulator that eas/start_android_emulator started.
  const before = await qemuProcesses();
  record(
    "ciEmulatorCommandLine",
    before.map((p) => p.args),
  );
  const gpu =
    process.env.PROBE_GPU ?? before[0]?.args.match(/-gpu\s+(\S+)/)?.[1] ?? "swiftshader_indirect";
  record("gpuMode", gpu);
  const devices = (await run("adb", ["devices"])).stdout.match(/^emulator-\d+/gm) ?? [];
  for (const serial of devices) await run("adb", ["-s", serial, "emu", "kill"]);
  for (let i = 0; i < 90 && (await qemuProcesses()).length; i++) await sleep(1000);
  const leftover = await qemuProcesses();
  for (const p of leftover) process.kill(p.pid, "SIGKILL");
  await sleep(2000);
  for (const lock of readdirSync(avdDir).filter((f) => f.endsWith(".lock"))) {
    record(`staleLock:${lock}`, true);
  }

  // The first run found emulator 36.1.9 on CI. `environment` mode needs 36.6.11 or later,
  // so update the emulator package after the CI emulator stops.
  if (process.env.PROBE_UPDATE_EMULATOR !== "0") {
    const sdkmanager = [
      join(SDK, "cmdline-tools", "latest", "bin", "sdkmanager"),
      join(SDK, "cmdline-tools", "tools", "bin", "sdkmanager"),
    ].find((p) => existsSync(p));
    if (!sdkmanager) {
      fail("sdkmanager not found; cannot update the emulator");
    } else {
      const update = await new Promise<RunResult>((resolve) => {
        const child = spawn(sdkmanager, ["--install", "emulator", "--channel=0"], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.stdin.end("y\n".repeat(20));
        child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });
      const updated = readFileSync(join(SDK, "emulator", "source.properties"), "utf8").match(
        /Pkg\.Revision=(.*)/,
      )?.[1];
      record("emulatorUpdate", {
        code: update.code,
        revision: updated,
        stderrTail: update.stderr.split("\n").slice(-5),
      });
    }
  }

  // environment.ini must exist before launch.
  writeFileSync(join(avdDir, "environment.ini"), sceneIni("color:#ff0000"));

  // Frames: solid colours, an animated sequence, an H.264 file.
  const frames = join(OUT, "frames");
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=1280x960",
    "-frames:v",
    "1",
    "-q:v",
    "5",
    join(frames, "red.jpg"),
  ]);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=1280x960",
    "-frames:v",
    "1",
    "-q:v",
    "5",
    join(frames, "blue.jpg"),
  ]);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=green:s=1280x960",
    "-frames:v",
    "1",
    "-q:v",
    "5",
    join(frames, "green.jpg"),
  ]);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=1280x960:r=15",
    "-t",
    "2",
    "-q:v",
    "6",
    join(frames, "seq-%03d.jpg"),
  ]);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=1280x960:r=15",
    "-t",
    "4",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(frames, "blue.mp4"),
  ]).catch((e) => record("videofileFixtureError", String(e)));
  const sequence = readdirSync(frames)
    .filter((f) => f.startsWith("seq-"))
    .sort()
    .map((f) => readFileSync(join(frames, f)));
  record("liveFrames", {
    count: sequence.length,
    avgBytes: Math.round(sequence.reduce((a, b) => a + b.length, 0) / sequence.length),
    allComplete: sequence.every(jpegComplete),
  });

  // Relaunch in environment mode. No -grpc flag: serve-emu enables gRPC with `adb emu grpc`.
  const logPath = join(OUT, "emulator.log");
  const log = openSync(logPath, "w");
  const args = [
    "-avd",
    avd,
    "-port",
    String(PORT),
    "-no-window",
    "-no-audio",
    "-no-boot-anim",
    "-no-snapshot",
    "-no-metrics",
    "-gpu",
    gpu,
    "-camera-back",
    "environment",
    "-camera-front",
    "environment",
  ];
  record("launchArgs", args);
  const bootStart = performance.now();
  emulator = spawn(EMULATOR, args, { stdio: ["ignore", log, log], detached: true });
  let exited: { code: number | null; signal: string | null; afterSeconds: number } | null = null;
  emulator.on("exit", (code, signal) => {
    exited = { code, signal, afterSeconds: Math.round((performance.now() - bootStart) / 1000) };
    record("emulatorExit", exited);
  });
  let booted = false;
  for (let i = 0; i < 480 && !booted && !exited; i++) {
    booted = (await shell("getprop sys.boot_completed", 10_000)) === "1";
    if (!booted) await sleep(1000);
  }
  record("bootSeconds", Math.round((performance.now() - bootStart) / 1000));
  if (!booted) {
    record("emulatorLogTail", readFileSync(logPath, "utf8").split("\n").slice(-80));
    throw new Error("emulator did not boot in environment mode");
  }
  await shell("input keyevent 82"); // dismiss keyguard
  const qemu = (await qemuProcesses())[0];
  record("qemu", { pid: qemu?.pid, args: qemu?.args });
  const envLog = readFileSync(logPath, "utf8")
    .split("\n")
    .filter((l) => /environment|virtualscene|camera/i.test(l))
    .slice(0, 40);
  record("emulatorLogCameraLines", envLog);

  // Guest cameras.
  const dump = await shell("dumpsys media.camera", 30_000);
  const count = Number(dump.match(/Number of camera devices:\s*(\d+)/)?.[1] ?? -1);
  const ids = [...dump.matchAll(/Device \d+ maps to "([^"]+)"/g)].map((m) => m[1]);
  record("guestCameras", { count, ids });
  if (count !== 2) fail(`expected 2 guest cameras, got ${count}`);

  // gRPC endpoint the same way serve-emu finds it.
  const endpoint = await ensureEmulatorGrpcEndpoint(SERIAL);
  record("grpcEndpoint", {
    port: endpoint.port,
    hasToken: !!endpoint.token,
    avdName: endpoint.avdName,
  });
  const noToken = await reloadEnvironment(endpoint, sceneIni("color:#00ff00"), null);
  record("authWithoutToken", noToken);
  if (endpoint.token && noToken.status !== "16")
    fail(`reload without token returned status ${noToken.status}, expected 16`);
  const first = await reloadEnvironment(
    endpoint,
    sceneIni(`imagefile:${join(frames, "green.jpg")}`),
  );
  record("reloadWithToken", first);
  if (!first.success) fail(`reloadEnvironment failed: ${JSON.stringify(first)}`);

  // Open a camera app.
  record(
    "cameraPackages",
    (await shell("pm list packages")).split("\n").filter((l) => /camera/i.test(l)),
  );
  const resolved = await shell(
    "cmd package resolve-activity --brief -a android.media.action.STILL_IMAGE_CAMERA",
  );
  record("cameraActivity", resolved);
  const component = resolved.split("\n").pop()?.trim() ?? "";
  const pkg = component.includes("/") ? component.split("/")[0] : "";
  if (pkg) {
    for (const permission of [
      "CAMERA",
      "RECORD_AUDIO",
      "ACCESS_FINE_LOCATION",
      "ACCESS_COARSE_LOCATION",
      "READ_EXTERNAL_STORAGE",
      "WRITE_EXTERNAL_STORAGE",
      "POST_NOTIFICATIONS",
      "READ_MEDIA_IMAGES",
      "READ_MEDIA_VIDEO",
    ]) {
      await shell(`pm grant ${pkg} android.permission.${permission}`);
    }
  }
  const openCamera = async () => {
    await shell("am start -W -a android.media.action.STILL_IMAGE_CAMERA", 30_000);
    for (let i = 0; i < 20; i++) {
      const section = await activeCameraClients();
      if (cameraIsOpen(section)) return section;
      await sleep(500);
    }
    return activeCameraClients();
  };
  let clients = await openCamera();
  // First-run screens (permissions, location prompt, intro) can block the preview.
  // Tap known buttons, then retry. Record what was on screen at each step.
  const screens: unknown[] = [];
  const buttons =
    /^(allow|while using the app|only this time|ok|next|got it|done|continue|skip|no thanks|accept|agree)$/i;
  for (let round = 0; round < 6 && !cameraIsOpen(clients); round++) {
    const nodes = await uiNodes();
    const target = nodes.find((n) => buttons.test(n.text.trim()));
    screens.push({
      round,
      activity: await resumedActivity(),
      texts: nodes.map((n) => n.text).slice(0, 30),
      tapped: target?.text ?? null,
    });
    await screenColor(`first-run-${round}`);
    if (target) await shell(`input tap ${target.x} ${target.y}`);
    else await shell("input keyevent 66");
    await sleep(1500);
    clients = cameraIsOpen(await activeCameraClients())
      ? await activeCameraClients()
      : await openCamera();
  }
  record("firstRunScreens", screens);
  record("resumedActivity", await resumedActivity());
  record("activeCameraClients", clients);
  const cameraOpen = cameraIsOpen(clients);
  if (!cameraOpen) fail("no camera client became active; colour checks are not meaningful");
  await sleep(3000);

  // Colour changes without reopening the camera.
  const colours: Record<string, unknown> = {};
  for (const [name, mode] of [
    ["red", `imagefile:${join(frames, "red.jpg")}`],
    ["blue", `imagefile:${join(frames, "blue.jpg")}`],
    ["colorGreen", "color:#00ff00"],
  ] as const) {
    const reload = await reloadEnvironment(endpoint, sceneIni(mode));
    await sleep(1500);
    const shot = await screenColor(name);
    colours[name] = {
      reload,
      mean: shot?.mean,
      dominant: shot ? dominant(shot.mean) : "no screenshot",
    };
  }
  record("colourChecks", colours);
  const expected: Record<string, string> = { red: "red", blue: "blue", colorGreen: "green" };
  for (const [name, want] of Object.entries(expected)) {
    if ((colours[name] as { dominant: string }).dominant !== want)
      fail(
        `colour check ${name}: expected ${want}, got ${(colours[name] as { dominant: string }).dominant}`,
      );
  }
  record("cameraStillOpenAfterColours", cameraIsOpen(await activeCameraClients()));

  // CPU: camera open on a static image.
  await reloadEnvironment(endpoint, sceneIni(`imagefile:${join(frames, "red.jpg")}`));
  await sleep(2000);
  if (qemu)
    record("cpuCameraOpenStatic", {
      ...(await measureCpu(qemu.pid, 30)),
      loadavg: await loadAvg(),
    });

  // Live feed: 15 fps, one reload in flight, a new slot path every frame.
  const logLinesBefore = readFileSync(logPath, "utf8").split("\n").length;
  const logBytesBefore = statSync(logPath).size;
  const slots = join(OUT, "slots");
  mkdirSync(slots, { recursive: true });
  const fps = 15;
  const seconds = 40;
  const times: number[] = [];
  let ok = 0;
  let bad = 0;
  let skipped = 0;
  const badSamples: Reload[] = [];
  let busy = false;
  let frameNo = 0;
  const liveStart = performance.now();
  const cpuDuringLive = qemu ? measureCpu(qemu.pid, seconds - 10) : null;
  const shotsDuringLive: Promise<Awaited<ReturnType<typeof screenColor>>>[] = [];
  const timer = setInterval(() => {
    if (busy) {
      skipped++;
      return;
    }
    busy = true;
    const n = frameNo++;
    const bytes = sequence[n % sequence.length];
    const slot = join(slots, `slot-${n % 4}.jpg`);
    writeFileSync(`${slot}.tmp`, bytes);
    renameSync(`${slot}.tmp`, slot);
    reloadEnvironment(endpoint, sceneIni(`imagefile:${slot}`)).then((r) => {
      times.push(r.ms);
      if (r.success) ok++;
      else {
        bad++;
        if (badSamples.length < 5) badSamples.push(r);
      }
      busy = false;
    });
  }, 1000 / fps);
  await sleep(15_000);
  shotsDuringLive.push(screenColor("live-a"));
  await sleep(700);
  shotsDuringLive.push(screenColor("live-b"));
  const cpuLive = cpuDuringLive ? await cpuDuringLive : null;
  await sleep(Math.max(0, seconds * 1000 - (performance.now() - liveStart)));
  clearInterval(timer);
  while (busy) await sleep(10);
  const liveWall = (performance.now() - liveStart) / 1000;
  const [a, b] = await Promise.all(shotsDuringLive);
  times.sort((x, y) => x - y);
  const logLines = readFileSync(logPath, "utf8").split("\n").length - logLinesBefore;
  const logBytes = statSync(logPath).size - logBytesBefore;
  record("liveFeed", {
    targetFps: fps,
    achievedReloadsPerSecond: Math.round((ok / liveWall) * 10) / 10,
    ok,
    bad,
    skippedBecauseBusy: skipped,
    badSamples,
    rpcMsMean: Math.round((times.reduce((x, y) => x + y, 0) / Math.max(1, times.length)) * 10) / 10,
    rpcMsP95: Math.round((times[Math.floor(times.length * 0.95)] ?? 0) * 10) / 10,
    screenChangedBetweenShots:
      a && b ? Math.round(meanAbsDiff(a.pixels, b.pixels) * 10) / 10 : null,
    cpu: cpuLive,
    logLinesPerReload: Math.round((logLines / Math.max(1, ok + bad)) * 100) / 100,
    logBytesPerHourAt15fps: Math.round((logBytes / Math.max(1, ok + bad)) * fps * 3600),
    cameraStillOpen: cameraIsOpen(await activeCameraClients()),
  });
  if (bad > 0) fail(`${bad} live reloads failed`);
  if (ok / liveWall < fps * 0.8)
    fail(`live feed reached only ${(ok / liveWall).toFixed(1)} reloads per second`);

  // videofile: H.264 MP4.
  if (existsSync(join(frames, "blue.mp4"))) {
    await reloadEnvironment(endpoint, sceneIni(`imagefile:${join(frames, "red.jpg")}`));
    await sleep(1000);
    const reload = await reloadEnvironment(
      endpoint,
      sceneIni(`videofile:${join(frames, "blue.mp4")}`),
    );
    await sleep(2500);
    const shot = await screenColor("videofile");
    record("videofile", {
      reload,
      mean: shot?.mean,
      dominant: shot ? dominant(shot.mean) : "no screenshot",
    });
    if (qemu) record("cpuCameraOpenVideofile", await measureCpu(qemu.pid, 20));
  }

  // Long path (the CLI imagefile: mode fails near 162-184 characters on macOS).
  const longDir = join(OUT, "long", "x".repeat(60), "y".repeat(60), "z".repeat(60), "w".repeat(60));
  mkdirSync(longDir, { recursive: true });
  const longPath = join(longDir, "blue-long-path.jpg");
  writeFileSync(longPath, readFileSync(join(frames, "blue.jpg")));
  await reloadEnvironment(endpoint, sceneIni(`imagefile:${join(frames, "red.jpg")}`));
  await sleep(1000);
  const longReload = await reloadEnvironment(endpoint, sceneIni(`imagefile:${longPath}`));
  await sleep(1500);
  const longShot = await screenColor("long-path");
  record("longPath", {
    length: longPath.length,
    reload: longReload,
    dominant: longShot ? dominant(longShot.mean) : "no screenshot",
  });

  // Truncated JPEG: success:true but a bad frame is the macOS result.
  const truncated = join(OUT, "truncated.jpg");
  const blue = readFileSync(join(frames, "blue.jpg"));
  writeFileSync(truncated, blue.subarray(0, Math.floor(blue.length / 2)));
  const truncReload = await reloadEnvironment(endpoint, sceneIni(`imagefile:${truncated}`));
  await sleep(1500);
  const truncShot = await screenColor("truncated");
  record("truncatedJpeg", { reload: truncReload, mean: truncShot?.mean });

  // Idle: camera app closed.
  if (pkg) await shell(`am force-stop ${pkg}`);
  await shell("input keyevent 3");
  await sleep(5000);
  record("cameraClosed", !cameraIsOpen(await activeCameraClients()));
  if (qemu)
    record("cpuIdleCameraClosed", {
      ...(await measureCpu(qemu.pid, 30)),
      loadavg: await loadAvg(),
    });
}

try {
  await main();
} catch (error) {
  fail(`probe error: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  session?.close();
  await run("adb", ["-s", SERIAL, "emu", "kill"]);
  await sleep(3000);
  if (emulator?.pid) {
    try {
      process.kill(-emulator.pid, "SIGKILL");
    } catch {}
  }
  record("finishedAt", new Date().toISOString());
  console.log(`[probe] ${failures.length ? `${failures.length} failure(s)` : "all checks passed"}`);
  process.exit(failures.length ? 1 : 0);
}
