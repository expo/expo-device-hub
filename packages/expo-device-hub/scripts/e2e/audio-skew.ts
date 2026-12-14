/**
 * LLP 0032 version-skew E2E: the browser always offers a recvonly audio m-line. Against a
 * serve-sim or serve-emu that does not send audio, video must still play and the browser
 * must never report a device audio track.
 *
 *   HUB_E2E_UDID=<owned booted simulator> HUB_E2E_EMULATOR_SERIAL=<owned booted emulator> \
 *     bun run --filter expo-device-hub test:e2e:audio-skew
 *
 * Set one or both. The suite never selects, boots or shuts down a device.
 *
 * It runs the serve-sim and serve-emu of this checkout, so it is a check for the time before
 * they send audio, and it fails on purpose once they do: from then on, run it against a build
 * from before the audio layers. The frozen old answers in the `webrtc-audio-negotiation` unit
 * tests keep the old servers covered in CI.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { openBrowser } from "./browser-driver";

type Target = { platform: "ios" | "android"; id: string };
export type SkewResult = {
  offer: string;
  answer: string;
  answerAcceptsAudio: boolean;
  connectionState: string | null;
  framesDecoded: number;
  audioPackets: number;
  audioTrackShown: boolean;
  controlShown: boolean;
  videoMuted: boolean | null;
  errors: string[];
};

const repo = resolve(import.meta.dir, "../../../..");
const serveSimCli = join(repo, "packages/serve-sim/packages/serve-sim/dist/serve-sim.js");
const serveEmuCli = join(repo, "packages/serve-emu/packages/serve-emu/src/cli.ts");

/** The checks this suite makes on one result; empty when it passed. */
export function skewFailures(result: SkewResult): string[] {
  const failures: string[] = [];
  const videoAt = result.offer.indexOf("m=video");
  const audioAt = result.offer.indexOf("m=audio");
  if (videoAt < 0 || audioAt <= videoAt) failures.push("offer must have m=video before m=audio");
  const audioSection = audioAt < 0 ? "" : result.offer.slice(audioAt).split(/\r?\nm=/)[0]!;
  if (!/^a=recvonly\r?$/m.test(audioSection)) failures.push("audio m-line must be recvonly");
  if (result.connectionState !== "connected") failures.push("peer must connect");
  if (result.framesDecoded <= 0) failures.push("video must decode frames");
  if (result.videoMuted !== true) failures.push("video element must stay muted");
  if (result.answerAcceptsAudio)
    failures.push("this server sends audio; run the suite against a server without audio");
  if (result.audioTrackShown) failures.push("no device audio track may be reported");
  if (result.controlShown) failures.push("no audio control may show");
  if (result.errors.length) failures.push(`page errors: ${result.errors.join("; ")}`);
  return failures;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Port reservation failed");
  await new Promise<void>((done) => server.close(() => done()));
  return address.port;
}

const serveSimStateDir = (artifacts: string) => join(artifacts, "serve-sim-state");

/**
 * serve-sim stops with its own `--kill`, then SIGINT, and never with SIGKILL: a SIGKILL can
 * leave its capability loader in the simulator. serve-emu gets SIGINT, then SIGKILL.
 */
async function stop(child: ChildProcess, target: Target, artifacts: string) {
  const running = () => !!child.pid && child.exitCode === null && child.signalCode === null;
  if (!running()) return;
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  if (target.platform === "ios") {
    try {
      execFileSync("node", [serveSimCli, "--kill", target.id], {
        env: { ...process.env, SERVE_SIM_STATE_DIR: serveSimStateDir(artifacts) },
        stdio: "ignore",
        timeout: 30_000,
      });
    } catch {}
    await Promise.race([exited, pause(6_000)]);
  }
  if (running()) child.kill("SIGINT");
  await Promise.race([exited, pause(6_000)]);
  if (!running()) return;
  if (target.platform === "ios")
    throw new Error(`serve-sim (pid ${child.pid}) did not stop; run serve-sim --kill ${target.id}`);
  child.kill("SIGKILL");
  await exited;
}

function checkBooted(target: Target) {
  if (target.platform === "ios") {
    const booted = JSON.parse(
      execFileSync("xcrun", ["simctl", "list", "devices", "booted", "-j"], { encoding: "utf8" }),
    ) as { devices: Record<string, Array<{ udid: string }>> };
    if (
      !Object.values(booted.devices)
        .flat()
        .some((device) => device.udid === target.id)
    )
      throw new Error(`HUB_E2E_UDID ${target.id} is not booted`);
  } else {
    const state = execFileSync("adb", ["-s", target.id, "get-state"], { encoding: "utf8" });
    if (state.trim() !== "device") throw new Error(`${target.id} is not an online adb device`);
  }
}

async function startBackend(target: Target, port: number, artifacts: string) {
  const log = join(artifacts, `${target.platform}-backend.log`);
  const output = createWriteStream(log);
  // Its own serve-sim state, so other serve-sim sessions on this Mac are not touched.
  const stateDir = serveSimStateDir(artifacts);
  if (target.platform === "ios") await mkdir(stateDir);
  const child =
    target.platform === "ios"
      ? spawn("node", [serveSimCli, target.id, "--port", String(port), "--transport", "webrtc"], {
          env: { ...process.env, SERVE_SIM_STATE_DIR: stateDir },
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(
          "bun",
          [serveEmuCli, "-s", target.id, "--port", String(port), "--transport", "webrtc"],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
  child.stdout?.pipe(output);
  child.stderr?.pipe(output);
  const backend = `http://127.0.0.1:${port}`;
  const ready = target.platform === "ios" ? `${backend}/api` : `${backend}/health`;
  const started = Date.now();
  while (Date.now() - started < 60_000) {
    if (child.exitCode !== null) throw new Error(`Backend exited; see ${log}`);
    try {
      const response = await fetch(ready, { signal: AbortSignal.timeout(1_000) });
      if (target.platform === "android" && response.ok) return { child, backend };
      if (target.platform === "ios") {
        const config = (await response.json()) as { device?: string };
        if (config.device === target.id) return { child, backend };
      }
    } catch {}
    await pause(250);
  }
  await stop(child, target, artifacts);
  throw new Error(`Backend did not start; see ${log}`);
}

/** Serves the page and forwards /backend/* to the device server, without an Origin header. */
function startPageServer(assets: string, backend: string) {
  let settle!: (result: SkewResult) => void;
  const result = new Promise<SkewResult>((done) => (settle = done));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/result" && request.method === "POST") {
        settle((await request.json()) as SkewResult);
        return new Response(null, { status: 204 });
      }
      if (url.pathname.startsWith("/backend/")) {
        const headers = new Headers(request.headers);
        headers.delete("origin");
        headers.delete("host");
        return fetch(backend + url.pathname.slice("/backend".length) + url.search, {
          method: request.method,
          headers,
          body: request.method === "GET" ? undefined : await request.arrayBuffer(),
        });
      }
      if (url.pathname === "/audio-skew-page.js")
        return new Response(Bun.file(join(assets, "audio-skew-page.js")), {
          headers: { "content-type": "text/javascript" },
        });
      return new Response(
        '<!doctype html><div id="root"></div><script type="module" src="/audio-skew-page.js"></script>',
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  return { server, result };
}

async function runTarget(target: Target, artifacts: string): Promise<SkewResult> {
  checkBooted(target);
  const { child, backend } = await startBackend(target, await freePort(), artifacts);
  const { server, result } = startPageServer(artifacts, backend);
  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
  try {
    const device = target.platform === "ios" ? `/helper/${encodeURIComponent(target.id)}` : "";
    const url = `http://127.0.0.1:${server.port}/?platform=${target.platform}&device=${encodeURIComponent(device)}`;
    browser = await openBrowser(url, join(artifacts, target.platform));
    return await Promise.race([
      result,
      pause(60_000).then(() => {
        throw new Error("The page did not report a result in 60 s");
      }),
    ]);
  } finally {
    await browser?.close();
    await server.stop(true);
    await stop(child, target, artifacts);
  }
}

if (import.meta.main) {
  const targets: Target[] = [];
  if (process.env.HUB_E2E_UDID) targets.push({ platform: "ios", id: process.env.HUB_E2E_UDID });
  if (process.env.HUB_E2E_EMULATOR_SERIAL)
    targets.push({ platform: "android", id: process.env.HUB_E2E_EMULATOR_SERIAL });
  if (!targets.length)
    throw new Error("Set HUB_E2E_UDID and/or HUB_E2E_EMULATOR_SERIAL to a device you booted.");
  if (targets.some((target) => target.platform === "ios")) await access(serveSimCli);

  const artifacts = await mkdtemp(join(tmpdir(), "hub-audio-skew-e2e-"));
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "audio-skew-page.tsx")],
    outdir: artifacts,
    target: "browser",
    format: "esm",
    naming: "[name].[ext]",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!build.success) throw new Error(build.logs.map(String).join("\n"));

  let failed = false;
  for (const target of targets) {
    try {
      const result = await runTarget(target, artifacts);
      await writeFile(
        join(artifacts, `${target.platform}-result.json`),
        JSON.stringify(result, null, 2),
      );
      const failures = skewFailures(result);
      failed ||= failures.length > 0;
      const { offer: _offer, answer: _answer, ...summary } = result;
      console.log(JSON.stringify({ platform: target.platform, failures, ...summary }));
    } catch (error) {
      failed = true;
      console.error(`${target.platform}: ${String(error)}`);
    }
  }
  console.log(`E2E evidence: ${artifacts}`);
  process.exit(failed ? 1 : 0);
}
