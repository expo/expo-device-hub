import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

function wireRecord(flags, payload) {
  const header = Buffer.alloc(32);
  header.write("GPC1");
  header.writeUInt32BE(payload.length, 4);
  header.writeUInt32BE(flags, 16);
  header.writeUInt32BE(32, 20);
  header.writeUInt32BE(32, 24);
  header.writeUInt32BE(30, 28);
  return Buffer.concat([header, payload]);
}

function hello(details = { protocol: 2 }) {
  return wireRecord(2, Buffer.from(JSON.stringify(details)));
}

async function runRecord(args, onConnection, previous = null) {
  const directory = await mkdtemp(join(tmpdir(), "capture-cli-"));
  const path = join(directory, "agent.sock");
  const output = join(directory, "out.h264");
  if (previous !== null) await writeFile(output, previous);
  const connections = new Set();
  const server = createServer((socket) => {
    connections.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => connections.delete(socket));
    onConnection(socket);
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    const child = Bun.spawn(
      ["node", cli, "record", "--socket", path, "--output", output, ...args],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { status, stderr, output: await readFile(output).catch(() => null) };
  } finally {
    for (const socket of connections) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}

test.each(["0", "-1", "NaN", "Infinity", "1e20"])(
  "record rejects invalid seconds %s",
  async (value) => {
    const result = await runRecord([`--seconds=${value}`], () => {});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--seconds must be positive");
  },
);

test("record reports an output failure", async () => {
  const result = await runRecord(["--output", "/dev/null/out.h264"], (socket) => {
    socket.write(hello());
    socket.once("data", () => socket.write(wireRecord(1, Buffer.from([0, 0, 0, 1, 0x65]))));
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("recording output:");
});

test("record fails when the agent closes before the requested duration", async () => {
  const previous = Buffer.from("previous recording");
  const result = await runRecord(
    [],
    (socket) => {
      socket.write(hello());
      socket.once("data", () => socket.end());
    },
    previous,
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("closed before recording finished");
  expect(result.output).toEqual(previous);
});

test("record reports the agent's encoder failure", async () => {
  const previous = Buffer.from("previous recording");
  const result = await runRecord(
    [],
    (socket) => socket.write(hello({ encoderError: "install x264" })),
    previous,
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("install x264");
  expect(result.output).toEqual(previous);
});

test("record reports settings rejected after a successful hello", async () => {
  const result = await runRecord([], (socket) => {
    socket.write(hello());
    socket.once("data", () =>
      socket.write(
        wireRecord(
          3,
          Buffer.from(
            JSON.stringify({
              encoderError: "NVIDIA output width must be at least 146 pixels",
            }),
          ),
        ),
      ),
    );
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("output width must be at least 146");
});

test("record finishes a requested duration without an early-close error", async () => {
  const frame = Buffer.from([0, 0, 0, 1, 0x65, 0x88]);
  const result = await runRecord(
    ["--seconds", "0.2"],
    (socket) => {
      socket.write(hello());
      socket.once("data", () => socket.write(wireRecord(1, frame)));
    },
    Buffer.from("previous recording"),
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.output).toEqual(frame);
});

test("record fails instead of reporting an empty capture as successful", async () => {
  const previous = Buffer.from("previous recording");
  const result = await runRecord(["--seconds", "0.1"], (socket) => socket.write(hello()), previous);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("no video frames");
  expect(result.output).toEqual(previous);
});

for (const rotation of [1, 2, 3])
  test(`recording role rejects rotation ${rotation} before connecting`, async () => {
    let connected = false;
    const result = await runRecord(["--role", "recording", "--rotation", String(rotation)], () => {
      connected = true;
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("recordings keep the panel orientation");
    expect(connected).toBe(false);
  });
