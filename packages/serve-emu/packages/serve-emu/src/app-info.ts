import { execText } from "./exec.ts";
import {
  type ForegroundComponent,
  isPermissionPrompt,
  parseForegroundAppActivityDump,
  parseForegroundWindowDump,
} from "./foreground-component.ts";
import type { ForegroundApp } from "./shared/api-contracts.ts";

export type { ForegroundApp } from "./shared/api-contracts.ts";

async function adbShell(
  serial: string,
  args: string[],
  timeout = 4_000,
  runExec: typeof execText = execText,
): Promise<string> {
  const result = await runExec("adb", ["-s", serial, "shell", ...args], { timeout });
  if (result.status !== 0 || result.error) {
    throw new Error(
      (
        result.stderr ||
        result.error?.message ||
        result.stdout ||
        `adb shell ${args.join(" ")} failed`
      ).trim(),
      { cause: result.error ?? undefined },
    );
  }
  return result.stdout;
}

async function foregroundComponent(
  serial: string,
  runExec: typeof execText,
): Promise<ForegroundComponent | null> {
  const windowDump = await adbShell(serial, ["dumpsys", "window"], 5_000, runExec);
  const fromWindow = parseForegroundWindowDump(windowDump);
  if (fromWindow && !isPermissionPrompt(fromWindow)) return fromWindow;

  const activityDump = await adbShell(
    serial,
    ["dumpsys", "activity", "activities"],
    5_000,
    runExec,
  );
  return parseForegroundAppActivityDump(activityDump);
}

async function packagePid(
  serial: string,
  packageName: string,
  runExec: typeof execText,
): Promise<number | null> {
  try {
    const out = (await adbShell(serial, ["pidof", packageName], 2_000, runExec)).trim();
    const first = out.split(/\s+/)[0];
    const pid = first ? Number(first) : NaN;
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

async function packageDetails(serial: string, packageName: string, runExec: typeof execText) {
  try {
    const dump = await adbShell(serial, ["dumpsys", "package", packageName], 5_000, runExec);
    const versionName = dump.match(/versionName=([^\s]+)/)?.[1] ?? null;
    const versionCode = dump.match(/versionCode=(\d+)/)?.[1] ?? null;
    const minSdkRaw = dump.match(/minSdk=(\d+)/)?.[1];
    const minSdk = minSdkRaw ? Number(minSdkRaw) : null;
    // `dumpsys package` never prints the app's label: the device keeps only its
    // resource id. `GET /api/apps/icon` reads the label from the APK instead.
    const label = null;
    const debuggable = /pkgFlags=\[[^\]]*\bDEBUGGABLE\b/.test(dump) || /\bDEBUGGABLE\b/.test(dump);
    return { label, versionName, versionCode, minSdk, debuggable };
  } catch {
    return { label: null, versionName: null, versionCode: null, minSdk: null, debuggable: null };
  }
}

export async function getForegroundApp(
  serial: string,
  runExec: typeof execText = execText,
): Promise<ForegroundApp> {
  const component = await foregroundComponent(serial, runExec);
  if (!component) {
    return {
      packageName: null,
      activity: null,
      pid: null,
      label: null,
      versionName: null,
      versionCode: null,
      minSdk: null,
      debuggable: null,
    };
  }
  const [details, pid] = await Promise.all([
    packageDetails(serial, component.packageName, runExec),
    packagePid(serial, component.packageName, runExec),
  ]);
  return {
    packageName: component.packageName,
    activity: component.activity,
    pid,
    ...details,
  };
}
