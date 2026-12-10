import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modulePath = new URL("../emulator-capture.ts", import.meta.url).pathname;
const hint = "This emulator started without the capture agent.";
const disabled = "capture disabled: fixture renderer unavailable\n";

async function reason(directory: string): Promise<string> {
  // A separate process makes the real blocking-open regression bounded.
  const script = `import { emulatorCaptureMissingAgentReason } from ${JSON.stringify(modulePath)};
    console.log(emulatorCaptureMissingAgentReason({ problem: () => null,
      socketDirectory: ${JSON.stringify(directory)}, platform: "darwin",
      library: async () => "" }, "emulator-5554"));`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
  try {
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    return stdout;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

test("capture diagnostics read the bounded tail of a private regular log", async () => {
  const root = mkdtempSync(join(tmpdir(), "capture-log-"));
  try {
    writeFileSync(join(root, "emulator-5554.log"), "x".repeat(128 * 1024) + "\n" + disabled);
    expect(await reason(root)).toContain("fixture renderer unavailable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["fifo", "symlink", "directory", "shared-directory", "symlink-directory"])(
  "capture diagnostics ignore an untrusted %s without blocking",
  async (kind) => {
    const root = mkdtempSync(join(tmpdir(), "capture-log-"));
    try {
      const directory = join(root, "capture");
      mkdirSync(directory, { mode: 0o700 });
      const log = join(directory, "emulator-5554.log");
      if (kind === "fifo") execFileSync("mkfifo", [log]);
      else if (kind === "directory") mkdirSync(log);
      else if (kind === "symlink") {
        const target = join(root, "outside.log");
        writeFileSync(target, disabled);
        symlinkSync(target, log);
      } else {
        writeFileSync(log, disabled);
        if (kind === "shared-directory") chmodSync(directory, 0o777);
      }
      let selected = directory;
      if (kind === "symlink-directory") {
        selected = join(root, "linked-capture");
        symlinkSync(directory, selected);
      }
      expect(await reason(selected)).toContain(hint);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
