import { strict as assert } from "node:assert";
import { waitForLaunchUpdates } from "../../capabilities/runtime/lock";
import { simMiddleware } from "../../middleware";
import { installShims } from "../helpers";

// Keep the middleware's booted-device cache and simulated device list private to this preview.
const [device, ...booted] = process.argv.slice(2);
const devices = { iOS: booted.map((udid) => ({ udid, state: "Booted" })) };
const shims = installShims({
  xcrun: `#!/bin/sh
echo '${JSON.stringify({ devices })}'
`,
});
const observer = simMiddleware({ device, loopbackOnly: true });
try {
  const response = await observer(new Request("http://localhost:3200/.sim/api"));
  assert.equal(response?.status, 200);
  const config = await response.json();
  assert.equal(config.device, device);
  await waitForLaunchUpdates();
  assert.equal(config.keychain, undefined);
  console.log("observed");
  await Bun.stdin.text();
} finally {
  await observer.dispose();
  shims.restore();
}
