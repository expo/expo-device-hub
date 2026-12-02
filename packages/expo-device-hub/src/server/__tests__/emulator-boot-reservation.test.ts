import { expect, test } from "bun:test";
import { reserveEmulatorPort, waitForOptionalCapture } from "../emulator-boot-reservation";

test("overlapping boots keep different ports reserved until discovery settles", async () => {
  const allocate = async (_: unknown, reserved: ReadonlySet<number> = new Set()) => {
    await Promise.resolve();
    return { value: reserved.has(5554) ? 5556 : 5554, error: null };
  };
  const [a, b] = await Promise.all([reserveEmulatorPort(allocate), reserveEmulatorPort(allocate)]);
  expect([a.value, b.value]).toEqual([5554, 5556]);
  a.release();
  b.release();
  const c = await reserveEmulatorPort(allocate);
  expect(c.value).toBe(5554);
  c.release();
});
test("optional-install timeout leaves shared installation usable by the next boot", async () => {
  let finish!: (value: string) => void;
  const install = new Promise<string>((resolve) => {
    finish = resolve;
  });
  await expect(waitForOptionalCapture(install, 5)).rejects.toThrow("continues without the agent");
  finish("library");
  await expect(waitForOptionalCapture(install, 5)).resolves.toBe("library");
});
