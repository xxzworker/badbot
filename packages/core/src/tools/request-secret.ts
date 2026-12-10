import { defineTool } from "@earendil-works/pi-coding-agent";
import type { BotId, ServerEvent } from "@pibot/protocol";
import { Type } from "typebox";
import { throwIfAborted } from "../abort.js";
import { normalizeSite } from "./secure-fill.js";
import { cardRoomFor, type PendingScope } from "../rooms/turn-context.js";
import type { CardsRepo, StoredCard } from "../store/cards-repo.js";
import { CARD_ANSWER_PREFIX, openCardResult, type CardWake } from "./owner-card.js";

/**
 * Masked secret input request card.
 * The model asks for an API key or password; the user enters it into a masked card; the server
 * writes the secret directly to the secrets store, and the model only learns whether it was
 * provided. The secret value NEVER enters the chat transcript, session history, logs, or events.
 *
 * The card ends the bot's turn (see owner-card.ts) and, unlike a question, survives the owner
 * writing about something else: it stays open until submitted, cancelled or the chat is reset.
 * Either outcome reaches the bot as a hidden message that starts its next turn.
 */
export const REQUEST_SECRET_TOOL_NAME = "request_secret";
export const REQUEST_SECRET_KEY_MAX = 120;
export const REQUEST_SECRET_REASON_MAX = 300;
export const REQUEST_SECRET_PROVIDED_RESULT = "已提供";
export const REQUEST_SECRET_NOT_PROVIDED_RESULT = "未提供";
/** What the model reads as the tool result: the turn is over and the outcome comes later. */
export const REQUEST_SECRET_OPEN_RESULT = "密钥卡已发出，这一轮到此结束。用户提交或取消后你会收到一条消息再继续；中间用户说别的，卡仍然有效。";

const requestSecretSchema = Type.Object({
  keyName: Type.String({
    description: "密钥名称或环境变量名，如 GITHUB_TOKEN、OPENAI_API_KEY；一次只要一个值，要两样就分两次",
  }),
  reason: Type.Optional(Type.String({ description: "向用户说明为何需要此密钥，别写别的内容" })),
  site: Type.Optional(
    Type.String({ description: "网站登录用的账号密码必填：只允许在此网站填写，如 github.com" }),
  ),
});

export interface SecretRequestGateOptions {
  repo: CardsRepo;
  onEvent?: (event: ServerEvent) => void;
  onSaveSecret?: (keyName: string, value: string, site?: string) => Promise<void> | void;
  /** Start the bot's next turn with the outcome, where the card was raised. */
  wake?: CardWake;
  now?: () => number;
}

type SecretCard = Extract<StoredCard, { kind: "secret" }>;

/** The card has no site field; the owner reads the binding in the reason. */
function cardReason(reason: string | undefined, site: string | undefined): string | undefined {
  const siteNote = site === undefined ? undefined : `仅用于 ${site}`;
  if (reason === undefined) return siteNote;
  return siteNote === undefined ? reason : `${reason}（${siteNote}）`;
}

function secretRequest(card: SecretCard): Extract<ServerEvent, { type: "secret.request" }> {
  const reason = cardReason(card.reason, card.site);
  return {
    type: "secret.request",
    secretId: card.id,
    botId: card.botId,
    keyName: card.keyName,
    ...(reason !== undefined ? { reason } : {}),
    ...(card.roomId !== undefined ? { roomId: card.roomId } : {}),
  };
}

/** The hidden message the outcome reaches the bot as; never the value. */
export function secretOutcomeText(keyName: string, provided: boolean): string {
  return provided
    ? `${CARD_ANSWER_PREFIX}用户在密钥卡里提供了 ${keyName}，已存进密钥库（${REQUEST_SECRET_PROVIDED_RESULT}）：直接用这个名字，别在回复里重复它。`
    : `${CARD_ANSWER_PREFIX}用户取消了密钥卡，没有提供 ${keyName}（${REQUEST_SECRET_NOT_PROVIDED_RESULT}）。`;
}

export class SecretRequestGate {
  private readonly repo: CardsRepo;
  private readonly onEvent: (event: ServerEvent) => void;
  private readonly onSaveSecret?: ((keyName: string, value: string, site?: string) => Promise<void> | void) | undefined;
  private readonly wake: CardWake;
  private readonly now: () => number;
  private readonly resolving = new Set<string>();

  constructor(options: SecretRequestGateOptions) {
    this.repo = options.repo;
    this.onEvent = options.onEvent ?? (() => undefined);
    this.onSaveSecret = options.onSaveSecret;
    this.wake = options.wake ?? (() => undefined);
    this.now = options.now ?? Date.now;
  }

  /** Put the card up and return; it stays open across turns, messages, reloads and restarts. */
  open(input: { botId: BotId; secretId: string; keyName: string; reason?: string; site?: string }): void {
    const roomId = cardRoomFor(input.botId);
    const card = this.repo.create({
      kind: "secret",
      id: input.secretId,
      botId: input.botId,
      ...(roomId !== undefined ? { roomId } : {}),
      keyName: input.keyName,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.site !== undefined ? { site: input.site } : {}),
      createdAt: this.now(),
    });
    if (card.kind === "secret") this.onEvent(secretRequest(card));
  }

  /**
   * Settle an open secret card. If provided, writes the secret via onSaveSecret first; neither
   * the value nor any derivative is stored on the card or broadcast.
   */
  async resolve(id: string, options: { decision?: "provided" | "cancelled"; value?: string }): Promise<boolean> {
    if (this.resolving.has(id)) return false;
    const card = this.repo.get(id);
    if (card?.kind !== "secret" || card.status !== "open") return false;
    const value = options.value;
    const decision = options.decision ?? (value !== undefined && value.trim() !== "" ? "provided" : "cancelled");
    // A second tab must not overwrite the value or cancel the card during its async save.
    this.resolving.add(id);
    try {
      if (decision === "provided") {
        if (value === undefined || value.trim() === "") return false;
        if (this.onSaveSecret) await this.onSaveSecret(card.keyName, value, card.site);
      }
      if (!this.repo.settle(id, decision, undefined, this.now())) return false;
      this.onEvent({ type: "secret.resolved", secretId: id, decision });
      this.wake(
        { botId: card.botId, ...(card.roomId !== undefined ? { roomId: card.roomId } : {}) },
        secretOutcomeText(card.keyName, decision === "provided"),
      );
      return true;
    } finally {
      this.resolving.delete(id);
    }
  }

  /**
   * The chat was reset (or the bot removed): its open cards go, without waking anyone. A new
   * message does not land here — a secret card outlives the owner talking about something else.
   * `scope` "private": only the bot's own chat's cards; "all": the groups' too.
   */
  skipPending(botId: string, scope: PendingScope = "all"): number {
    return this.skip((card) => card.botId === botId && (scope === "all" || card.roomId === undefined));
  }

  /** The group was reset or deleted: the cards its turns opened go. */
  skipRoom(roomId: string): number {
    return this.skip((card) => card.roomId === roomId);
  }

  /** Open cards as the events that opened them, oldest first. */
  openRequests(): Array<Extract<ServerEvent, { type: "secret.request" }>> {
    return this.openCards().map(secretRequest);
  }

  /** The stored card for a tool call id, for history to show how it ended. */
  card(id: string): SecretCard | undefined {
    const card = this.repo.get(id);
    return card?.kind === "secret" ? card : undefined;
  }

  private openCards(): SecretCard[] {
    return this.repo.listOpen().filter((card): card is SecretCard => card.kind === "secret");
  }

  private skip(match: (card: SecretCard) => boolean): number {
    let skipped = 0;
    for (const card of this.openCards()) {
      if (!match(card) || !this.repo.settle(card.id, "skipped", undefined, this.now())) continue;
      this.onEvent({ type: "secret.resolved", secretId: card.id, decision: "skipped" });
      skipped += 1;
    }
    return skipped;
  }
}

export function createRequestSecretGate(options: SecretRequestGateOptions): SecretRequestGate {
  return new SecretRequestGate(options);
}

export interface RequestSecretToolDeps {
  botId: BotId;
  gate: Pick<SecretRequestGate, "open">;
}

export function createRequestSecretTool(deps: RequestSecretToolDeps) {
  return defineTool({
    name: REQUEST_SECRET_TOOL_NAME,
    label: "请求密钥",
    description: [
      "弹一张遮罩输入卡向用户要一个密钥或密码，这一轮随即结束，用户提交或取消后你会收到消息再继续：keyName 为密钥名称或环境变量名（不超过 ",
      `${String(REQUEST_SECRET_KEY_MAX)} 字），reason 可选，说明用途（不超过 ${String(REQUEST_SECRET_REASON_MAX)} 字）。`,
      "值由服务端直接写入密钥库，不会进入聊天记录或你的上下文，你只会知道「已提供」或「未提供」：得到后直接用密钥名，别在回复里重复它。",
      "登录网站要账号密码时传 site；名字、地址这类非密信息不要用这张卡，直接问。",
    ].join(""),
    parameters: requestSecretSchema,
    async execute(toolCallId, params, signal) {
      throwIfAborted(signal);
      const keyName = (params.keyName ?? "").trim();
      if (keyName === "" || keyName.length > REQUEST_SECRET_KEY_MAX) {
        throw new Error(`密钥名称不能为空，且不超过 ${String(REQUEST_SECRET_KEY_MAX)} 字。`);
      }
      const rawReason = params.reason?.trim();
      const reason = rawReason && rawReason.length > 0 ? rawReason.slice(0, REQUEST_SECRET_REASON_MAX) : undefined;
      const site = params.site === undefined ? undefined : normalizeSite(params.site);
      if (params.site !== undefined && params.site.trim() !== "" && site === undefined) {
        throw new Error("site 需要是网站域名，如 github.com。");
      }
      deps.gate.open({
        botId: deps.botId,
        secretId: toolCallId,
        keyName,
        ...(reason !== undefined ? { reason } : {}),
        ...(site !== undefined ? { site } : {}),
      });
      return openCardResult(REQUEST_SECRET_OPEN_RESULT);
    },
  });
}
