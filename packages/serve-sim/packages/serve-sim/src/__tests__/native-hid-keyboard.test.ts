import { expect, spyOn, test } from "bun:test";
import { NativeHid } from "../native";

const KeyA = 0x04;

function hidWith(handle: Record<string, unknown>) {
  const hid = Object.create(NativeHid.prototype) as NativeHid;
  const changes: boolean[] = [];
  Object.assign(hid, { handle, setupFailed: false, keyboardUnavailable: false });
  hid.onKeyboardAvailabilityChange = () => changes.push(hid.keyboardUnavailable);
  return { hid, changes };
}

test("a touch that moves input to a transport without keys reports the keyboard change once", async () => {
  const { hid, changes } = hidWith({ touch: async () => false });
  await hid.touch("begin", 0.5, 0.5, 1, 1);
  await hid.touch("end", 0.5, 0.5, 1, 1);
  expect(hid.keyboardUnavailable).toBe(true);
  expect(changes).toEqual([true]);
});

test("a two-finger gesture reports keyboard availability too", async () => {
  const { hid, changes } = hidWith({ multiTouch: async () => false });
  await hid.multiTouch("begin", 0.4, 0.4, 0.6, 0.6, 1, 1);
  expect(hid.keyboardUnavailable).toBe(true);
  expect(changes).toEqual([true]);
});

test("dispose stops native lookups and later availability reports", async () => {
  let disposed = 0;
  const { hid, changes } = hidWith({
    dispose: async () => {
      disposed++;
    },
    touch: async () => false,
  });
  await hid.dispose();
  await hid.touch("begin", 0.5, 0.5, 1, 1);
  expect(disposed).toBe(1);
  expect(changes).toEqual([]);
});

test("dispose works with an addon that cannot stop lookups", async () => {
  const { hid } = hidWith({});
  await expect(hid.dispose()).resolves.toBeUndefined();
});

test("a key whose call reports keys unavailable fails its acknowledgement and disables later keys", async () => {
  const keys: number[] = [];
  const { hid, changes } = hidWith({
    key: async (_type: string, usage: number) => {
      keys.push(usage);
      return false;
    },
  });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(hid.keyChecked("down", KeyA)).rejects.toThrow("keyboard input is unavailable");
    expect(changes).toEqual([true]);
    await expect(hid.keyChecked("up", KeyA)).rejects.toThrow("keyboard input is unavailable");
    expect(keys).toEqual([KeyA]);
  } finally {
    log.mockRestore();
  }
});

test("a key down whose call reports keys unavailable rejects, and its key up still resolves", async () => {
  const { hid } = hidWith({ key: async () => false });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(hid.key("down", KeyA)).rejects.toThrow("keyboard input is unavailable");
    hid.keyboardUnavailable = false;
    await expect(hid.key("up", KeyA)).resolves.toBeUndefined();
  } finally {
    log.mockRestore();
  }
});

test("an addon that returns nothing leaves keyboard availability unchanged", async () => {
  const { hid, changes } = hidWith({
    touch: async () => undefined,
    key: async () => undefined,
  });
  await hid.touch("begin", 0.5, 0.5, 1, 1);
  await expect(hid.keyChecked("down", KeyA)).resolves.toBeUndefined();
  expect(hid.keyboardUnavailable).toBe(false);
  expect(changes).toEqual([]);
});

test("keys become available again when a later touch reports them", async () => {
  let available = false;
  const { hid, changes } = hidWith({ touch: async () => available });
  await hid.touch("begin", 0.5, 0.5, 1, 1);
  available = true;
  await hid.touch("end", 0.5, 0.5, 1, 1);
  expect(hid.keyboardUnavailable).toBe(false);
  expect(changes).toEqual([true, false]);
});
