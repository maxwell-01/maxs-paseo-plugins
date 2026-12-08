import { basename } from "node:path";
import { describeError } from "./describe-error.server";
import { splitForTelegram } from "./outbound.server";
import type { FileToSend } from "./send-files.server";
import { type TelegramApi, TelegramApiError } from "./telegram-api.server";

const BAD_REQUEST = 400;

async function sendFile(api: TelegramApi, chatId: number, { kind, path }: FileToSend, replyTo: number | undefined) {
  if (kind === "photo") {
    try {
      return await api.sendFile(chatId, "photo", path, replyTo);
    } catch (error) {
      if (!(error instanceof TelegramApiError && error.status === BAD_REQUEST)) throw error;
    }
  }
  return await api.sendFile(chatId, "document", path, replyTo);
}

export async function sendReply(api: TelegramApi, { chatId, replyTo }: { chatId: number; replyTo?: number }, { body, files }: { body: string; files: FileToSend[] }, record: (messageId: number, text: string) => void = () => {}) {
  let threadTo: number | undefined = replyTo;
  for (const chunk of splitForTelegram(body)) {
    record(await api.sendMessage(chatId, chunk, threadTo), chunk);
    threadTo = undefined;
  }
  const failures: string[] = [];
  for (const file of files) {
    let messageId: number;
    try {
      messageId = await sendFile(api, chatId, file, threadTo);
      threadTo = undefined;
    } catch (error) {
      failures.push(`Could not send ${file.path}: ${describeError(error)}`);
      continue;
    }
    record(messageId, `[attached: ${basename(file.path)}]`);
  }
  if (failures.length > 0) {
    const text = failures.join("\n\n");
    record(await api.sendMessage(chatId, text, threadTo), text);
  }
}
