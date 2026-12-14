import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "shell-quote";
import { bootDevice } from "../boot-device";

const directories: string[] = [];
const savedEnv = {
  ANDROID_HOME: process.env.ANDROID_HOME,
  ANDROID_AVD_HOME: process.env.ANDROID_AVD_HOME,
  EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS,
};
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** An SDK whose `emulator` writes its arguments to `output`, and an AVD with this config. */
function fakeSdk(config: string) {
  const dir = mkdtempSync(join(tmpdir(), "avd-gpu-"));
  directories.push(dir);
  const sdk = join(dir, "sdk");
  const avds = join(dir, "avds");
  const avd = join(dir, "relocated phone.avd");
  const output = join(dir, "args.json");
  for (const path of [join(sdk, "emulator"), avds, avd]) mkdirSync(path, { recursive: true });
  writeFileSync(join(avds, "MyPhone.ini"), `path=${avd}\n`);
  writeFileSync(join(avd, "config.ini"), config);
  writeFileSync(
    join(sdk, "emulator", "emulator"),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));`,
    { mode: 0o755 },
  );
  process.env.ANDROID_HOME = sdk;
  process.env.ANDROID_AVD_HOME = avds;
  process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS = "";
  return { sdk, avds, output };
}

test
  .skipIf(process.platform === "win32")
  .each([
    "hw.gpu.mode=swiftshader\nhw.gpu.enabled=yes",
    "hw.gpu.mode=auto\nhw.gpu.enabled=yes",
    "hw.gpu.enabled=no",
  ])("boot preserves the saved AVD settings: %s", async (config) => {
  const { sdk, avds, output } = fakeSdk(config);
  const booted = await bootDevice({
    name: "MyPhone",
    port: 5554,
    env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: avds, EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: "" },
  });
  expect(booted.error).toBeNull();
  expect(booted.value).not.toBeNull();
  expect((await booted.value!.exited).code).toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8"))).not.toContain("-gpu");
  expect(parse(booted.value!.command)).not.toContain("-gpu");
});

test.skipIf(process.platform === "win32")("boot moves gRPC off a taken port", async () => {
  const { sdk, avds, output } = fakeSdk("hw.gpu.mode=auto");
  const held = createServer().listen({ port: 0, host: "127.0.0.1" });
  await once(held, "listening");
  const taken = (held.address() as AddressInfo).port;
  try {
    const env = {
      ANDROID_HOME: sdk,
      ANDROID_AVD_HOME: avds,
      EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: "",
    };
    const booted = await bootDevice({ name: "MyPhone", port: taken - 3000, env });
    expect((await booted.value!.exited).code).toBe(0);
    const args: string[] = JSON.parse(readFileSync(output, "utf8"));
    const grpcPort = Number(args[args.indexOf("-grpc") + 1]);
    expect(grpcPort).not.toBe(taken);
    expect(grpcPort).toBeGreaterThan(0);
    expect(booted.value!.command).toContain(`-grpc ${grpcPort} -grpc-use-token`);
  } finally {
    held.close();
  }
});
