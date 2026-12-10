import type { ChatMessage } from "@pibot/protocol";

type Identity = Pick<ChatMessage, "liveId" | "clientId" | "clientIds">;

/** Optional metadata on pi's message JSON; old transcripts simply have none. */
export function messageIdentityOf(message: unknown): Identity {
  if (typeof message !== "object" || message === null || !("pibotIdentity" in message)) return {};
  const data = message.pibotIdentity;
  if (typeof data !== "object" || data === null) return {};
  const liveId = "liveId" in data && typeof data.liveId === "string" ? data.liveId : undefined;
  const ids = "clientIds" in data && Array.isArray(data.clientIds)
    ? data.clientIds.filter((id: unknown): id is string => typeof id === "string" && id !== "") : [];
  return {
    ...(liveId !== undefined ? { liveId } : {}),
    ...(ids[0] !== undefined ? { clientId: ids[0] } : {}),
    ...(ids.length > 1 ? { clientIds: ids } : {}),
  };
}

/** pi 1.4 persists this same object after message_end listeners (core/agent-session.js). */
export function stampMessageIdentity(message: object, liveId: string, clientIds: string[] = [], jobResultIds: string[] = []): void {
  Object.assign(message, { pibotIdentity: {
    liveId,
    ...(clientIds.length > 0 ? { clientIds } : {}),
    ...(jobResultIds.length > 0 ? { jobResultIds } : {}),
  } });
}

/** Internal outbox identities; never inferred from result text or exposed as client IDs. */
export function jobResultIdsOf(message: unknown): string[] {
  if (typeof message !== "object" || message === null || !("pibotIdentity" in message)) return [];
  const identity = message.pibotIdentity;
  if (typeof identity !== "object" || identity === null || !("jobResultIds" in identity) || !Array.isArray(identity.jobResultIds)) return [];
  return identity.jobResultIds.filter((id: unknown): id is string => typeof id === "string" && id !== "");
}
