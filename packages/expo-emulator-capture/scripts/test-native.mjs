import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { $, root } from "./common.mjs";

// Fail a stuck test promptly rather than consuming the CI job's full lifetime.
const runTest = (binary) =>
  execFileSync(binary, [], { cwd: root, stdio: "inherit", timeout: 30_000, killSignal: "SIGKILL" });

// The protocol, color conversion and rotation helpers are portable C++, so these
// checks run on any host, including the Linux CI image.
const compiler = process.env.CXX || "c++";
await mkdir(join(root, "build"), { recursive: true });
for (const test of [
  "protocol",
  "safety",
  "encoder-wake",
  "yuv",
  "lag-tail",
  "nvidia-transform",
  "nvidia-probe",
  "nvidia-context",
]) {
  await $`${compiler} -std=c++17 -O2 -Wall -Wextra -pthread tests/${test}.test.cpp -o build/${test}-test`;
  runTest(`./build/${test}-test`);
}

await $`${compiler} -std=c++17 -O2 -Wall -Wextra -I tests/fixtures/gum tests/gfxstream-startup.test.cpp src/native/gfxstream.cpp -o build/gfxstream-startup-test`;
runTest(`./build/gfxstream-startup-test`);
await $`${compiler} -std=c++17 -O2 -Wall -Wextra -DEXPO_EMULATOR_CAPTURE_NVIDIA -I tests/fixtures/gum tests/gfxstream-startup.test.cpp src/native/gfxstream.cpp -o build/nvidia-startup-test`;
runTest(`./build/nvidia-startup-test`);

// Real agent queues and socket ownership with simulated frames; no emulator or SDK.
{
  const frameFlags = process.platform === "darwin" ? ["-framework", "CoreVideo"] : [];
  await $`${compiler} -std=c++17 -O2 -Wall -Wextra -pthread -fno-access-control -I tests/fixtures/agent-gum tests/agent.test.cpp ${frameFlags} -o build/agent-test`;
  runTest(`./build/agent-test`);
}

const staticFrameFlags = process.platform === "darwin" ? ["-framework", "CoreVideo"] : [];
{
  await $`${compiler} -std=c++17 -O2 -Wall -Wextra -pthread -fno-access-control -DTEST_CAPTURE_ROLES -I tests/fixtures/agent-gum tests/agent-static-reconnect.test.cpp ${staticFrameFlags} -o build/agent-static-reconnect-test`;
  runTest(`./build/agent-static-reconnect-test`);
}

const frameFlags = process.platform === "darwin" ? ["-framework", "CoreVideo"] : [];
await $`${compiler} -std=c++17 -O2 -Wall -Wextra -pthread -fno-access-control -I tests/fixtures/agent-gum tests/agent-tail.test.cpp ${frameFlags} -o build/agent-tail-test`;
runTest(`./build/agent-tail-test`);

await $`${compiler} -std=c++17 -O2 -Wall -Wextra -pthread -fno-access-control -DEXPO_EMULATOR_CAPTURE_NVIDIA -I tests/fixtures/agent-gum tests/agent-tail.test.cpp -o build/nvidia-agent-tail-test`;
runTest(`./build/nvidia-agent-tail-test`);

await $`${compiler} -std=c++17 -O2 -Wall -Wextra -pthread -fno-access-control -DEXPO_EMULATOR_CAPTURE_NVIDIA -I tests/fixtures/agent-gum tests/agent-capture-errors.test.cpp -o build/nvidia-capture-errors-test`;
runTest("./build/nvidia-capture-errors-test");

await $`${compiler} -std=c++17 -O2 -Wall -Wextra -pthread -fno-access-control -DEXPO_EMULATOR_CAPTURE_NVIDIA -I tests/fixtures/agent-gum tests/agent-configure-errors.test.cpp -o build/nvidia-configure-errors-test`;
runTest("./build/nvidia-configure-errors-test");

if (process.platform === "darwin" && process.arch === "arm64") {
  for (const test of ["videotoolbox", "videotoolbox-letterbox"]) {
    const source = test === "videotoolbox" ? [] : ["src/native/encoder-videotoolbox.mm"];
    await $`clang++ -std=c++17 -fobjc-arc -O2 -Wall -Wextra -fno-access-control tests/${test}.test.mm ${source} -framework Foundation -framework CoreFoundation -framework CoreMedia -framework CoreVideo -framework IOSurface -framework VideoToolbox -o build/${test}-test`;
    runTest(`./build/${test}-test`);
  }
  await $`clang++ -std=c++17 -fobjc-arc -O2 -Wall -Wextra -fno-access-control tests/frame-source-darwin.test.mm -framework Foundation -framework CoreVideo -framework IOSurface -framework OpenGL -framework Accelerate -o build/frame-source-darwin-test`;
  runTest(`./build/frame-source-darwin-test`);
}
