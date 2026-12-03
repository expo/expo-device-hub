import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { FLAGS, RecordReader, rotationCommand, settingsCommand } from "../src/protocol.mjs";

const socketPath = process.env.EXPO_EMULATOR_CAPTURE_TEST_SOCKET;
if (process.platform !== "darwin" || process.arch !== "arm64" || !socketPath?.startsWith("/"))
  throw new Error(
    "Use a raw Apple-silicon Mac and EXPO_EMULATOR_CAPTURE_TEST_SOCKET for a dedicated preloaded test emulator.",
  );
const run = promisify(execFile);
await run("ffmpeg", ["-version"]);
await run("ffprobe", ["-version"]);
const directory = await mkdtemp(join(tmpdir(), "capture-local-"));

async function sample(maxSize, rotation = 0, rejectSecond = false) {
  const socket = createConnection(socketPath);
  let second;
  const chunks = [];
  let configured;
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("No decodable capture within 15s")),
        15_000,
      );
      const reader = new RecordReader((record) => {
        if (record.flags === FLAGS.replaced)
          return reject(new Error("Test agent is already owned by another consumer"));
        if (record.flags === FLAGS.hello) {
          assert.ok(JSON.parse(record.payload).gpuAvailable, "Expected host GPU availability");
          socket.write(
            Buffer.concat([rotationCommand(rotation), settingsCommand({ maxSize, fps: 30 })]),
          );
        }
        if (record.flags === FLAGS.configured) {
          configured = record;
          assert.equal(JSON.parse(record.payload).framePath, "gpu");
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
    if (rejectSecond) {
      second = createConnection(socketPath);
      second.resume(); // Consume the rejection record so Node can observe the peer close.
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Second consumer was not rejected")),
          2_000,
        );
        second.once("error", reject);
        second.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      assert.equal(socket.destroyed, false, "Owner was disconnected by second consumer");
    }
    const path = join(directory, "frame-" + maxSize + "-" + rotation + ".h264");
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
    if (maxSize) assert.equal(Math.max(stream.width, stream.height), maxSize);
    await run("ffmpeg", ["-v", "error", "-i", path, "-f", "null", "-"]);
    return stream;
  } finally {
    second?.destroy();
    socket.destroy();
  }
}

try {
  const native = await sample(0, 0, true);
  await sample(1280);
  const rotated = await sample(0, 1);
  assert.equal(rotated.width, native.height);
  assert.equal(rotated.height, native.width);
  await sample(1280, 2);
  await sample(1280, 3);
  console.log(
    "Real emulator GPU capture, decoded sizes/rotations, reconnect and ownership passed.",
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
