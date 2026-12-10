import { defineTool } from "@earendil-works/pi-coding-agent";
import type { BotId, ServerEvent } from "@pibot/protocol";
import { Type } from "typebox";
import { throwIfAborted } from "../abort.js";
import { cardRoomFor, type PendingScope } from "../rooms/turn-context.js";
import type { CardsRepo, StoredCard } from "../store/cards-repo.js";
import { clipText } from "../follow-up.js";
import { CARD_ANSWER_PREFIX, openCardResult, type CardWake } from "./owner-card.js";

/**
 * Question card. Shape from rakazo's ask_user (Apache-2.0, same pi kernel): one question, 2–4
 * unique options, the owner picks one or types something else. Re-implemented; no code copied.
 *
 * The card ends the bot's turn (see owner-card.ts). It stands for the owner's next reply: any
 * new message from the owner in that chat or group voids it, and an answer reaches the bot as a
 * hidden message that starts its next turn.
 */
export const ASK_USER_TOOL_NAME = "ask_user";
export const ASK_USER_QUESTION_MAX = 240;
export const ASK_USER_OPTION_MAX = 80;
export const ASK_USER_ANSWER_MAX = 500;
export const ASK_USER_MIN_OPTIONS = 2;
export const ASK_USER_MAX_OPTIONS = 4;
/** What the model reads as the tool result: the turn is over and the answer comes later. */
export const ASK_USER_OPEN_RESULT = "选项卡已发出，这一轮到此结束。用户的选择会作为下一条消息送来；用户要是直接说了别的，这张卡就作废。";

const askUserSchema = Type.Object({
  question: Type.String({ description: "要问用户的那句话，一句话问清楚，别把背景塞进去" }),
  options: Type.Array(Type.String({ description: "一个选项，短到一眼能读完" }), {
    description: "2 到 4 个互不相同的选项",
    minItems: ASK_USER_MIN_OPTIONS,
    maxItems: ASK_USER_MAX_OPTIONS,
  }),
});

export interface AskUserGateOptions {
  repo: CardsRepo;
  onEvent?: (event: ServerEvent) => void;
  /** Start the bot's next turn with the owner's answer, where the card was raised. */
  wake?: CardWake;
  now?: () => number;
}

type AskCard = Extract<StoredCard, { kind: "ask" }>;

function askRequest(card: AskCard): Extract<ServerEvent, { type: "ask.request" }> {
  return {
    type: "ask.request",
    askId: card.id,
    botId: card.botId,
    question: card.question,
    options: [...card.options],
    ...(card.roomId !== undefined ? { roomId: card.roomId } : {}),
  };
}

/** The hidden message an answer reaches the bot as. */
export function askAnswerText(question: string, answer: string): string {
  return `${CARD_ANSWER_PREFIX}用户回答了选项卡「${clipText(question, 60)}」：${answer}`;
}

/** Trim, drop empties, reject duplicates / overlong items. */
export function normalizeAskOptions(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const options: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") return undefined;
    const text = item.trim();
    if (text === "" || text.length > ASK_USER_OPTION_MAX) return undefined;
    if (seen.has(text)) return undefined;
    seen.add(text);
    options.push(text);
  }
  if (options.length < ASK_USER_MIN_OPTIONS || options.length > ASK_USER_MAX_OPTIONS) return undefined;
  return options;
}

/** Trim; reject empty or overlong answers. Custom text is allowed. */
export function normalizeAskAnswer(raw: string): string | undefined {
  const text = raw.trim();
  if (text === "" || text.length > ASK_USER_ANSWER_MAX) return undefined;
  return text;
}

export class AskUserGate {
  private readonly repo: CardsRepo;
  private readonly onEvent: (event: ServerEvent) => void;
  private readonly wake: CardWake;
  private readonly now: () => number;

  constructor(options: AskUserGateOptions) {
    this.repo = options.repo;
    this.onEvent = options.onEvent ?? (() => undefined);
    this.wake = options.wake ?? (() => undefined);
    this.now = options.now ?? Date.now;
  }

  /** Put the card up and return; it stays open across turns, reloads and restarts. */
  open(input: { botId: BotId; askId: string; question: string; options: readonly string[] }): void {
    const roomId = cardRoomFor(input.botId);
    const card = this.repo.create({
      kind: "ask",
      id: input.askId,
      botId: input.botId,
      ...(roomId !== undefined ? { roomId } : {}),
      question: input.question,
      options: [...input.options],
      createdAt: this.now(),
    });
    if (card.kind === "ask") this.onEvent(askRequest(card));
  }

  /** Human answer from the card (an option or their own text). False if already settled or empty/overlong. */
  resolve(id: string, answer: string): boolean {
    const card = this.repo.get(id);
    const picked = normalizeAskAnswer(answer);
    if (card?.kind !== "ask" || card.status !== "open" || picked === undefined) return false;
    if (!this.repo.settle(id, "answered", picked, this.now())) return false;
    this.onEvent({ type: "ask.resolved", askId: id, answer: picked, decision: "answered" });
    this.wake(
      { botId: card.botId, ...(card.roomId !== undefined ? { roomId: card.roomId } : {}) },
      askAnswerText(card.question, picked),
    );
    return true;
  }

  /**
   * The owner wrote in the bot's chat instead of picking (or reset it): its open questions are
   * void. `scope` "private": only the bot's own chat's cards; "all": the groups' too.
   */
  skipPending(botId: string, scope: PendingScope = "all"): number {
    return this.skip((card) => card.botId === botId && (scope === "all" || card.roomId === undefined));
  }

  /** The owner wrote in this group (or it was reset): every question its turns asked is void. */
  skipRoom(roomId: string): number {
    return this.skip((card) => card.roomId === roomId);
  }

  /** Open cards as the events that opened them, oldest first. */
  openRequests(): Array<Extract<ServerEvent, { type: "ask.request" }>> {
    return this.openCards().map(askRequest);
  }

  /** The stored card for a tool call id, for history to show how it ended. */
  card(id: string): AskCard | undefined {
    const card = this.repo.get(id);
    return card?.kind === "ask" ? card : undefined;
  }

  private openCards(): AskCard[] {
    return this.repo.listOpen().filter((card): card is AskCard => card.kind === "ask");
  }

  private skip(match: (card: AskCard) => boolean): number {
    let skipped = 0;
    for (const card of this.openCards()) {
      if (!match(card) || !this.repo.settle(card.id, "skipped", undefined, this.now())) continue;
      this.onEvent({ type: "ask.resolved", askId: card.id, decision: "skipped" });
      skipped += 1;
    }
    return skipped;
  }
}

export function createAskUserGate(options: AskUserGateOptions): AskUserGate {
  return new AskUserGate(options);
}

export interface AskUserToolDeps {
  botId: BotId;
  gate: Pick<AskUserGate, "open">;
}

export function createAskUserTool(deps: AskUserToolDeps) {
  return defineTool({
    name: ASK_USER_TOOL_NAME,
    label: "问用户",
    description: [
      "向用户出示一张选项卡，这一轮随即结束；用户的选择会作为下一条消息送来，用户直接说别的则卡作废。question 不超过",
      `${String(ASK_USER_QUESTION_MAX)} 字；options 为 ${String(ASK_USER_MIN_OPTIONS)} 到 ${String(ASK_USER_MAX_OPTIONS)} 个互不相同的短选项，每项不超过 ${String(ASK_USER_OPTION_MAX)} 字。`,
      "用户会点选一项，也可以自己写答案（不要把「其他」做成选项）。",
      "只在缺了这个选择就做不下去时用；要用户提供名字、地址、密钥这类内容就直接问，或用 request_secret。",
    ].join(""),
    parameters: askUserSchema,
    async execute(toolCallId, params, signal) {
      throwIfAborted(signal);
      const question = params.question.trim();
      if (question === "" || question.length > ASK_USER_QUESTION_MAX) {
        throw new Error(`问题不能为空，且不超过 ${String(ASK_USER_QUESTION_MAX)} 字。`);
      }
      const options = normalizeAskOptions(params.options);
      if (options === undefined) {
        throw new Error(
          `需要 ${String(ASK_USER_MIN_OPTIONS)} 到 ${String(ASK_USER_MAX_OPTIONS)} 个互不相同的选项，每项不超过 ${String(ASK_USER_OPTION_MAX)} 字。`,
        );
      }
      deps.gate.open({ botId: deps.botId, askId: toolCallId, question, options });
      return openCardResult(ASK_USER_OPEN_RESULT);
    },
  });
}
