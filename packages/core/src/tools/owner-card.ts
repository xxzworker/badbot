import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { stripSteerPrefix } from "../steer.js";

/**
 * ask_user and request_secret end the bot's turn instead of waiting inside it: the tool returns at once, the
 * card stays open on its own, and the owner's answer starts the bot's next turn as a hidden
 * message with this prefix. No timer, so a card can wait through a reload, a restart or a day.
 */
export const CARD_ANSWER_PREFIX = "[CARD] ";

/** A hidden card answer: the card itself already shows it, so the chat never draws it. */
export function isCardAnswerText(text: string): boolean {
  return stripSteerPrefix(text.trimStart()).startsWith(CARD_ANSWER_PREFIX.trimEnd());
}

/** Where a card was raised and its answer goes back to. */
export interface CardTarget {
  botId: string;
  /** The group whose turn raised the card; absent for the bot's own chat. */
  roomId?: string;
}

/** Hands a card answer to the bot where the card was raised; it starts the bot's next turn. */
export type CardWake = (target: CardTarget, text: string) => void;

/** The tool result of a card that is now open; `cardOpen` keeps its tool row open in the UI. */
export function openCardResult(text: string): AgentToolResult<{ text: string; cardOpen: true }> {
  return { content: [{ type: "text", text }], details: { text, cardOpen: true }, terminate: true };
}

/** True for a tool result written by openCardResult. */
export function isOpenCardResult(result: unknown): boolean {
  if (typeof result !== "object" || result === null) return false;
  const details = (result as { details?: unknown }).details;
  return typeof details === "object" && details !== null && (details as { cardOpen?: unknown }).cardOpen === true;
}
