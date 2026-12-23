import { withTimeZoneLock } from "../../time-zone-lock";

const udid = process.argv[2]!;
console.log("ready");
await withTimeZoneLock(
  udid,
  async () => {
    console.log("locked");
    await Bun.stdin.text();
  },
  7_000,
);
