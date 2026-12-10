#!/usr/bin/env node
// expo-emulator-capture: launch an Android Emulator with the capture agent
// preloaded, or record its capture socket to an H.264 file.
import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  canvasCommand,
  FLAGS,
  KEY_FRAME_COMMAND,
  RecordReader,
  ROLE_PROTOCOL,
  roleCommand,
  ROLES,
  ROTATION_PROTOCOL,
  rotationCommand,
  settingsCommand,
} from "./protocol.mjs";
import { agentLibraryPath, defaultSocketPath, preloadVariable } from "./paths.mjs";

const USAGE = `Usage:
  expo-emulator-capture launch [--socket <path>] [--log <path>] [--emulator <path>] -- <emulator args>
  expo-emulator-capture record --socket <path> --output <file.h264> [--seconds 10]
                               [--fps 60] [--max-size 0] [--bit-rate 12000000]
                               [--rotation 0] [--role stream|recording]
                               [--canvas <width>x<height>]
  expo-emulator-capture socket-path --port <console port>

launch starts the emulator with the capture agent preloaded. Pass -port to the
emulator, or --socket, so the socket path is known. On macOS, use -gpu host for
the GPU frame path; software renderers use CPU readback. On Linux, every renderer
uses CPU readback, -gpu lavapipe is the tested one, and the agent encodes with the
system's x264 build 165 (Ubuntu 26.04: sudo apt install libx264-165).
On NVIDIA Linux hosts, EXPO_EMULATOR_CAPTURE_BACKEND=nvidia selects the CUDA/NVENC
agent instead. Pass -gpu host -feature -Vulkan to the emulator in that mode.

record takes the stream role by default. --role recording takes the recording role,
which another program's stream does not replace: the panel orientation, keyframes at
least once a second, and each frame placed on --canvas (default: the first frame's
size, capped by --max-size).`;

function fail(message) {
  console.error(`[expo-emulator-capture] ${message}`);
  process.exit(1);
}

function requireSupportedHost() {
  const supported =
    (process.platform === "darwin" && process.arch === "arm64") ||
    (process.platform === "linux" && process.arch === "x64");
  if (!supported)
    fail("capture requires macOS on Apple silicon (darwin-arm64) or Linux x86-64 (linux-x64).");
}

function emulatorBinary(explicit) {
  if (explicit) return explicit;
  const roots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), "Library/Android/sdk"),
    join(homedir(), "Android/Sdk"),
  ];
  for (const root of roots) {
    const candidate = root && join(root, "emulator", "emulator");
    if (candidate && existsSync(candidate)) return candidate;
  }
  fail("cannot find the Android Emulator; set ANDROID_HOME or pass --emulator.");
}

function launch(argv) {
  requireSupportedHost();
  const separator = argv.indexOf("--");
  const own = separator < 0 ? argv : argv.slice(0, separator);
  const emulatorArgs = separator < 0 ? [] : argv.slice(separator + 1);
  const { values } = parseArgs({
    args: own,
    options: { socket: { type: "string" }, log: { type: "string" }, emulator: { type: "string" } },
  });
  const portIndex = emulatorArgs.indexOf("-port");
  const port = portIndex >= 0 ? Number(emulatorArgs[portIndex + 1]) : null;
  const socket = values.socket ?? (port ? defaultSocketPath(`emulator-${port}`) : null);
  if (!socket) fail("pass -port to the emulator or --socket so the capture socket path is known.");
  let library;
  try {
    library = agentLibraryPath();
  } catch (error) {
    fail(error.message);
  }
  if (process.platform === "linux" && /[:\s]/.test(library))
    fail(
      `Linux capture library path contains an LD_PRELOAD separator: ${library}. Move it to a path without whitespace or colons.`,
    );
  if (!existsSync(library))
    fail(`agent library missing at ${library}; run the package build first.`);
  // Spawn the emulator directly: on macOS, a shell or another SIP-protected
  // binary in between strips DYLD_* variables, and the agent would not load.
  const child = spawn(emulatorBinary(values.emulator), emulatorArgs, {
    stdio: "inherit",
    env: {
      ...process.env,
      // A library the caller already preloads stays preloaded, after the agent.
      [preloadVariable()]: [library, process.env[preloadVariable()]].filter(Boolean).join(":"),
      EXPO_EMULATOR_CAPTURE_SOCKET: socket,
      ...(values.log ? { EXPO_EMULATOR_CAPTURE_LOG: values.log } : {}),
    },
  });
  console.error(`[expo-emulator-capture] capture socket: ${socket}`);
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => {
      if (child.exitCode === null) child.kill(signal);
    });
  child.on("error", (error) => fail(error.message));
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
  });
}

function integer(name, text, fallback) {
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!Number.isInteger(value)) fail(`--${name} must be an integer`);
  return value;
}

function record(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      socket: { type: "string" },
      output: { type: "string" },
      seconds: { type: "string" },
      fps: { type: "string" },
      "max-size": { type: "string" },
      "bit-rate": { type: "string" },
      rotation: { type: "string" },
      role: { type: "string" },
      canvas: { type: "string" },
    },
  });
  if (!values.socket || !values.output) fail("record needs --socket and --output");
  // Android's display rotation (0 to 3); the agent turns the picture upright.
  const rotation = integer("rotation", values.rotation, 0);
  if (rotation < 0 || rotation > 3) fail("--rotation must be 0, 1, 2 or 3");
  const role = values.role ?? "stream";
  if (!(role in ROLES)) fail("--role must be stream or recording");
  let canvas = null;
  if (values.canvas !== undefined) {
    const match = /^(\d+)x(\d+)$/.exec(values.canvas);
    if (!match || role !== "recording")
      fail("--canvas needs --role recording and <width>x<height>");
    try {
      canvas = canvasCommand({ width: Number(match[1]), height: Number(match[2]) });
    } catch (error) {
      fail(error.message);
    }
  }
  if (role === "recording" && rotation !== 0)
    fail("--role recording requires --rotation 0; recordings keep the panel orientation");
  const seconds = Number(values.seconds ?? 10);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2_147_483_647)
    fail("--seconds must be positive and within the timer range");
  const settings = {
    fps: integer("fps", values.fps, 60),
    maxSize: integer("max-size", values["max-size"], 0),
    bitRate: integer("bit-rate", values["bit-rate"], 12_000_000),
  };
  const command = settingsCommand(settings);
  // @ref LLP 0031#socket-protocol — failed startup must preserve an existing recording
  let output = null;
  const stats = { frames: 0, keyFrames: 0, bytes: 0, resizes: 0, firstPts: null, lastPts: null };
  const socket = createConnection(values.socket);
  let finishing = false;
  const reader = new RecordReader((entry) => {
    if (entry.flags === FLAGS.hello) {
      console.log(`hello: native ${entry.width}x${entry.height}@${entry.fps} ${entry.payload}`);
      const details = JSON.parse(entry.payload.toString());
      if (typeof details.encoderError === "string") fail(details.encoderError);
      // 'R' before 'S': the agent starts streaming on 'S', so the first session is
      // already upright.
      if (rotation !== 0) {
        if ((details.protocol ?? 1) < ROTATION_PROTOCOL)
          fail("this capture agent cannot turn the picture; rebuild it");
        socket.write(rotationCommand(rotation));
      }
      if (role === "recording") {
        if ((details.protocol ?? 1) < ROLE_PROTOCOL)
          fail("this capture agent has no recording role; rebuild it");
        socket.write(roleCommand(role));
        if (canvas) socket.write(canvas);
      }
      socket.write(command);
    } else if (entry.flags === FLAGS.replaced) {
      fail("capture is unavailable: every consumer slot is in use");
    } else if (entry.flags === FLAGS.resized) {
      stats.resizes++;
      console.log(`resized: native ${entry.width}x${entry.height}`);
    } else if (entry.flags === FLAGS.configured) {
      const details = JSON.parse(entry.payload.toString());
      if (typeof details.encoderError === "string" && details.encoderError)
        fail(details.encoderError);
      console.log(
        `configured: stream ${entry.width}x${entry.height}@${entry.fps} ${entry.payload}`,
      );
    } else if (entry.flags === FLAGS.frame || entry.flags === FLAGS.keyFrame) {
      stats.frames++;
      if (entry.flags === FLAGS.keyFrame) stats.keyFrames++;
      stats.bytes += entry.payload.length;
      stats.firstPts ??= entry.pts;
      stats.lastPts = entry.pts;
      if (output === null) {
        output = createWriteStream(values.output);
        output.on("error", (error) => fail(`recording output: ${error.message}`));
        output.on("drain", () => socket.resume());
      }
      // A slow disk must backpressure the socket instead of growing the Node write queue.
      if (!output.write(entry.payload)) socket.pause();
    } else {
      throw new Error(`unknown record flags ${entry.flags}`);
    }
  });
  socket.on("data", (chunk) => {
    if (finishing) return;
    try {
      reader.push(chunk);
    } catch (error) {
      fail(error.message);
    }
  });
  socket.on("error", (error) => fail(`capture socket: ${error.message}`));
  socket.on("end", () => {
    if (!finishing) fail("capture socket closed before recording finished");
  });
  const keyTimer = setInterval(() => socket.write(KEY_FRAME_COMMAND), 5000);
  setTimeout(() => {
    finishing = true;
    clearInterval(keyTimer);
    socket.destroy();
    if (output === null) fail("capture produced no video frames");
    output.end(() => {
      if (!stats.frames) fail("capture produced no video frames");
      const spanUs = stats.lastPts !== null ? Number(stats.lastPts - stats.firstPts) : 0;
      const fps = spanUs > 0 ? ((stats.frames - 1) * 1e6) / spanUs : 0;
      console.log(
        JSON.stringify({
          ...stats,
          firstPts: undefined,
          lastPts: undefined,
          measuredFps: +fps.toFixed(2),
        }),
      );
    });
  }, seconds * 1000);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "launch") launch(rest);
else if (command === "record") record(rest);
else if (command === "socket-path") {
  const { values } = parseArgs({ args: rest, options: { port: { type: "string" } } });
  if (!values.port) fail("socket-path needs --port");
  console.log(defaultSocketPath(`emulator-${values.port}`));
} else {
  console.log(USAGE);
  process.exitCode = command === undefined || command === "--help" ? 0 : 1;
}
