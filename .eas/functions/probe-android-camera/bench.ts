#!/usr/bin/env bun
/**
 * Temporary CI benchmark for ENG-29849. Not for merge.
 *
 * Question: on the EAS Linux VM (KVM, software rendering), how much CPU does a live
 * camera feed through `VirtualSceneService/reloadEnvironment` add, at each frame rate
 * and frame size, compared with an open camera on a still image?
 *
 * Run after `eas/start_android_emulator`. The script stops that emulator, updates the
 * emulator package, relaunches the same AVD in `environment` camera mode, and opens the
 * guest camera app. Then, for BENCH_REPS repetitions, it measures each state for
 * BENCH_MEASURE_SECONDS after BENCH_WARMUP_SECONDS, in a different order each repetition:
 * - camera closed, no reloads; camera closed, reloads at 15 fps
 * - camera open, still image; camera open, live at 5/10/15/30 fps, 1280x960 and 640x480
 * For each sample it records qemu CPU (/proc/<pid>/stat), host CPU and steal (/proc/stat),
 * feeder CPU, reload counts and RPC times, and the camera preview frame rate from
 * SurfaceFlinger. Results go to $BENCH_OUT/results.json and summary.md, and to the log.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import http2 from "node:http2";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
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

const OUT = process.env.BENCH_OUT ?? "/tmp/android-camera-bench";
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

// ---------- host CPU ----------
// First line of /proc/stat: cpu user nice system idle iowait irq softirq steal ...
function hostJiffies(): { busy: number; steal: number; total: number } {
  const v = readFileSync("/proc/stat", "utf8")
    .split("\n")[0]
    .trim()
    .split(/\s+/)
    .slice(1)
    .map(Number);
  const total = v.slice(0, 8).reduce((a, b) => a + b, 0);
  const idle = v[3] + v[4];
  return { busy: total - idle - v[7], steal: v[7], total };
}
const round1 = (n: number) => Math.round(n * 10) / 10;

// ---------- live feed ----------
// One reload in flight; every frame goes to the next of 4 rotating slot files.
type FeedStats = { ok: number; bad: number; skipped: number; times: number[] };
function startFeed(endpoint: GrpcEndpoint, frames: Buffer[], fps: number, slotDir: string) {
  const stats: FeedStats = { ok: 0, bad: 0, skipped: 0, times: [] };
  const badSamples: Reload[] = [];
  let busy = false;
  let n = 0;
  const timer = setInterval(() => {
    if (busy) {
      stats.skipped++;
      return;
    }
    busy = true;
    const i = n++;
    const slot = join(slotDir, `slot-${i % 4}.jpg`);
    writeFileSync(`${slot}.tmp`, frames[i % frames.length]);
    renameSync(`${slot}.tmp`, slot);
    void reloadEnvironment(endpoint, sceneIni(`imagefile:${slot}`)).then((r) => {
      stats.times.push(r.ms);
      if (r.success) stats.ok++;
      else {
        stats.bad++;
        if (badSamples.length < 3) badSamples.push(r);
      }
      busy = false;
    });
  }, 1000 / fps);
  return {
    stats,
    badSamples,
    reset() {
      stats.ok = 0;
      stats.bad = 0;
      stats.skipped = 0;
      stats.times = [];
    },
    async stop() {
      clearInterval(timer);
      while (busy) await sleep(10);
    },
  };
}

// ---------- preview frame rate (SurfaceFlinger) ----------
async function previewLayer(pkg: string): Promise<{ layer: string | null; candidates: string[] }> {
  const layers = (await shell("dumpsys SurfaceFlinger --list"))
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const candidates = layers.filter((l) => l.includes(pkg) || /SurfaceView|TextureView/.test(l));
  const layer =
    candidates.find((l) => /SurfaceView/.test(l) && !/Background/i.test(l) && l.includes(pkg)) ??
    candidates.find((l) => /SurfaceView/.test(l) && !/Background/i.test(l)) ??
    candidates.find((l) => l.includes(pkg) && !/^Task|ActivityRecord/.test(l)) ??
    null;
  return { layer, candidates: candidates.slice(0, 20) };
}
async function previewRate(
  layer: string | null,
): Promise<{ frames: number; fps: number | null } | null> {
  if (!layer || layer.includes("'")) return null;
  await shell(`dumpsys SurfaceFlinger --latency-clear '${layer}'`);
  await sleep(3000);
  const out = await shell(`dumpsys SurfaceFlinger --latency '${layer}'`);
  // Rows: desired present, actual present, frame ready (ns). INT64_MAX = pending.
  const present = out
    .split("\n")
    .slice(1)
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 3 && r[1] > 0 && r[1] < 9e18)
    .map((r) => r[1])
    .sort((a, b) => a - b);
  if (present.length < 2) return { frames: present.length, fps: null };
  const span = (present[present.length - 1] - present[0]) / 1e9;
  return { frames: present.length, fps: span > 0 ? round1((present.length - 1) / span) : null };
}

// ---------- states ----------
type State = { name: string; cameraOpen: boolean; fps: number; size: "1280x960" | "640x480" };
const CLOSED_STATES: State[] = [
  { name: "closed-idle", cameraOpen: false, fps: 0, size: "1280x960" },
  { name: "closed-live-15fps-1280x960", cameraOpen: false, fps: 15, size: "1280x960" },
];
const OPEN_STATES: State[] = [
  { name: "open-still", cameraOpen: true, fps: 0, size: "1280x960" },
  ...[5, 10, 15, 30].flatMap((fps) =>
    (["1280x960", "640x480"] as const).map((size) => ({
      name: `open-live-${fps}fps-${size}`,
      cameraOpen: true,
      fps,
      size,
    })),
  ),
];
// Deterministic shuffle per repetition (mulberry32).
function shuffled<T>(items: T[], seed: number): T[] {
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ---------- main ----------
const REPS = Number(process.env.BENCH_REPS ?? 3);
const MEASURE = Number(process.env.BENCH_MEASURE_SECONDS ?? 60);
const WARMUP = Number(process.env.BENCH_WARMUP_SECONDS ?? 5);

let emulator: ChildProcess | null = null;
async function main(): Promise<void> {
  record("host", {
    cpus: cpus().length,
    cpuModel: cpus()[0]?.model,
    loadavg: await loadAvg(),
    kvm: existsSync("/dev/kvm"),
  });
  record("settings", { reps: REPS, measureSeconds: MEASURE, warmupSeconds: WARMUP });

  const avds = (await run(EMULATOR, ["-list-avds"])).stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(INFO|WARNING|ERROR)/.test(l));
  if (!avds.length) throw new Error("no AVD found");
  const avd = avds[0];
  const avdDir = avdDirectory(avd);
  const config = existsSync(join(avdDir, "config.ini"))
    ? readFileSync(join(avdDir, "config.ini"), "utf8")
    : "";
  record("avd", {
    name: avd,
    lines: config
      .split("\n")
      .filter((l) =>
        /^(hw\.camera|hw\.gpu|image\.sysdir|abi\.type|hw\.lcd|hw\.ramSize|hw\.cpu)/.test(l),
      ),
  });

  // Record and stop the emulator that eas/start_android_emulator started.
  const before = await qemuProcesses();
  record(
    "ciEmulatorCommandLine",
    before.map((p) => p.args),
  );
  const gpu = before[0]?.args.match(/-gpu\s+(\S+)/)?.[1] ?? "swiftshader_indirect";
  record("gpuMode", gpu);
  const devices = (await run("adb", ["devices"])).stdout.match(/^emulator-\d+/gm) ?? [];
  for (const serial of devices) await run("adb", ["-s", serial, "emu", "kill"]);
  for (let i = 0; i < 90 && (await qemuProcesses()).length; i++) await sleep(1000);
  for (const p of await qemuProcesses()) process.kill(p.pid, "SIGKILL");
  await sleep(2000);

  // CI ships emulator 36.1.9; `environment` mode needs 36.6.11 or later.
  const sdkmanager = [
    join(SDK, "cmdline-tools", "latest", "bin", "sdkmanager"),
    join(SDK, "cmdline-tools", "tools", "bin", "sdkmanager"),
  ].find((p) => existsSync(p));
  if (!sdkmanager) throw new Error("sdkmanager not found; cannot update the emulator");
  const update = await new Promise<number>((resolve) => {
    const child = spawn(sdkmanager, ["--install", "emulator", "--channel=0"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.stdin.end("y\n".repeat(20));
    child.on("close", (code) => resolve(code ?? 1));
  });
  record("emulatorUpdate", {
    code: update,
    revision: readFileSync(join(SDK, "emulator", "source.properties"), "utf8").match(
      /Pkg\.Revision=(.*)/,
    )?.[1],
  });

  writeFileSync(join(avdDir, "environment.ini"), sceneIni("color:#ff0000"));

  // Frames: a 2 s animated test pattern at 15 fps, in both sizes, plus a still image.
  const frames = join(OUT, "frames");
  const sequences: Record<State["size"], Buffer[]> = { "1280x960": [], "640x480": [] };
  for (const size of ["1280x960", "640x480"] as const) {
    await ffmpeg([
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${size}:r=15`,
      "-t",
      "2",
      "-q:v",
      "6",
      join(frames, `seq-${size}-%03d.jpg`),
    ]);
    sequences[size] = readdirSync(frames)
      .filter((f) => f.startsWith(`seq-${size}-`))
      .sort()
      .map((f) => readFileSync(join(frames, f)));
  }
  const still = join(frames, "still.jpg");
  writeFileSync(still, sequences["1280x960"][0]);
  record(
    "frames",
    Object.fromEntries(
      Object.entries(sequences).map(([size, seq]) => [
        size,
        {
          count: seq.length,
          avgBytes: Math.round(seq.reduce((a, b) => a + b.length, 0) / seq.length),
          allComplete: seq.every(jpegComplete),
        },
      ]),
    ),
  );

  // Relaunch in environment mode, as serve-emu will.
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
  let exited = false;
  emulator.on("exit", (code, signal) => {
    exited = true;
    record("emulatorExit", { code, signal });
  });
  let booted = false;
  for (let i = 0; i < 480 && !booted && !exited; i++) {
    booted = (await shell("getprop sys.boot_completed", 10_000)) === "1";
    if (!booted) await sleep(1000);
  }
  record("bootSeconds", Math.round((performance.now() - bootStart) / 1000));
  if (!booted) throw new Error("emulator did not boot in environment mode");
  await shell("input keyevent 82");
  await sleep(20_000); // let post-boot work settle
  const qemu = (await qemuProcesses())[0];
  if (!qemu) throw new Error("qemu process not found");
  record("qemuPid", qemu.pid);

  const endpoint = await ensureEmulatorGrpcEndpoint(SERIAL);
  const first = await reloadEnvironment(endpoint, sceneIni(`imagefile:${still}`));
  if (!first.success) throw new Error(`reloadEnvironment failed: ${JSON.stringify(first)}`);

  // Camera app.
  const resolved = await shell(
    "cmd package resolve-activity --brief -a android.media.action.STILL_IMAGE_CAMERA",
  );
  const component = resolved.split("\n").pop()?.trim() ?? "";
  const pkg = component.includes("/") ? component.split("/")[0] : "";
  if (!pkg) throw new Error(`no camera app: ${resolved}`);
  record("cameraApp", pkg);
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
  const buttons =
    /^(allow|while using the app|only this time|ok|next|got it|done|continue|skip|no thanks|accept|agree)$/i;
  const openCamera = async (): Promise<boolean> => {
    for (let round = 0; round < 8; round++) {
      await shell("am start -W -a android.media.action.STILL_IMAGE_CAMERA", 30_000);
      for (let i = 0; i < 10; i++) {
        if (cameraIsOpen(await activeCameraClients())) return true;
        await sleep(500);
      }
      // First-run screens (for example "Remember photo locations?") block the preview.
      const nodes = await uiNodes();
      const target = nodes.find((n) => buttons.test(n.text.trim()));
      record(`openCameraRound${round}`, {
        activity: await resumedActivity(),
        texts: nodes.map((n) => n.text).slice(0, 20),
        tapped: target?.text ?? null,
      });
      if (target) await shell(`input tap ${target.x} ${target.y}`);
      else await shell("input keyevent 66");
      await sleep(1500);
    }
    return cameraIsOpen(await activeCameraClients());
  };
  const closeCamera = async (): Promise<boolean> => {
    await shell(`am force-stop ${pkg}`);
    await shell("input keyevent 3");
    for (let i = 0; i < 20; i++) {
      if (!cameraIsOpen(await activeCameraClients())) return true;
      await sleep(500);
    }
    return false;
  };

  // Sanity check: the camera shows the scene.
  if (!(await openCamera())) throw new Error("camera app did not open the camera");
  await reloadEnvironment(endpoint, sceneIni("color:#ff0000"));
  await sleep(1500);
  const red = await screenColor("sanity-red");
  record("sanityRed", red ? dominant(red.mean) : "no screenshot");
  if (!red || dominant(red.mean) !== "red") fail("camera preview did not show the red scene");
  const preview = await previewLayer(pkg);
  record("previewLayer", preview);

  const slotDir = join(OUT, "slots");
  mkdirSync(slotDir, { recursive: true });
  const samples: Array<Record<string, unknown> & { state: string; rep: number }> = [];

  const measure = async (state: State, rep: number) => {
    await reloadEnvironment(endpoint, sceneIni(`imagefile:${still}`));
    const feed = state.fps ? startFeed(endpoint, sequences[state.size], state.fps, slotDir) : null;
    await sleep(WARMUP * 1000);
    feed?.reset();
    const t0 = performance.now();
    const q0 = cpuTicks(qemu.pid);
    const h0 = hostJiffies();
    const f0 = process.cpuUsage();
    await sleep(MEASURE * 1000);
    const wall = (performance.now() - t0) / 1000;
    const q1 = cpuTicks(qemu.pid);
    const h1 = hostJiffies();
    const f1 = process.cpuUsage(f0);
    const s = feed ? { ...feed.stats, times: [...feed.stats.times].sort((a, b) => a - b) } : null;
    const rate = state.cameraOpen ? await previewRate(preview.layer) : null;
    await feed?.stop();
    const total = h1.total - h0.total;
    const sample = {
      rep,
      state: state.name,
      qemuPctOfOneCore: round1(((q1 - q0) / TICKS / wall) * 100),
      hostBusyPctOfAllCores: round1(((h1.busy - h0.busy) / total) * 100),
      hostStealPct: round1(((h1.steal - h0.steal) / total) * 100),
      feederPctOfOneCore: round1(((f1.user + f1.system) / 1e6 / wall) * 100),
      qemuRssMb: rssMb(qemu.pid),
      reloadsPerSecond: s ? round1(s.ok / wall) : 0,
      reloadsBad: s?.bad ?? 0,
      skippedBusy: s?.skipped ?? 0,
      rpcMsMean: s?.times.length
        ? round1(s.times.reduce((a, b) => a + b, 0) / s.times.length)
        : null,
      rpcMsP95: s?.times.length ? round1(s.times[Math.floor(s.times.length * 0.95)]) : null,
      previewFps: rate?.fps ?? null,
      loadavg: await loadAvg(),
      cameraStillOpen: cameraIsOpen(await activeCameraClients()),
    };
    if (feed?.badSamples.length) record(`badReloads:${state.name}:${rep}`, feed.badSamples);
    samples.push(sample);
    console.log(`[bench] ${JSON.stringify(sample)}`);
    writeFileSync(join(OUT, "samples.json"), JSON.stringify(samples, null, 2));
  };

  for (let rep = 1; rep <= REPS; rep++) {
    // Closed states first (camera app stopped), then open states, each in a new order.
    if (!(await closeCamera())) fail(`rep ${rep}: camera did not close`);
    await sleep(3000);
    for (const state of rep % 2 ? CLOSED_STATES : [...CLOSED_STATES].reverse())
      await measure(state, rep);
    if (!(await openCamera())) {
      fail(`rep ${rep}: camera did not reopen`);
      continue;
    }
    await sleep(3000);
    for (const state of shuffled(OPEN_STATES, rep)) {
      if (!cameraIsOpen(await activeCameraClients()) && !(await openCamera())) {
        fail(`rep ${rep}: camera closed before ${state.name}`);
        continue;
      }
      await measure(state, rep);
    }
  }

  // Summary: median (min-max) per state, and the median of the per-rep difference
  // from the open-still (or closed-idle) sample of the same repetition.
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length
      ? s.length % 2
        ? s[(s.length - 1) / 2]
        : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
      : NaN;
  };
  const rows: string[] = [
    "| State | qemu % of 1 core, median (min-max) | Δ qemu vs baseline, median | Host busy % of all cores | Steal % | Feeder % | Reloads/s | RPC mean / p95 ms | Preview fps | Bad / skipped |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const summary: Record<string, unknown> = {};
  for (const state of [...CLOSED_STATES, ...OPEN_STATES]) {
    const xs = samples.filter((s) => s.state === state.name);
    if (!xs.length) continue;
    const num = (key: string) =>
      xs.map((s) => s[key]).filter((v): v is number => typeof v === "number");
    const base = state.cameraOpen ? "open-still" : "closed-idle";
    const deltas = xs.flatMap((s) => {
      const b = samples.find((t) => t.state === base && t.rep === s.rep);
      return b ? [(s.qemuPctOfOneCore as number) - (b.qemuPctOfOneCore as number)] : [];
    });
    const q = num("qemuPctOfOneCore");
    const entry = {
      n: xs.length,
      qemuMedian: median(q),
      qemuMin: Math.min(...q),
      qemuMax: Math.max(...q),
      deltaVsBaselineMedian: round1(median(deltas)),
      hostBusyMedian: median(num("hostBusyPctOfAllCores")),
      stealMedian: median(num("hostStealPct")),
      feederMedian: median(num("feederPctOfOneCore")),
      reloadsPerSecondMedian: median(num("reloadsPerSecond")),
      rpcMeanMedian: median(num("rpcMsMean")),
      rpcP95Median: median(num("rpcMsP95")),
      previewFpsMedian: median(num("previewFps")),
      bad: num("reloadsBad").reduce((a, b) => a + b, 0),
      skipped: num("skippedBusy").reduce((a, b) => a + b, 0),
    };
    summary[state.name] = entry;
    const f = (n: number) => (Number.isFinite(n) ? String(round1(n)) : "-");
    rows.push(
      `| ${state.name} | ${f(entry.qemuMedian)} (${f(entry.qemuMin)}-${f(entry.qemuMax)}) | ${state.name === base ? "-" : f(entry.deltaVsBaselineMedian)} | ${f(entry.hostBusyMedian)} | ${f(entry.stealMedian)} | ${f(entry.feederMedian)} | ${f(entry.reloadsPerSecondMedian)} | ${f(entry.rpcMeanMedian)} / ${f(entry.rpcP95Median)} | ${f(entry.previewFpsMedian)} | ${entry.bad} / ${entry.skipped} |`,
    );
  }
  record("summary", summary);
  writeFileSync(join(OUT, "summary.md"), `${rows.join("\n")}\n`);
  console.log(`[bench] summary table\n${rows.join("\n")}`);
}

try {
  await main();
} catch (error) {
  fail(`bench error: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  // Casts: tsc narrows these module variables to null after top-level await.
  (session as http2.ClientHttp2Session | null)?.close();
  await run("adb", ["-s", SERIAL, "emu", "kill"]);
  await sleep(3000);
  const child = emulator as ChildProcess | null;
  if (child?.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
  record("finishedAt", new Date().toISOString());
  console.log(`[bench] ${failures.length ? `${failures.length} failure(s)` : "done"}`);
  process.exit(failures.length ? 1 : 0);
}
