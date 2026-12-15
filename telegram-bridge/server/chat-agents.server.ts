import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { z } from "zod";

type PaseoAgentCreateOptions = Parameters<PluginHookContext["paseo"]["agents"]["create"]>[0];

interface DeskApi {
  template(): Promise<{ cwd: string; provider: string; model: string | null }>;
  create(options: PaseoAgentCreateOptions): Promise<{ id: string }>;
}
export interface ChatAgents {
  agentFor(chatId: number): Promise<string>;
  chatFor(agentId: string): number | undefined;
}

export function createChatAgents(api: DeskApi, dataDir: string, modeId?: string): ChatAgents {
  const agents = new Map<number, Promise<string>>();
  const chats = new Map<string, number>();
  async function create(chatId: number) {
    const template = await api.template();
    const cwd = join(dataDir, "chats", String(chatId));
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const rules = join(cwd, "AGENTS.md");
    try {
      symlinkSync(join(template.cwd, "AGENTS.md"), rules);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    const savedFile = join(cwd, "agent.json");
    let agentId: string | undefined;
    try {
      agentId = z.object({ agentId: z.string().min(1) }).parse(JSON.parse(readFileSync(savedFile, "utf8"))).agentId;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (!agentId) {
      const direct = chatId === 8678025059;
      const agent = await api.create({
        cwd,
        title: direct ? "Telegram desk: Max direct" : `Telegram desk: chat ${chatId}`,
        idempotencyKey: `telegram-chat-${chatId}`,
        config: {
          provider: template.model ? `${template.provider}/${template.model}` : template.provider,
          ...(modeId ? { modeId } : {}),
          systemPrompt: `This session belongs only to Telegram chat ${chatId}. Never read or relay another chat's content. Reply only here. ${direct ? "Handle Max's personal topics, food logging, handyman threads and news. News and first-mate relays target this named session." : "Handle this group's topics only. Hannah may request TV, film, Plex and Overseerr actions, including media deletes. Do not handle Max's food logging, handyman threads or news here; direct their sender to Telegram desk: Max direct."}`,
        },
      });
      agentId = agent.id;
      writeFileSync(savedFile, JSON.stringify({ agentId }), { mode: 0o600 });
    }
    chats.set(agentId, chatId);
    return agentId;
  }
  function agentFor(chatId: number) {
    let agent = agents.get(chatId);
    if (!agent) {
      agent = create(chatId).catch((error: unknown) => { agents.delete(chatId); throw error; });
      agents.set(chatId, agent);
    }
    return agent;
  }
  return { agentFor, chatFor: (agentId) => chats.get(agentId) };
}
