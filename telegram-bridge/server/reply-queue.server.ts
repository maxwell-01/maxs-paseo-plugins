import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

async function withSendLock(path: string, send: () => Promise<void>) {
  if (process.platform !== "linux") return send();
  const lock = spawn("flock", [path, "sh", "-c", "printf ready; cat >/dev/null"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = once(lock, "exit");
  const acquired = once(lock.stdout, "data");
  try {
    try {
      await Promise.race([
        acquired,
        exited.then(() => { throw new Error("Telegram send lock exited before acquiring"); }),
      ]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return await send();
      throw error;
    }
    await send();
  } finally {
    lock.stdin.destroy();
    await exited.catch(() => {});
  }
}

export function createReplyQueue(dataDir: string) {
  const outbound = join(dataDir, "outbound");
  const queued = new Map<number, Promise<void>>();
  return async (chatId: number, send: () => Promise<void>) => {
    const previous = queued.get(chatId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      await mkdir(outbound, { recursive: true, mode: 0o700 });
      await withSendLock(join(outbound, `${chatId}.lock`), send);
    });
    queued.set(chatId, next);
    try {
      await next;
    } finally {
      if (queued.get(chatId) === next) queued.delete(chatId);
    }
  };
}
