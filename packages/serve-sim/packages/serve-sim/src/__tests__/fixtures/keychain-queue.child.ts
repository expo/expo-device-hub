import { randomUUID } from "crypto";
import { createKeychainMailbox } from "../../native";
import { requestKeychain, type KeychainOperation } from "../../sim-keychain";

const [container, clock, values, timeoutMs] = process.argv.slice(2);
const now = Number(clock);
Date.now = () => now;
for (const value of JSON.parse(values!) as string[]) {
  const operations: KeychainOperation[] = [
    {
      op: "set",
      service: "queue-test",
      account: Buffer.from("token").toString("base64"),
      data: Buffer.from(value).toString("base64"),
    },
  ];
  if (timeoutMs === undefined) {
    // Give the order test multiple in-flight requests without leaving any via the CLI.
    const nonce = randomUUID();
    const mailbox = createKeychainMailbox(container!);
    await mailbox.publish(nonce, JSON.stringify({ nonce, operations, expiresAt: now + 5000 }), now);
  } else {
    await requestKeychain(container!, operations, { timeoutMs: Number(timeoutMs) });
  }
}
