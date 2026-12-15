import { describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type nodeDataChannel from "node-datachannel";
import {
  buildToneDex,
  E2E_SERIAL,
  playTone,
  prepareAudioDevice,
  tapCenter,
} from "./fixtures/android-device.ts";
import { dominantFrequency, stereoChannel, windowPeaks } from "./fixtures/audio.ts";
import { decodeOggOpus, oggOpusFile } from "./fixtures/opus.ts";

const ndc = createRequire(import.meta.url)("node-datachannel") as typeof nodeDataChannel;
const PACKAGE_DIR = join(import.meta.dir, "..");
const WINDOW_SAMPLES = 4_800; // 100 ms at 48 kHz
const VIDEO_PT = 102;
const OPUS_PT = 111;

type RtpPacket = { payloadType: number; sequence: number; timestamp: number; payload: Buffer };

function parseRtp(message: Buffer): RtpPacket | null {
  if (message.length < 12 || message[0]! >> 6 !== 2) return null;
  const payloadType = message[1]! & 0x7f;
  if (payloadType >= 72 && payloadType <= 76) return null; // RTCP
  let offset = 12 + (message[0]! & 0x0f) * 4;
  if (message[0]! & 0x10) offset += 4 + message.readUInt16BE(offset + 2) * 4;
  let end = message.length;
  if (message[0]! & 0x20) end -= message[end - 1]!;
  return {
    payloadType,
    sequence: message.readUInt16BE(2),
    timestamp: message.readUInt32BE(4),
    payload: message.subarray(offset, end),
  };
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = server.port!;
  await server.stop(true);
  return port;
}

type RunningServer = { url: string; process: ChildProcess; output: () => string };

async function startServeEmu(serial: string, env: Record<string, string> = {}) {
  const port = await freePort();
  let output = "";
  const child = spawn(
    process.execPath,
    ["src/cli.ts", "-p", String(port), "-s", serial, "--transport", "webrtc"],
    { cwd: PACKAGE_DIR, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`serve-emu exited: ${output}`);
    try {
      const health = (await (await fetch(`${url}/health`)).json()) as { status?: string };
      if (health.status === "streaming") return { url, process: child, output: () => output };
    } catch {}
    await Bun.sleep(500);
  }
  child.kill("SIGTERM");
  throw new Error(`serve-emu did not start streaming: ${output}`);
}

async function stopServeEmu(server: RunningServer): Promise<void> {
  if (server.process.exitCode !== null) return;
  const exited = new Promise((resolve) => server.process.once("exit", resolve));
  server.process.kill("SIGTERM");
  await Promise.race([exited, Bun.sleep(10_000)]);
  if (server.process.exitCode === null) server.process.kill("SIGKILL");
}

/** A test peer that offers recvonly H.264 video, then recvonly Opus audio, as the browser does. */
async function connectTestPeer(serverUrl: string) {
  const pc = new ndc.PeerConnection("audio-e2e", { iceServers: [] });
  const video = new ndc.Video("0", "RecvOnly");
  video.addH264Codec(
    VIDEO_PT,
    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
  );
  const audio = new ndc.Audio("1", "RecvOnly");
  // Chrome's Opus fmtp, with the stereo=1 that the browser layer adds (LLP 0032).
  audio.addOpusCodec(OPUS_PT, "minptime=10;useinbandfec=1;stereo=1");
  const videoTrack = pc.addTrack(video);
  const audioTrack = pc.addTrack(audio);
  const received = { video: [] as RtpPacket[], audio: [] as RtpPacket[] };
  videoTrack.onMessage((message) => {
    const packet = parseRtp(Buffer.from(message as Buffer));
    if (packet?.payloadType === VIDEO_PT) received.video.push(packet);
  });
  audioTrack.onMessage((message) => {
    const packet = parseRtp(Buffer.from(message as Buffer));
    if (packet?.payloadType === OPUS_PT) received.audio.push(packet);
  });
  const gathered = new Promise<void>((resolve) =>
    pc.onGatheringStateChange((state) => state === "complete" && resolve()),
  );
  pc.setLocalDescription();
  await Promise.race([gathered, Bun.sleep(5_000)]);
  const sessionId = crypto.randomUUID();
  const response = await fetch(`${serverUrl}/webrtc/offer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "offer", sdp: pc.localDescription()!.sdp, sessionId }),
  });
  if (!response.ok) throw new Error(`offer failed: ${response.status} ${await response.text()}`);
  const answer = (await response.json()) as { type: string; sdp: string };
  pc.setRemoteDescription(answer.sdp, answer.type as "answer");
  // Keep the track objects reachable: a collected wrapper drops its callbacks.
  const tracks = [videoTrack, audioTrack];
  const close = async () => {
    for (const track of tracks) track.close();
    await fetch(`${serverUrl}/webrtc/close`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
    }).catch(() => {});
    pc.close();
  };
  return { answer, received, close };
}

function audioSection(sdp: string): string {
  return /m=audio [^]*?(?=\r?\nm=|$)/.exec(sdp)?.[0] ?? "";
}

// Needs a booted emulator (start it with -no-audio, as Device Hub does), adb, a JDK, the
// Android SDK build-tools, and ffmpeg with libopus. Set SERVE_EMU_AUDIO_E2E_SERIAL to its
// serial; the Android audio EAS workflow does. Without it this test is skipped.
describe.skipIf(!E2E_SERIAL)("WebRTC audio from a real serve-emu and emulator", () => {
  test("sends the device's audio as continuous Opus RTP next to the video", async () => {
    const serial = E2E_SERIAL!;
    const workDir = await mkdtemp(join(tmpdir(), "serve-emu-webrtc-audio-e2e-"));
    const server = await startServeEmu(serial);
    let peer: Awaited<ReturnType<typeof connectTestPeer>> | null = null;
    try {
      await prepareAudioDevice(serial, buildToneDex(workDir));
      await Bun.sleep(1_500);
      peer = await connectTestPeer(server.url);
      const audioLines = audioSection(peer.answer.sdp);
      expect(audioLines).toContain("a=sendonly");
      expect(audioLines).toMatch(/a=ssrc:\d+ cname:serve-emu/);
      expect(audioLines).toContain(
        `a=fmtp:${OPUS_PT} minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1`,
      );

      await Bun.sleep(1_500);
      await playTone(serial, 1_000, 1_500, 1_500); // 1 kHz left, 1.5 kHz right
      await Bun.sleep(1_000);
      await tapCenter(serial);
      await Bun.sleep(1_500);
      const { audio, video } = peer.received;
      await peer.close();
      peer = null;

      console.log(`webrtc audio e2e: ${audio.length} audio and ${video.length} video RTP packets`);
      expect(video.length).toBeGreaterThan(10);
      // One packet every 20 ms from when the track opened, also in silence.
      expect(audio.length).toBeGreaterThan(200);
      // 16-bit sequence numbers start at a random value and can wrap: compare modulo 2^16.
      const ordered = [...audio].sort((a, b) => ((a.sequence - b.sequence) << 16) >> 16);
      const steps = new Set(
        ordered.slice(1).map((p, i) => (p.timestamp - ordered[i]!.timestamp) >>> 0),
      );
      expect([...steps]).toEqual([960]);

      const stereo = decodeOggOpus(oggOpusFile(ordered.map((packet) => packet.payload)), 2);
      const [samples, right] = [stereoChannel(stereo, 0), stereoChannel(stereo, 1)];
      const peaks = windowPeaks(samples, WINDOW_SAMPLES);
      console.log(`webrtc audio e2e: 100 ms window peaks ${peaks.join(",")}`);
      const loudest = Math.max(...peaks);
      expect(loudest).toBeGreaterThan(1_000);
      const loud = peaks.flatMap((peak, index) => (peak > loudest / 2 ? [index] : []));
      expect(loud.length).toBeGreaterThanOrEqual(10);
      expect(loud.length).toBeLessThanOrEqual(17);
      expect(Math.max(...peaks.slice(0, 5))).toBeLessThan(100);
      const middle = (loud[Math.floor(loud.length / 2)]! - 1) * WINDOW_SAMPLES;
      expect(dominantFrequency(samples.subarray(middle, middle + 3 * WINDOW_SAMPLES))).toBe(1_000);
      expect(dominantFrequency(right.subarray(middle, middle + 3 * WINDOW_SAMPLES))).toBe(1_500);
      expect(Math.max(...peaks.slice(loud.at(-1)! + 5))).toBeGreaterThan(100);
    } finally {
      await peer?.close();
      await stopServeEmu(server);
      await rm(workDir, { recursive: true, force: true });
    }
  }, 180_000);

  test("answers audio inactive when the host cannot encode Opus, and video still arrives", async () => {
    const server = await startServeEmu(E2E_SERIAL!, {
      SERVE_EMU_FFMPEG: join(tmpdir(), "serve-emu-e2e-no-ffmpeg"),
    });
    let peer: Awaited<ReturnType<typeof connectTestPeer>> | null = null;
    try {
      peer = await connectTestPeer(server.url);
      const audioLines = audioSection(peer.answer.sdp);
      expect(audioLines).toContain("a=inactive");
      expect(audioLines).not.toContain("a=sendonly");
      expect(audioLines).not.toMatch(/a=ssrc:/);
      await Bun.sleep(3_000);
      expect(peer.received.video.length).toBeGreaterThan(10);
      expect(peer.received.audio).toHaveLength(0);
    } finally {
      await peer?.close();
      await stopServeEmu(server);
    }
  }, 180_000);
});
