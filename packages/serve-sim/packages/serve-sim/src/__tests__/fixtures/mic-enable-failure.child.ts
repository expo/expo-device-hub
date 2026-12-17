// Stands in for the `serve-sim` binary of a `mic.enable` host action. It runs the real enable
// (enableMic, ensureMicHelperWithSource and spawnMicHelper) with a helper binary that exits at
// once, and reports the failure as the `mic` command does: the message on stderr, status 1.
// Nothing here needs a Simulator: the enable fails before it publishes to launchd.
import { enableMic } from "../../capabilities/mic/runtime";

const args = process.argv.slice(2);
const udid = args[args.indexOf("-d") + 1];
if (args[0] !== "mic" || args[1] !== "enable" || !udid) {
  console.error(`unexpected arguments: ${args.join(" ")}`);
  process.exit(2);
}

try {
  await enableMic(
    udid,
    { source: { kind: "silence" }, ownerPid: null },
    {
      assertLoaderBuilt: () => {},
      // Any file that exists: the enable fails before it uses the dylib.
      locateDylib: () => process.execPath,
      locateHelper: () => "/usr/bin/false",
    },
  );
  console.log(JSON.stringify({ udid, enabled: true }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
