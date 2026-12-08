import { takeMarkedLines } from "./marked-lines.server";

const FOLLOW_UP_LINE = /^\s*\[\[telegram:\s*(-?\d+)\s*\]\]\s*$/;

export function takeFollowUpChats(reply: string): { text: string; chatIds: number[]; sections: Map<number, string> } {
  const { text, values } = takeMarkedLines(reply, FOLLOW_UP_LINE);
  const sections = new Map<number, string>();
  let chatId: number | undefined;
  let inCodeBlock = false;
  const prefix: string[] = [];
  for (const line of reply.split("\n")) {
    if (/^\s*```/.test(line)) inCodeBlock = !inCodeBlock;
    const match = inCodeBlock ? null : FOLLOW_UP_LINE.exec(line);
    if (match) {
      chatId = Number(match[1]);
    } else if (chatId === undefined) {
      prefix.push(line);
    } else {
      sections.set(chatId, `${sections.get(chatId) ?? ""}\n${line}`.trim());
    }
  }
  const hasSections = [...sections.values()].some(Boolean);
  return { text: hasSections ? prefix.join("\n").trim() : text, chatIds: [...new Set(values.map(Number))], sections: hasSections ? sections : new Map() };
}
