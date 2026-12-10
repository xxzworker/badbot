import type { OpenCardRequest, ToolCallView } from "@pibot/protocol";
import type { ApprovalControllerLike, AskUserControllerLike, OwnerCardStateLike, SecretRequestControllerLike } from "./contracts.js";

export interface CardGates {
  approvalGate?: ApprovalControllerLike;
  askUserGate?: AskUserControllerLike;
  secretGate?: SecretRequestControllerLike;
}

/** One conversation: the bot's own chat, or a group. */
export type CardPlace = { botId: string } | { roomId: string };

function inPlace(request: OpenCardRequest, place: CardPlace): boolean {
  if ("roomId" in place) return request.roomId === place.roomId;
  return request.botId === place.botId && request.roomId === undefined;
}

/** Cards of one conversation still waiting for the owner, oldest kind first: approvals, questions, keys. */
export function openCards(gates: CardGates, place: CardPlace): OpenCardRequest[] {
  const all: OpenCardRequest[] = [
    ...(gates.approvalGate?.openRequests?.() ?? []),
    ...(gates.askUserGate?.openRequests?.() ?? []),
    ...(gates.secretGate?.openRequests?.() ?? []),
  ];
  return all.filter((request) => inPlace(request, place));
}

/** The row of a card tool, as the card ended (or "running" while it is open). */
function cardRow(tool: ToolCallView, state: OwnerCardStateLike, output: string | undefined): ToolCallView {
  const { output: _transcriptNote, endedAt, ...rest } = tool;
  if (state.status === "open") return { ...rest, status: "running" };
  const status = state.status === "skipped" ? "cancelled" : "ok";
  return { ...rest, status, ...(endedAt !== undefined ? { endedAt } : {}), ...(output !== undefined ? { output } : {}) };
}

/**
 * The transcript only knows a card tool returned "card is up"; the card store knows how it
 * ended. Rows of cards from before cards ended the turn have no stored card and stay as they are.
 * `room`: a group never sees what the owner picked (same rule as the live room stream).
 */
export function withCardState(tools: ToolCallView[], gates: CardGates, room = false): ToolCallView[] {
  return tools.map((tool) => {
    if (tool.name === "ask_user") {
      const state = gates.askUserGate?.card?.(tool.id);
      if (state === undefined) return tool;
      return cardRow(tool, state, room || state.status !== "answered" ? undefined : state.answer);
    }
    if (tool.name === "request_secret") {
      const state = gates.secretGate?.card?.(tool.id);
      if (state === undefined) return tool;
      const output = state.status === "provided" ? "已提供" : state.status === "cancelled" ? "未提供" : undefined;
      return cardRow(tool, state, output);
    }
    return tool;
  });
}
