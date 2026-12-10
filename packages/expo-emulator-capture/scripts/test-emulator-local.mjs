import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  FLAGS,
  MULTI_CONSUMER_PROTOCOL,
  RecordReader,
  roleCommand,
  rotationCommand,
  settingsCommand,
} from "../src/protocol.mjs";

const socketPath = process.env.EXPO_EMULATOR_CAPTURE_TEST_SOCKET;
if (process.platform !== "darwin" || process.arch !== "arm64" || !socketPath?.startsWith("/"))
  throw new Error(
    "Use a raw Apple-silicon Mac and EXPO_EMULATOR_CAPTURE_TEST_SOCKET for a dedicated preloaded test emulator.",
  );
const run = promisify(execFile);
await run("ffmpeg", ["-version"]);
await run("ffprobe", ["-version"]);
const directory = await mkdtemp(join(tmpdir(), "capture-local-"));
// The GPU path by default. An emulator whose renderer lacks the GPU symbols, such as a release
// newer than the tested ones, can still test everything else with EXPECT_FRAME_PATH=cpu.
const framePath = process.env.EXPO_EMULATOR_CAPTURE_TEST_EXPECT_FRAME_PATH ?? "gpu";
let files = 0;

/**
 * Connects one consumer and resolves once it has a configured record and an IDR. The socket
 * stays open until `close()`, so several consumers can run at the same time.
 */
function consume({ maxSize = 0, rotation = 0, role = "stream" }) {
  const socket = createConnection(socketPath);
  const chunks = [];
  let hello;
  let configured;
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("No decodable capture within 15s")), 15_000);
    const reader = new RecordReader((record) => {
      if (record.flags === FLAGS.replaced) {
        clearTimeout(timeout);
        return reject(
          Object.assign(new Error("The agent refused the consumer"), { refused: true }),
        );
      }
      if (record.flags === FLAGS.hello) {
        hello = JSON.parse(record.payload);
        if (framePath === "gpu") assert.ok(hello.gpuAvailable, "Expected host GPU availability");
        socket.write(
          Buffer.concat([
            roleCommand(role),
            rotationCommand(rotation),
            settingsCommand({ maxSize, fps: 30 }),
          ]),
        );
      }
      if (record.flags === FLAGS.configured) {
        configured = record;
        const details = JSON.parse(record.payload);
        assert.equal(details.framePath, framePath);
        assert.equal(details.role, role);
      }
      if (record.flags <= FLAGS.keyFrame) chunks.push(record.payload);
      if (record.flags === FLAGS.keyFrame && configured) {
        clearTimeout(timeout);
        resolve();
      }
    });
    socket.on("data", (chunk) => {
      try {
        reader.push(chunk);
      } catch (error) {
        reject(error);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => {
      clearTimeout(timeout);
      reject(new Error("Capture closed before readiness"));
    });
  });
  return {
    socket,
    ready,
    get hello() {
      return hello;
    },
    /** Decodes what arrived so far and checks it against the configured size. */
    async decode() {
      const path = join(directory, "frames-" + files++ + ".h264");
      await writeFile(path, Buffer.concat(chunks));
      const { stdout } = await run("ffprobe", [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height",
        "-of",
        "json",
        path,
      ]);
      const stream = JSON.parse(stdout).streams[0];
      assert.equal(stream.width, configured.width);
      assert.equal(stream.height, configured.height);
      if (maxSize && role === "stream")
        assert.equal(Math.max(stream.width, stream.height), maxSize);
      await run("ffmpeg", ["-v", "error", "-i", path, "-f", "null", "-"]);
      return stream;
    },
    close: () => socket.destroy(),
  };
}

async function sample(maxSize, rotation = 0) {
  const consumer = consume({ maxSize, rotation });
  try {
    await consumer.ready;
    return await consumer.decode();
  } finally {
    consumer.close();
  }
}

/**
 * Two Hubs that each stream and record: four consumers with their own settings at once. A fifth
 * consumer is refused without touching the others, and a freed slot takes a new consumer.
 */
async function fanOut() {
  const consumers = [
    consume({ maxSize: 0 }),
    consume({ maxSize: 1280, rotation: 1 }),
    consume({ role: "recording" }),
    consume({ maxSize: 720, role: "recording" }),
  ];
  try {
    await Promise.all(consumers.map((consumer) => consumer.ready));
    const limit = consumers[0].hello.maxConsumers;
    assert.ok(consumers[0].hello.protocol >= MULTI_CONSUMER_PROTOCOL, "Expected protocol 4");
    assert.equal(limit, consumers.length, "The test fills every consumer slot");
    // Let every encoder run side by side for a while before decoding each stream.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const sizes = await Promise.all(consumers.map((consumer) => consumer.decode()));
    assert.equal(sizes[1].width, 1280, "The rotated stream has its own size");

    const extra = consume({ maxSize: 640 });
    await assert.rejects(extra.ready, (error) => error.refused === true);
    for (const consumer of consumers)
      assert.equal(consumer.socket.destroyed, false, "A refused consumer closed another one");

    consumers[0].close();
    const next = consume({ maxSize: 640 });
    consumers.push(next);
    await next.ready;
    await next.decode();
  } finally {
    for (const consumer of consumers) consumer.close();
  }
}

try {
  const native = await sample(0);
  await sample(1280);
  const rotated = await sample(0, 1);
  assert.equal(rotated.width, native.height);
  assert.equal(rotated.height, native.width);
  await sample(1280, 2);
  await sample(1280, 3);
  await fanOut();
  console.log(
    `Real emulator ${framePath.toUpperCase()} capture, decoded sizes/rotations, reconnect and consumer slots passed.`,
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
