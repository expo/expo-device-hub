export type ForegroundComponent = { packageName: string; activity: string | null };

type Detector = { key: string; pattern: RegExp };

const WINDOW_DETECTORS: Detector[] = [
  {
    key: "mCurrentFocus",
    pattern: /mCurrentFocus=Window\{[^}]*\s([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)\}/,
  },
  {
    key: "mFocusedApp",
    pattern: /mFocusedApp=ActivityRecord\{[^}]*\s([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)\s/,
  },
  {
    key: "mInputMethodTarget",
    pattern: /mInputMethodTarget=Window\{[^}]*\s([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)\}/,
  },
];

const ACTIVITY_DETECTORS: Detector[] = [
  {
    key: "topResumedActivity",
    pattern: /topResumedActivity=ActivityRecord\{[^}]*\s([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)\s/,
  },
  {
    key: "mResumedActivity",
    pattern: /mResumedActivity: ActivityRecord\{[^}]*\s([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)\s/,
  },
  {
    key: "ResumedActivity",
    pattern: /ResumedActivity: ActivityRecord\{[^}]*\s([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)\s/,
  },
];

export const FOREGROUND_WINDOW_GREP = WINDOW_DETECTORS.map(({ key }) => key).join("|");
export const FOREGROUND_ACTIVITY_GREP = ACTIVITY_DETECTORS.map(({ key }) => key).join("|");

function parseComponent(value: string): ForegroundComponent | null {
  const clean = value.trim().replace(/^\{|\}$/g, "");
  const component = clean.split(/\s+/).find((part) => part.includes("/")) ?? clean;
  const [packageName, activityRaw] = component.split("/", 2);
  if (!packageName || !/^[A-Za-z0-9_.]+$/.test(packageName)) return null;
  const activity = activityRaw
    ? activityRaw.startsWith(".")
      ? `${packageName}${activityRaw}`
      : activityRaw
    : null;
  return { packageName, activity };
}

function detect(dump: string, detectors: Detector[]) {
  for (const { pattern } of detectors) {
    const match = pattern.exec(dump);
    if (!match?.[1]) continue;
    const component = parseComponent(match[1]);
    if (component) return { component, record: match[0] };
  }
  return null;
}

export function parseForegroundWindowDump(dump: string): ForegroundComponent | null {
  return detect(dump, WINDOW_DETECTORS)?.component ?? null;
}

export function parseForegroundActivityDump(dump: string): ForegroundComponent | null {
  return detect(dump, ACTIVITY_DETECTORS)?.component ?? null;
}

export function isPermissionPrompt({ packageName, activity }: ForegroundComponent): boolean {
  return (
    /^com\.(?:google\.)?android\.permissioncontroller$/.test(packageName) &&
    (activity?.endsWith(".permission.ui.GrantPermissionsActivity") ?? false)
  );
}

export function parseForegroundAppActivityDump(dump: string): ForegroundComponent | null {
  const focused = detect(dump, ACTIVITY_DETECTORS);
  if (!focused || !isPermissionPrompt(focused.component)) return focused?.component ?? null;

  // @ref LLP 0013#app-permissions — use the focused permission dialog's recorded caller
  const recordId = /ActivityRecord\{([0-9a-f]+) /.exec(focused.record)?.[1];
  if (!recordId) return null;
  const history = dump
    .split(/^[ \t]*\* Hist\s+#\d+: ActivityRecord\{/m)
    .find((entry) => entry.startsWith(`${recordId} `));
  const caller = history?.match(
    /^[ \t]*resultTo=ActivityRecord\{[^}]*\s([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)\s[^}]*\} resultWho=@android:requestPermissions:/m,
  )?.[1];
  return caller ? parseComponent(caller) : null;
}
