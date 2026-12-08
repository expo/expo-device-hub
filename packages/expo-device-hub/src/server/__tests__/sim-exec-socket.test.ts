import { expect, test } from "bun:test";

test("a binary camera frame on the Hub's exec-ws route reaches serve-sim's camera frame path", async () => {
  const child = Bun.spawn([process.execPath, "test", "./fixtures/sim-exec-socket.fixture.ts"], {
    cwd: import.meta.dir,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const output = `${stdout}\n${stderr}`;
  expect(output).toContain("1 pass");
  expect(output).toContain("0 fail");
  expect(exitCode).toBe(0);
}, 15_000);
