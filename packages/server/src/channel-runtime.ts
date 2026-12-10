import type { Attachment } from "@pibot/protocol";
import type { InboundResult, TelegramChannelLike } from "./channels/telegram.js";
import type { FeishuChannelLike, FeishuConnectEvents } from "./channels/feishu.js";
import type { ChatHandlers } from "./chat.js";
import type { HttpDeps } from "./routes.js";
import type { AppStoreLike, ApprovalControllerLike, AskUserControllerLike } from "./contracts.js";
import type { FileSecretsStore } from "./secrets.js";
import { HttpError } from "./errors.js";

export interface ChannelRuntimeDependencies {
  store: AppStoreLike;
  secrets: FileSecretsStore;
  fetchFn: typeof fetch;
  dataDir: string;
  now: () => number;
  chatHandlers: ChatHandlers;
  httpDeps: HttpDeps;
  resetConversation: (botId: string) => Promise<void>;
  approvalGate?: ApprovalControllerLike;
  askUserGate?: AskUserControllerLike;
  log?: ChannelLog;
  connectEvents?: FeishuConnectEvents;
}

interface ChannelLog {
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface ChannelRuntime {
  telegram: TelegramChannelLike;
  feishu: FeishuChannelLike;
}

export async function createChannelRuntime(deps: ChannelRuntimeDependencies): Promise<ChannelRuntime> {
  const [{ createTelegramChannel }, { createFeishuChannel }] = await Promise.all([
    import("./channels/telegram.js"),
    import("./channels/feishu.js"),
  ]);
  const inboundFor =
    (origin: "telegram" | "feishu") =>
    async (input: {
      botId: string;
      text: string;
      channelMessageId?: string;
      attachments?: Attachment[];
    }): Promise<InboundResult> => {
      const result = await deps.chatHandlers.deliverUserMessage({
        botId: input.botId,
        text: input.text,
        origin,
        ...(input.channelMessageId !== undefined ? { channelMessageId: input.channelMessageId } : {}),
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
      });
      return result.ok ? { ok: true } : { ok: false, code: result.code, message: result.message };
    };

  const telegram = createTelegramChannel({
    secrets: deps.secrets,
    settings: deps.store.settings,
    fetchFn: deps.fetchFn,
    dataDir: deps.dataDir,
    now: deps.now,
    ...(deps.log !== undefined ? { log: deps.log } : {}),
    sendInbound: inboundFor("telegram"),
    resolveApproval: (id, decision) => deps.approvalGate?.resolve(id, decision) ?? false,
    resolveAsk: (id, answer) => deps.askUserGate?.resolve(id, answer) ?? false,
    resetConversation: async (botId) => {
      try {
        await deps.resetConversation(botId);
        deps.approvalGate?.forget?.(botId);
        return { ok: true };
      } catch (error) {
        if (error instanceof HttpError) return { ok: false, code: error.code, message: error.message };
        throw error;
      }
    },
    compactConversation: async (botId) => {
      const outcome = await deps.chatHandlers.handleChatCompact({ botId });
      return outcome.ok ? { ok: true } : { ok: false, code: outcome.code, message: outcome.message };
    },
    abortTurn: async (botId) => deps.chatHandlers.stopTurn(botId),
  });
  const feishu = createFeishuChannel({
    secrets: deps.secrets,
    settings: deps.store.settings,
    fetchFn: deps.fetchFn,
    dataDir: deps.dataDir,
    now: deps.now,
    ...(deps.log !== undefined ? { log: deps.log } : {}),
    sendInbound: inboundFor("feishu"),
    ...(deps.connectEvents !== undefined ? { connectEvents: deps.connectEvents } : {}),
  });
  telegram.start();
  await feishu.start();
  return { telegram, feishu };
}

