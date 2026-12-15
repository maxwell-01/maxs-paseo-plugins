import { once } from "node:events";
import { join } from "node:path";
import type { PluginHookContext, PluginLifecycleEvents, PluginSettings, PluginSettingsState } from "@getpaseo/plugin/server";
import type { bridgeSettings } from "../shared/settings.shared";
import { createIgnoredSenderLog, isAllowed } from "./allow-list.server";
import { createChatHistory } from "./chat-history.server";
import type { ChatAgents } from "./chat-agents.server";
import { createDeliveryAudit, privateTextReason } from "./delivery-audit.server";
import { describeError } from "./describe-error.server";
import { fetchAttachments } from "./attachments.server";
import { takeFollowUpChats } from "./follow-ups.server";
import { isUnsupportedContent } from "./content-kinds.server";
import { hasContentForAgent, historyEntryFor, paseoMessageId, promptFor, UNSUPPORTED_REPLY } from "./inbound.server";
import { createOffsetStore } from "./offset-store.server";
import { replyFor, type Timeline } from "./outbound.server";
import { createPendingReplies } from "./pending-replies.server";
import { planReply } from "./send-files.server";
import { createReplyQueue } from "./reply-queue.server";
import { sendReply } from "./send-reply.server";
import { runPoller } from "./poller.server";
import { createTelegramApi, redactToken, type TelegramApi, type TelegramMessage } from "./telegram-api.server";
import { type TranscribeVoice, voiceTools } from "./transcriber.server";
import { voiceNoteText } from "./voice-note.server";

type Settings = PluginSettings<typeof bridgeSettings.schema>;
type SettingsState = PluginSettingsState<typeof bridgeSettings.schema>;
type AgentHandle = ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>;
type TurnEnded = Pick<PluginLifecycleEvents["agent.turn_ended"], "agent" | "outcome" | "turnId">;

interface TimelinePage {
  entries: ReadonlyArray<{ item: Timeline[number]; turnId?: string }>;
  error: string | null;
}

export interface AgentMessenger {
  agents: {
    ref(agentId: string): Pick<AgentHandle, "send"> & { timeline: { refetch(options: { direction: "tail"; limit: number }): Promise<TimelinePage> } };
  };
}

interface BridgeOptions {
  chatAgents(templateId: string, deskModeId?: string): ChatAgents;
  settings: Settings;
  paseo: Promise<AgentMessenger>;
  dataDir: string;
  home: string;
  paseoHome: string;
  apiUrl: string;
  transcribe: TranscribeVoice;
  log(line: string): void;
}

const stopped = async () => {};
// Since Paseo 0.13 the turn_ended event carries no timeline. This many recent items reach back past a long turn.
const TIMELINE_TAIL = 200;

export function startBridge({ chatAgents, settings, paseo, dataDir, home, paseoHome, apiUrl, transcribe, log }: BridgeOptions) {
  const offsets = createOffsetStore(join(dataDir, "state.json"));
  const filesDir = join(dataDir, "files");
  const sendPolicy = { home, paseoHome, bridgeFilesDir: filesDir };
  const pending = createPendingReplies();
  const enqueueReply = createReplyQueue(dataDir);
  const audit = createDeliveryAudit(join(dataDir, "outbound", "delivery-audit.jsonl"));
  const history = createChatHistory(join(dataDir, "history"));
  function remember(chatId: number, who: string, text: string, { token, log }: { token: string; log(line: string): void }) {
    try {
      history.record(chatId, who, redactToken(text, token));
    } catch (error) {
      log(`telegram-bridge: could not write the history of chat ${chatId}: ${describeError(error)}`);
    }
  }
  let live: { api: TelegramApi; token: string; allowedChatIds: number[]; operatorChatIds: number[]; privateOperatorNames: string[]; sessions: ChatAgents; log(line: string): void } | null = null;

  function run(state: SettingsState): () => Promise<void> {
    if (state.status !== "ready") {
      log(`telegram-bridge: the settings are invalid, so the bridge is off: ${state.error}`);
      return stopped;
    }
    const { values } = state;
    const { botToken, agentId } = values;
    if (!botToken || !agentId) {
      log("telegram-bridge: set a bot token and an agent id to turn the bridge on");
      return stopped;
    }
    const deskModeId = values.deskModeId || undefined;
    const sessions = chatAgents(agentId, deskModeId);
    const api = createTelegramApi({ token: botToken, baseUrl: apiUrl });
    const redactedLog = (line: string) => log(redactToken(line, botToken));
    const logIgnored = createIgnoredSenderLog(redactedLog);
    const controller = new AbortController();
    const voiceToolPaths = voiceTools(values, home);

    const sendNotice = (chatId: number, text: string, replyTo: number) =>
      enqueueReply(chatId, async () => { await api.sendMessage(chatId, text, replyTo); });

    async function deliver(messenger: AgentMessenger, received: TelegramMessage) {
      if (!isAllowed(received, values)) return logIgnored(received);
      if (!hasContentForAgent(received)) {
        return isUnsupportedContent(received) ? sendNotice(received.chat.id, UNSUPPORTED_REPLY, received.message_id) : undefined;
      }
      let message = received;
      if (received.voice) {
        const voiceNote = await voiceNoteText(api, received.voice, transcribe, voiceToolPaths, controller.signal);
        if (!voiceNote.ok) {
          redactedLog(`telegram-bridge: could not transcribe a voice note: ${voiceNote.reason}`);
          return sendNotice(received.chat.id, "I couldn’t read that voice note. Please send it as text.", received.message_id);
        }
        message = { ...received, text: received.caption === undefined ? voiceNote.text : `${voiceNote.text}\n${received.caption}` };
      }
      const { who, text } = historyEntryFor(message);
      remember(message.chat.id, who, text, { token: botToken, log: redactedLog });
      const attachments = await fetchAttachments(api, message, filesDir, controller.signal);
      const prompt = promptFor(message, attachments, history.fileFor(message.chat.id));
      const messageId = paseoMessageId(message);
      const chatAgentId = await sessions.agentFor(message.chat.id);
      pending.add(messageId, { chatId: message.chat.id, replyTo: message.message_id });
      try {
        await messenger.agents.ref(chatAgentId).send(prompt, { messageId, activeTurnBehavior: "steer", images: attachments.images, ...(deskModeId ? { sessionMode: deskModeId } : {}) });
      } catch (error) {
        pending.forget(messageId);
        redactedLog(`telegram-bridge: could not reach agent ${chatAgentId}: ${describeError(error)}`);
        await sendNotice(message.chat.id, "I couldn’t process that message. Please try again.", message.message_id)
          .catch((sendError: unknown) => redactedLog(`telegram-bridge: could not tell chat ${message.chat.id}: ${describeError(sendError)}`));
      }
    }

    async function poll() {
      const messenger = await Promise.race([paseo, once(controller.signal, "abort").then(() => null)]);
      if (!messenger) return;
      await Promise.all(values.allowedChatIds.map((chatId) => sessions.agentFor(chatId)));
      await runPoller({ api, offsets, onMessage: async (message) => { await deliver(messenger, message); }, log: redactedLog, signal: controller.signal });
    }

    live = { api, token: botToken, allowedChatIds: values.allowedChatIds, operatorChatIds: values.operatorChatIds, privateOperatorNames: values.privateOperatorNames, sessions, log: redactedLog };
    const polling = poll().catch((error: unknown) => redactedLog(`telegram-bridge: polling stopped: ${describeError(error)}`));
    return async () => {
      live = null;
      controller.abort();
      await polling;
    };
  }

  const posting = new Set<Promise<void>>();

  async function postReplies({ agent, outcome, turnId }: TurnEnded) {
    const current = live;
    if (!current || !turnId) return;
    const chatId = current.sessions.chatFor(agent.id);
    if (chatId === undefined || !current.allowedChatIds.includes(chatId)) return;
    await enqueueReply(chatId, () => postReply(current, outcome, agent.id, chatId, turnId));
  }

  async function readTimeline(agentId: string, turnId: string): Promise<Timeline> {
    const messenger = await paseo;
    const page = await messenger.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: TIMELINE_TAIL });
    if (page.error) throw new Error(`could not read the timeline of agent ${agentId}: ${page.error}`);
    return page.entries.filter((entry) => entry.turnId === turnId).map((entry) => entry.item);
  }

  async function postReply(current: NonNullable<typeof live>, outcome: TurnEnded["outcome"], agentId: string, chatId: number, turnId: string) {
    const timeline = await readTimeline(agentId, turnId);
    const deliveryHeader = `[[telegram-delivery: ${chatId}]]`;
    const addressedToChat = (text: string) => text.split("\n", 1)[0].trim() === deliveryHeader;
    const digestDate = (text: string) => addressedToChat(text)
      ? /^\[\[telegram-digest: (\d{4}-\d{2}-\d{2})\]\]$/.exec(text.split("\n", 2)[1]?.trim() ?? "")?.[1]
      : undefined;
    const inbound = timeline.flatMap((item) => {
      if (item.type === "user_message") return [{
        telegram: pending.belongsTo(item.messageId, chatId),
        relay: addressedToChat(item.text),
        digest: digestDate(item.text),
      }];
      if (item.type === "tool_call" && item.agentMessage) return [{
        telegram: false,
        relay: item.agentMessage.event === "message" && addressedToChat(item.agentMessage.text),
        digest: item.agentMessage.event === "message" ? digestDate(item.agentMessage.text) : undefined,
      }];
      return [];
    });
    const targets: Array<{ chatId: number; replyTo?: number }> = pending.takeAnsweredBy(timeline).filter((target) => target.chatId === chatId);
    if (inbound.length === 0 || inbound.some(({ telegram, relay }) => !telegram && !relay)) return;
    const digestDates = inbound.flatMap(({ digest }) => digest === undefined ? [] : [digest]);
    const date = digestDates[0];
    if (date && (digestDates.length !== 1 || audit.started(chatId, date))) {
      audit.record("digest-duplicate", chatId, { date });
      return;
    }
    if (date && outcome.kind !== "completed") {
      audit.record("digest-blocked", chatId, { date, reason: "turn-incomplete" });
      return;
    }
    const answer = outcome.kind === "failed" ? "I couldn’t complete that request. Please try again." : replyFor(outcome, timeline);
    const { text, chatIds, sections } = takeFollowUpChats(answer);
    for (const routeChatId of chatIds) {
      if (routeChatId !== chatId) current.log(`telegram-bridge: dropped route to chat ${routeChatId}: this turn answers another chat`);
    }
    if (targets.length === 0 && inbound.some(({ relay }) => relay) && (chatIds.length === 0 || chatIds.includes(chatId))) targets.push({ chatId });
    await Promise.all(targets.map(async (target) => {
      const body = sections.size > 0
        ? [text, sections.get(target.chatId) ?? ""].filter(Boolean).join("\n\n")
        : text;
      if (!body) return;
      const reason = privateTextReason(body, current.operatorChatIds.includes(target.chatId) ? [] : current.privateOperatorNames);
      if (reason) {
        audit.record(date ? "digest-blocked" : "privacy-blocked", target.chatId, { date, reason });
        current.log(`telegram-bridge: blocked outgoing reply to chat ${target.chatId} (${reason})`);
        return;
      }
      const plan = await planReply(redactToken(body, current.token), sendPolicy);
      if (date) audit.record("digest-start", target.chatId, { date });
      let part = 0;
      await sendReply(current.api, target, plan, (messageId, sentText) => {
        remember(target.chatId, "agent", `[message_id: ${messageId}] ${sentText}`, current);
        if (date) audit.record("digest-part", target.chatId, { date, part: ++part, messageId });
      }).then(() => {
        if (date) audit.record("digest-finish", target.chatId, { date, parts: part });
      }).catch((error: unknown) => {
        if (date) audit.record("digest-blocked", target.chatId, { date, reason: "send-failed" });
        current.log(`telegram-bridge: could not post the reply to chat ${target.chatId}: ${describeError(error)}`);
      });
    }));
  }

  let stopCurrent = stopped;
  let switching = Promise.resolve();
  function restartWithLatestSettings() {
    switching = switching.then(async () => {
      await stopCurrent();
      stopCurrent = run(await settings.read());
    }).catch((error: unknown) => log(`telegram-bridge: could not read the settings: ${describeError(error)}`));
    return switching;
  }

  const unsubscribe = settings.subscribe(restartWithLatestSettings);
  void restartWithLatestSettings();
  function onTurnEnded(event: TurnEnded): Promise<void> {
    const post = postReplies(event).catch((error: unknown) => log(`telegram-bridge: could not post a reply: ${describeError(error)}`));
    posting.add(post);
    void post.finally(() => posting.delete(post));
    return post;
  }

  async function stop() {
    unsubscribe();
    await switching;
    await stopCurrent();
    await Promise.all(posting);
  }
  return { stop, onTurnEnded };
}
