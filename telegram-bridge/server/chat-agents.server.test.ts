import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createChatAgents } from "./chat-agents.server";
import { makeTempDir } from "./temp-dir.test-support";

it("creates fresh named desks once per chat and restores them after reload", async () => {
  const dir = makeTempDir("tg-desks-");
  writeFileSync(join(dir, "AGENTS.md"), "Shared desk rules");
  const created: Array<{ cwd: string; title?: string | null; prompt?: string }> = [];
  const api = {
    template: async () => ({ cwd: dir, provider: "claude", model: null }),
    create: async (options: { cwd: string; title?: string | null; config: { systemPrompt?: string } }) => {
      created.push({ cwd: options.cwd, title: options.title, prompt: options.config.systemPrompt });
      return { id: `desk-${created.length}` };
    },
  };
  const desks = createChatAgents(api, dir);
  const ids = await Promise.all([desks.agentFor(8678025059), desks.agentFor(-5178615915), desks.agentFor(8678025059)]);
  expect(ids).toEqual(["desk-1", "desk-2", "desk-1"]);
  expect(created.map((entry) => entry.title)).toEqual(["Telegram desk: Max direct", "Telegram desk: chat -5178615915"]);
  expect(created[0].prompt).toContain("food logging");
  expect(created[1].prompt).toContain("Hannah may request TV");
  expect(created[0].cwd).not.toBe(created[1].cwd);
  expect(readFileSync(join(created[1].cwd, "AGENTS.md"), "utf8")).toBe("Shared desk rules");
  const reloaded = createChatAgents(api, dir);
  expect(await reloaded.agentFor(-5178615915)).toBe("desk-2");
  expect(reloaded.chatFor("desk-2")).toBe(-5178615915);
  expect(created).toHaveLength(2);
});

it("creates a desk with the host's configured permission mode", async () => {
  const dir = makeTempDir("tg-desk-mode-");
  const desks = createChatAgents({
    template: async () => ({ cwd: dir, provider: "claude", model: null }),
    create: async ({ config }) => {
      expect(config.modeId).toBe("bypassPermissions");
      return { id: "desk" };
    },
  }, dir, "bypassPermissions");
  expect(await desks.agentFor(42)).toBe("desk");
});
