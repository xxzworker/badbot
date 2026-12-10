import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The group turn currently using each bot's shared session.
 * Background work started in a room (bash background, subagents, ask_bot) reads this so its
 * result reports back there. Per bot: a bot runs one turn at a time, but rooms run in parallel.
 */
const active = new Map<string, string>();

export function enterRoomTurn(botId: string, roomId: string): () => void {
  active.set(botId, roomId);
  return () => {
    if (active.get(botId) === roomId) active.delete(botId);
  };
}

export function roomTurnFor(botId: string): string | undefined {
  return active.get(botId);
}

/**
 * The conversation background work belongs to, carried along the task's own async calls: a task
 * started in a group keeps raising its cards there after the turn that started it is over, and a
 * task started in the private chat keeps them private while a group turn runs beside it.
 * `null` means the private chat. A per-bot map could not tell two tasks of one bot apart.
 */
const background = new AsyncLocalStorage<{ roomId: string | null }>();

/** Run a background task as part of `roomId` (undefined: the private chat). */
export function runInBackgroundRoom<T>(roomId: string | undefined, task: () => T): T {
  return background.run({ roomId: roomId === undefined || roomId === "" ? null : roomId }, task);
}

/**
 * Where a card raised right now belongs: the background task raising it says so itself;
 * otherwise it is the group turn that owns the session, if any. Cards only — what a private
 * chat's turn does is still roomTurnFor's business.
 */
export function cardRoomFor(botId: string): string | undefined {
  const task = background.getStore();
  if (task !== undefined) return task.roomId ?? undefined;
  return active.get(botId);
}

/**
 * Group turns the owner stopped while they were still waiting for the bot's shared session.
 * The session reads this mark once it gets its place, so a stopped turn never calls the model
 * (aborting the session instead would end whatever it is running for another room).
 */
const stopped = new Set<string>();

function stopKey(botId: string, roomId: string): string {
  return `${botId}:${roomId}`;
}

/** Mark this room's waiting turn as stopped; the session throws the mark away when it gets there. */
export function stopWaitingRoomTurn(botId: string, roomId: string): void {
  stopped.add(stopKey(botId, roomId));
}

/** True once for a turn that was stopped while it waited; the mark is spent. */
export function takeStoppedRoomTurn(botId: string, roomId: string): boolean {
  return stopped.delete(stopKey(botId, roomId));
}

/** A fresh turn for this room: an older stop mark would cancel it by mistake. */
export function forgetStoppedRoomTurn(botId: string, roomId: string): void {
  stopped.delete(stopKey(botId, roomId));
}

/**
 * Which open cards an owner action settles.
 * - "all": a stop, or a message that ends the bot's turn — every card of that bot goes.
 * - "private": the owner wrote in the private chat. A card the group is waiting on keeps
 *   waiting; only the bot's own chat answers with "moved on".
 */
export type PendingScope = "all" | "private";
