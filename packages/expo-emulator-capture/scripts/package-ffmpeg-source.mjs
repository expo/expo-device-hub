// Official releases ship the exact pinned sources. Keep this separate from the
// FFmpeg build recipe, which also rebuilds modified, extracted source archives.
import { join } from "node:path";
import { root } from "./common.mjs";
import { createFfmpegSourceArchive } from "./ffmpeg-source.mjs";
import { requireNativeTarget } from "./platform.mjs";

requireNativeTarget("package:ffmpeg-source", ["--target", "linux-x64"]);
createFfmpegSourceArchive(
  join(root, "deps/nvidia/ffmpeg"),
  join(root, "dist/linux-x64/ffmpeg-source.tar.gz"),
);
