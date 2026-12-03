import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const HUB_CLIENT_SRC = join(REPO, "packages/@expo/hub-client/src");
const SERVE_SIM_SRC = join(REPO, "packages/serve-sim/packages/serve-sim/src");
const WORKFLOW = join(REPO, ".eas/workflows/sim-test.yml");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => join(dir, name));
}

/**
 * The HubClient source files that serve-sim loads at run time: the ones its
 * sources import by relative path, and every file those import in turn.
 */
function hubClientFilesInServeSim(): string[] {
  const transpilers = {
    ts: new Bun.Transpiler({ loader: "ts" }),
    tsx: new Bun.Transpiler({ loader: "tsx" }),
  };
  const shared = new Set<string>();
  const visited = new Set<string>();
  const visit = (file: string) => {
    if (visited.has(file)) return;
    visited.add(file);
    if (file.startsWith(HUB_CLIENT_SRC)) shared.add(relative(REPO, file));
    const transpiler = transpilers[file.endsWith(".tsx") ? "tsx" : "ts"];
    // A CLI entry starts with a shebang, which the transpiler does not take.
    const code = readFileSync(file, "utf8").replace(/^#!.*/, "");
    for (const { path } of transpiler.scanImports(code)) {
      if (!path.startsWith(".")) continue;
      const base = resolve(dirname(file), path);
      const target = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find(
        (candidate) => /\.tsx?$/.test(candidate) && existsSync(candidate),
      );
      // Follow serve-sim's own imports only to find the ones that leave it.
      if (target && (target.startsWith(HUB_CLIENT_SRC) || target.startsWith(SERVE_SIM_SRC))) {
        visit(target);
      }
    }
  };
  for (const file of sourceFiles(SERVE_SIM_SRC)) visit(file);
  return [...shared].sort();
}

/** The `paths` of the workflow's `pull_request` trigger. */
function workflowPaths(): string[] {
  const lines = readFileSync(WORKFLOW, "utf8").split("\n");
  const start = lines.findIndex((line) => line === "    paths:");
  expect(start).toBeGreaterThan(-1);
  const paths: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {6}#/.test(line)) continue;
    const entry = /^ {6}- (\S+)$/.exec(line);
    if (!entry) break;
    paths.push(entry[1]!);
  }
  return paths;
}

// @ref LLP 0014#when-ci-runs — a change to HubClient code that serve-sim bundles runs the serve-sim tests
describe("serve-sim tests run when the HubClient code they bundle changes", () => {
  test("the sim-test paths cover every HubClient file that serve-sim imports", () => {
    const files = hubClientFilesInServeSim();
    expect(files).toContain("packages/@expo/hub-client/src/app-drop/upload.ts");
    const globs = workflowPaths().map((path) => new Bun.Glob(path));
    expect(files.filter((file) => !globs.some((glob) => glob.match(file)))).toEqual([]);
  });
});
