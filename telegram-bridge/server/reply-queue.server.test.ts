import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createReplyQueue } from "./reply-queue.server";
import { makeTempDir } from "./temp-dir.test-support";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("Telegram reply queue", () => {
  it("keeps two parts together when a later reply arrives, without blocking another chat", async () => {
    const enqueue = createReplyQueue(makeTempDir("telegram-queue-"));
    const messages: string[] = [];
    const first = deferred();
    const release = deferred();
    const long = enqueue(1, async () => {
      messages.push("part one");
      first.resolve();
      await release.promise;
      messages.push("part two");
    });
    await first.promise;
    const later = enqueue(1, async () => { messages.push("later"); });
    await enqueue(2, async () => { messages.push("other chat"); });
    expect(messages).toEqual(["part one", "other chat"]);
    release.resolve();
    await Promise.all([long, later]);
    expect(messages).toEqual(["part one", "other chat", "part two", "later"]);
  });

  it.skipIf(process.platform !== "linux")("holds the same advisory lock as a standalone shell sender", async () => {
    const dir = makeTempDir("telegram-lock-");
    const enqueue = createReplyQueue(dir);
    const externalSend = () => spawnSync("flock", ["-n", join(dir, "outbound", "1.lock"), "true"]).status;
    await enqueue(1, async () => { expect(externalSend()).toBe(1); });
    expect(externalSend()).toBe(0);
  });
});
