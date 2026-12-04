#!/usr/bin/env bun
/**
 * Unified serve-sim build.
 *
 * Produces, all minified and with no runtime deps on workspace packages:
 *   dist/serve-sim.js      ESM bin (node target) referenced by package.json#bin
 *   dist/serve-sim         Compiled single-file executable (bun --compile)
 *   dist/middleware.js    Public subpath export "@expo/serve-sim/middleware" (ESM)
 *   dist/middleware.cjs   Thin CJS wrapper for the same
 *
 * The bin and middleware bundles target `node` so users without `bun` on
 * their PATH can still run `npx @expo/serve-sim` / mount the fetch-style middleware.
 * Runtime server and timing behavior is implemented with Node stdlib APIs.
 *
 * The preview HTML (bundled client.tsx + Preact, base64
 * encoded) is injected into every artifact that could need to serve the UI
 * via the __PREVIEW_HTML_B64__ build-time define.
 */
import { resolve } from "path";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync, cpSync } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import tailwindPlugin from "bun-plugin-tailwind";

const root = import.meta.dir;
const distDir = resolve(root, "dist");
rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

function kb(n: number): string {
  return `${(n / 1024).toFixed(1)} KB`;
}

// ─── 1. Bundle the browser client (React aliased to Preact) ───────────────

const preactPlugin = {
  name: "preact-alias",
  setup(build: any) {
    const preactCompat = resolve(root, "node_modules/preact/compat/dist/compat.module.js");
    const preactCompatClient = resolve(root, "node_modules/preact/compat/client.mjs");
    const preactJsxRuntime = resolve(
      root,
      "node_modules/preact/jsx-runtime/dist/jsxRuntime.module.js",
    );
    build.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: preactCompatClient }));
    build.onResolve({ filter: /^react(-dom)?$/ }, () => ({ path: preactCompat }));
    build.onResolve({ filter: /^react\/jsx(-dev)?-runtime$/ }, () => ({ path: preactJsxRuntime }));
  },
};

async function buildTailwindCss(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [resolve(root, "src/client/global.css")],
    minify: true,
    plugins: [tailwindPlugin],
  });
  if (!result.success) {
    console.error("Tailwind build failed:");
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  const css = await result.outputs[0]!.text();
  console.log(`tailwind css      ${kb(css.length)}`);
  return css;
}

async function bundleBrowserClient(entry: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [resolve(root, entry)],
    minify: true,
    target: "browser",
    format: "esm",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [preactPlugin],
  });
  if (!result.success) {
    console.error(`Build failed for ${entry}:`);
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  return (await result.outputs[0]!.text()).replace(/<\/script>/gi, "<\\/script>");
}

const tailwindCss = await buildTailwindCss();
const clientJs = await bundleBrowserClient("src/client/client.tsx");
console.log(`client bundle     ${kb(clientJs.length)}`);

// ─── 2. Inline client into preview HTML, base64-encode for the define ────

// Committed ICO copy of Simulator.app's AppIcon, inlined as a data URI so the
// preview tab shows the same icon as the native app.
const faviconBytes = readFileSync(resolve(root, "src/client/simulator-icon.ico"));
const faviconTag = `<link rel="icon" type="image/x-icon" href="data:image/x-icon;base64,${faviconBytes.toString("base64")}">`;
console.log(`favicon           ${kb(faviconBytes.length)}`);

const html = `<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>Simulator Preview</title>
${faviconTag}
<style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;height:100dvh;overflow:hidden;touch-action:pan-x pan-y}</style>
<style>${tailwindCss}</style>
</head><body>
<div id="root"></div>
<!--__SIM_PREVIEW_CONFIG__-->
<script type="module">${clientJs}</script>
</body></html>`;

const htmlB64 = Buffer.from(html).toString("base64");
console.log(`preview html      ${kb(html.length)}  (base64 ${kb(htmlB64.length)})`);

const pkgVersion = JSON.parse(readFileSync(resolve(root, "package.json"), "utf-8"))
  .version as string;

const PREVIEW_DEFINE = {
  __PREVIEW_HTML_B64__: JSON.stringify(htmlB64),
  __SERVE_SIM_VERSION__: JSON.stringify(pkgVersion),
  __SERVE_SIM_COMPILED__: "false",
};

// ─── 3. Middleware ESM (@expo/serve-sim/middleware) ─────────────────────────────

// `ws` stays external in the node-target bundles: under Node it resolves to
// the installed package (a real dependency), and under Bun the module
// specifier is substituted with Bun's native implementation — inlining the
// Node implementation would break WebSocket upgrades on Bun.
const mwResult = await Bun.build({
  entrypoints: [resolve(root, "src/middleware.ts")],
  target: "node",
  format: "esm",
  minify: true,
  outdir: distDir,
  external: [
    "fs",
    "path",
    "os",
    "child_process",
    "url",
    "net",
    "tls",
    "crypto",
    "stream",
    "events",
    "http",
    "https",
    "zlib",
    "buffer",
    "module",
    "ws",
  ],
  define: PREVIEW_DEFINE,
  sourcemap: "linked",
});
if (!mwResult.success) {
  console.error("Middleware build failed:");
  for (const log of mwResult.logs) console.error(log);
  process.exit(1);
}
const mwSize = (await mwResult.outputs[0]!.text()).length;
console.log(`dist/middleware.js ${kb(mwSize)}`);

const stateResult = await Bun.build({
  entrypoints: [resolve(root, "src/state.ts")],
  target: "node",
  format: "esm",
  minify: true,
  outdir: distDir,
  naming: "state.js",
  external: ["fs", "os", "path"],
});
if (!stateResult.success) {
  console.error("State build failed:");
  for (const log of stateResult.logs) console.error(log);
  process.exit(1);
}
console.log(`dist/state.js      ${kb((await stateResult.outputs[0]!.text()).length)}`);

writeFileSync(
  resolve(distDir, "middleware.cjs"),
  `"use strict";\nmodule.exports = require("./middleware.js");\n`,
);
console.log("dist/middleware.cjs (wrapper)");

// ─── 4. Bin JS bundle ────────────────────────────────────────────────────

const binJsResult = await Bun.build({
  entrypoints: [resolve(root, "src/index.ts")],
  target: "node",
  format: "esm",
  minify: true,
  outdir: distDir,
  naming: "serve-sim.js",
  external: [
    "fs",
    "path",
    "os",
    "child_process",
    "url",
    "net",
    "tls",
    "crypto",
    "stream",
    "events",
    "http",
    "https",
    "zlib",
    "buffer",
    "module",
    "ws",
  ],
  define: PREVIEW_DEFINE,
  sourcemap: "linked",
});
if (!binJsResult.success) {
  console.error("Bin JS build failed:");
  for (const log of binJsResult.logs) console.error(log);
  process.exit(1);
}

const binJsSize = (await binJsResult.outputs[0]!.text()).length;
console.log(`dist/serve-sim.js   ${kb(binJsSize)}`);

// ─── 5. Compiled single-file executable ──────────────────────────────────
// Embed large preview assets through the build API, not a --define argument:
// the model exceeds OS command-line size limits. Stage a Bun-target bundle so
// compilation preserves Bun semantics independently of the Node CLI above.
const compileDir = mkdtempSync(resolve(tmpdir(), "serve-sim-compile-"));
let compileStatus = 1;
try {
  const staged = await Bun.build({
    entrypoints: [resolve(root, "src/index.ts")],
    target: "bun",
    format: "esm",
    minify: true,
    outdir: compileDir,
    naming: "serve-sim.js",
    define: { ...PREVIEW_DEFINE, __SERVE_SIM_COMPILED__: "true" },
    external: ["ws"],
  });
  if (!staged.success) {
    for (const log of staged.logs) console.error(log);
    throw new Error("Compiled executable staging failed.");
  }
  const compile = spawnSync(
    "bun",
    [
      "build",
      "--compile",
      "--minify",
      resolve(compileDir, "serve-sim.js"),
      "--outfile",
      resolve(distDir, "serve-sim"),
      // Keep ws external in both stages so Bun uses its native WebSocket
      // implementation; bundling Node's implementation breaks upgrades.
      "--external",
      "ws",
    ],
    { stdio: "inherit" },
  );
  if (compile.error) throw compile.error;
  compileStatus = compile.status ?? 1;
} finally {
  rmSync(compileDir, { recursive: true, force: true });
}
if (compileStatus !== 0) process.exit(compileStatus);
console.log("dist/serve-sim      (compiled binary)");

{
  const res = spawnSync(
    "bash",
    [
      resolve(root, "Sources/ServeSimCapabilityLoader/build.sh"),
      resolve(distDir, "capability-loader"),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  if (res.status !== 0) {
    console.error("ServeSimCapabilityLoader dylib build failed.");
    process.exit(1);
  }
  console.log("dist/capability-loader/libServeSimCapabilityLoader.dylib");
}

// Resident egress artifacts are built here but are enrolled only by an explicit request.
{
  const result = spawnSync(
    "bash",
    [resolve(root, "Sources/ServeSimEgressGuard/build.sh"), resolve(distDir, "egress-guard")],
    { stdio: "inherit" },
  );
  if (result.status !== 0) throw new Error("ServeSimEgressGuard build failed.");
}

{
  const res = spawnSync(
    "bash",
    [resolve(root, "Sources/ServeSimTimeZone/build.sh"), resolve(distDir, "capability-loader")],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  if (res.status !== 0) {
    console.error("ServeSimTimeZone dylib build failed.");
    process.exit(1);
  }
  console.log("dist/capability-loader/libServeSimTimeZone.dylib");
}

{
  const res = spawnSync(
    "bash",
    [resolve(root, "Sources/ServeSimClock/build.sh"), resolve(distDir, "capability-loader")],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  if (res.status !== 0) {
    console.error("ServeSimClock dylib build failed.");
    process.exit(1);
  }
  console.log("dist/capability-loader/libServeSimClock.dylib");
}

// ─── 6. SimCameraInjector dylib + SimCameraHelper host CLI ───────────────
// Both ship in dist/simcam/ so they tarball alongside the JS bin. The CLI's
// `camera` verb resolves them via locateCameraDylib / locateCameraHelper.

const camBuild = spawnSync(
  "bash",
  [resolve(root, "Sources/SimCameraInjector/build.sh"), resolve(distDir, "simcam")],
  { stdio: "inherit" },
);
if (camBuild.status !== 0) {
  console.error("SimCameraInjector dylib build failed.");
  process.exit(camBuild.status ?? 1);
}
console.log("dist/simcam/libSimCameraInjector.dylib");

const helperBuild = spawnSync(
  "bash",
  [resolve(root, "Sources/SimCameraHelper/build.sh"), resolve(distDir, "simcam")],
  { stdio: "inherit" },
);
if (helperBuild.status !== 0) {
  console.error("SimCameraHelper build failed.");
  process.exit(helperBuild.status ?? 1);
}
console.log("dist/simcam/serve-sim-camera-helper");

// ─── 6b. SimMicInjector dylib + SimMicHelper host CLI ────────────────────
// Both ship in dist/simmic/ so they tarball alongside the JS bin. The CLI's
// `mic` capability resolves them via locateMicDylib / locateMicHelper.

const micBuild = spawnSync(
  "bash",
  [resolve(root, "Sources/SimMicInjector/build.sh"), resolve(distDir, "simmic")],
  { stdio: "inherit" },
);
if (micBuild.status !== 0) {
  console.error("SimMicInjector dylib build failed.");
  process.exit(micBuild.status ?? 1);
}
console.log("dist/simmic/libSimMicInjector.dylib");

const micHelperBuild = spawnSync(
  "bash",
  [resolve(root, "Sources/SimMicHelper/build.sh"), resolve(distDir, "simmic")],
  { stdio: "inherit" },
);
if (micHelperBuild.status !== 0) {
  console.error("SimMicHelper build failed.");
  process.exit(micHelperBuild.status ?? 1);
}
console.log("dist/simmic/serve-sim-mic-helper");

// ─── 7. sim-ax-settings in-sim CLI (simulator-wide UI settings) ──────────

const axSettingsBuild = spawnSync(
  "bash",
  [resolve(root, "Sources/SimAXSettings/build.sh"), resolve(distDir, "simax")],
  { stdio: "inherit" },
);
if (axSettingsBuild.status !== 0) {
  console.error("SimAXSettings build failed.");
  process.exit(axSettingsBuild.status ?? 1);
}
console.log("dist/simax/serve-sim-ax-settings");

const permissionsBuild = spawnSync(
  "bash",
  [resolve(root, "Sources/SimPermissions/build.sh"), resolve(distDir, "simperm")],
  { stdio: "inherit" },
);
if (permissionsBuild.status !== 0) {
  console.error("SimPermissions build failed.");
  process.exit(permissionsBuild.status ?? 1);
}
console.log("dist/simperm/serve-sim-permissions");

// ─── 8. simulator pasteboard tools ────────────────────────────────────────

for (const [name, script] of [
  ["SimPasteboard", "Sources/SimPasteboard/build.sh"],
  ["SimPasteboardReader", "Sources/SimPasteboardReader/build.sh"],
] as const) {
  const result = spawnSync("bash", [resolve(root, script), resolve(distDir, "simpb")], {
    stdio: "inherit",
  });
  if (result.status !== 0) {
    console.error(`${name} build failed.`);
    process.exit(result.status ?? 1);
  }
}
console.log("dist/simpb/serve-sim-pasteboard");
console.log("dist/simpb/ServeSimPasteboard.app");
console.log("dist/simpb/libSimPasteboardReader.dylib");

// ─── 9. serve-sim-native.node — in-process N-API addon ───────────────────
// Replaces the spawned serve-sim-bin helper. Arm64 macOS binary; loaded by
// path from both the node bundle (createRequire) and the bun-compiled executable.

const nativeBuild = spawnSync(
  "bash",
  [resolve(root, "Sources/SimNative/build.sh"), resolve(distDir, "native")],
  { stdio: "inherit" },
);
if (nativeBuild.status !== 0) {
  console.error("SimNative addon build failed.");
  process.exit(nativeBuild.status ?? 1);
}
console.log("dist/native/serve-sim-native.node");

// Build the capture dylib for injection into third-party apps.

const netBuild = spawnSync(
  "bash",
  [resolve(root, "Sources/SimNetProxy/build.sh"), resolve(distDir, "simnet")],
  { stdio: "inherit" },
);
if (netBuild.status !== 0) {
  console.error("SimNetProxy dylib build failed.");
  process.exit(netBuild.status ?? 1);
}
console.log("dist/simnet/libSimNetProxy.dylib");

// mitmproxy loads the Python add-on from disk.

cpSync(
  resolve(root, "src/capabilities/network-capture/mitm-addon"),
  resolve(distDir, "capture/mitm-addon"),
  {
    recursive: true,
    // Exclude interpreter-specific bytecode.
    filter: (source) => !source.includes("__pycache__"),
  },
);
console.log("dist/capture/mitm-addon/");

console.log("Done.");
