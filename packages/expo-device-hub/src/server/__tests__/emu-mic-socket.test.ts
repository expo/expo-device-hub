import { expect, test } from "bun:test";

// The fixture loads the Hub with environment that is read at import, so it runs in its own process.
for (const mode of ["single-device", "fleet", "open-fleet"]) {
  test(`the Hub's /vendor/serve-emu/ws/microphone reaches serve-emu (${mode})`, async () => {
    const child = Bun.spawn([process.execPath, "test", "./fixtures/emu-mic-socket.fixture.ts"], {
      cwd: import.meta.dir,
      env: { ...process.env, HUB_TEST_MODE: mode },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const output = `${stdout}\n${stderr}`;
    expect(output).toContain("0 fail");
    expect(output).not.toContain(" 0 pass");
    expect(exitCode).toBe(0);
  }, 20_000);
}
