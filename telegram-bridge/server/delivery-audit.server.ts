import { appendFileSync, readFileSync } from "node:fs";

const INTERNAL_TEXT = [
  ["control-status", /\bsafe point\b|^\s*(?:paused|working|resolved|needs-decision|blocked)\s*:/im],
  ["agent-id", /\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\bagent(?:[ _-]+id)?[ :#]+[\da-f]{7,}\b/i],
  ["tool-error", /\b(?:permission stream closed|waiting on a permission prompt|tool permission (?:denied|required)|configuration_incomplete|tool call failed|mcp__\w+)\b/i],
  ["internal-route", /\[\[telegram-(?:delivery|digest):|^\s*\[cross-daemon [\da-f]+\]/im],
] as const;

export function privateTextReason(text: string, privateNames: string[]): string | undefined {
  const bodyWithoutLinks = text.replace(/https?:\/\/[^\s)]+/gi, "");
  const internal = INTERNAL_TEXT.find(([, pattern]) => pattern.test(bodyWithoutLinks))?.[0];
  if (internal) return internal;
  const words = ` ${(text.match(/[\p{L}\p{N}_]+/gu) ?? []).join(" ")} `;
  if (privateNames.some((name) => words.includes(` ${name} `))) return "operator-name";
}

export function createDeliveryAudit(path: string) {
  return {
    record(event: string, chatId: number, data: Record<string, string | number | undefined> = {}) {
      appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), event, chatId, ...data }) + "\n", { mode: 0o600 });
    },
    started(chatId: number, date: string) {
      let history: string;
      try {
        history = readFileSync(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      return history.split("\n").filter(Boolean).some((line) => {
        const record = JSON.parse(line);
        return record.event === "digest-start" && record.chatId === chatId && record.date === date;
      });
    },
  };
}
