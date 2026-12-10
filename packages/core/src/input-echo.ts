import type { ImageContent } from "@earendil-works/pi-ai";
import type { Attachment, ServerEvent } from "@pibot/protocol";
import { isBotInboundText } from "./follow-up.js";
import { USER_ATTACHMENTS_CUSTOM_TYPE } from "./history.js";
import { consumesJobResult } from "./jobs/private-result-receipt.js";
import { stampMessageIdentity } from "./message-identity.js";
import { STREAMED_KEEP, type Lane } from "./session-events.js";
import type { PiSessionLike } from "./session-runtime.js";

export interface UnechoedAttachment {
  text: string;
  attachments: Attachment[];
  clientIds: string[];
  jobResultIds: string[];
  imageCount: number;
}

export interface InputEchoDeps {
  session: Pick<PiSessionLike, "sessionManager">;
  roomId: () => string | undefined;
  lane: () => Lane;
}

export interface InputEcho {
  expectAttachments(
    sentText: string,
    attachments: Attachment[] | undefined,
    clientIds?: string[],
    images?: ImageContent[],
    jobResultIds?: string[],
  ): UnechoedAttachment;
  forgetInput(pending: UnechoedAttachment | undefined): void;
  resetForRun(): void;
  clearUnconsumedJobResults(): void;
  onUserMessageStart(message: { content: string | readonly { type: string; text?: string }[] }): void;
  stampEndedMessage(message: object, role: string, rawMapped: ServerEvent[]): void;
  withEchoAttachments(events: ServerEvent[]): ServerEvent[];
  recordEndedMessages(message: unknown, mapped: ServerEvent[]): boolean;
  persistUserAttachments(): void;
  persistedMessageId(messageId: string): string | undefined;
  replyTarget(): { messageId: string; liveId: string } | undefined;
  dispose(): void;
}

/**
 * Matches pi's echoed user messages back to sent attachments, client IDs, and job result receipts,
 * and tracks streamed live message IDs and the private reply target.
 */
export function createInputEcho(deps: InputEchoDeps): InputEcho {
  /**
   * Stored media of messages handed to pi but not echoed yet. pi echoes each user message with
   * its (resized) image blocks; the echo takes the entry whose text it starts with and whose
   * image count matches, so queued and steered messages find their own.
   */
  const unechoedAttachments: UnechoedAttachment[] = [];
  let echoClientIds: string[] = [];
  let echoJobResultIds: string[] = [];
  let unconsumedJobResultIds: string[] = [];
  /** Attachments of the user message pi is echoing right now. */
  let echoAttachments: Attachment[] | undefined;
  /** Live message id -> pi's message object, to find its transcript entry later. */
  const streamed = new Map<string, unknown>();
  /** Live id of the owner message the current private run answers; what `react` reacts to. */
  let replyTo: string | undefined;

  function expectAttachments(
    sentText: string,
    attachments: Attachment[] | undefined,
    clientIds: string[] = [],
    images?: ImageContent[],
    jobResultIds: string[] = [],
  ): UnechoedAttachment {
    const shown = attachments ?? [];
    const pending: UnechoedAttachment = {
      text: sentText,
      attachments: shown,
      clientIds,
      jobResultIds,
      imageCount: images?.length ?? shown.filter((item) => item.kind === "image").length,
    };
    unechoedAttachments.push(pending);
    return pending;
  }

  function forgetInput(pending: UnechoedAttachment | undefined): void {
    if (pending === undefined) return;
    const index = unechoedAttachments.indexOf(pending);
    if (index >= 0) unechoedAttachments.splice(index, 1);
  }

  function takeEchoAttachments(message: {
    content: string | readonly { type: string; text?: string }[];
  }): Attachment[] | undefined {
    if (unechoedAttachments.length === 0) return undefined;
    const blocks = typeof message.content === "string" ? [] : message.content;
    const imageCount = blocks.filter((block) => block.type === "image").length;
    const text =
      typeof message.content === "string"
        ? message.content
        : blocks
            .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
            .join("\n");
    const sameCount = (entry: { imageCount: number }): boolean => entry.imageCount === imageCount;
    let index = unechoedAttachments.findIndex((entry) => sameCount(entry) && text === entry.text);
    // pi may append conversion/dimension notes after an image prompt's original text.
    if (index < 0 && imageCount > 0) {
      index = unechoedAttachments.findIndex((entry) => sameCount(entry) && text.startsWith(`${entry.text}\n`));
    }
    if (index < 0) return undefined;
    const pending = unechoedAttachments.splice(index, 1)[0];
    echoClientIds = pending?.clientIds ?? [];
    echoJobResultIds = pending?.jobResultIds ?? [];
    return pending !== undefined && pending.attachments.length > 0 ? pending.attachments : undefined;
  }

  function onUserMessageStart(message: { content: string | readonly { type: string; text?: string }[] }): void {
    echoClientIds = [];
    echoJobResultIds = [];
    echoAttachments = takeEchoAttachments(message);
    unconsumedJobResultIds = [...new Set([...unconsumedJobResultIds, ...echoJobResultIds])];
    replyTo = undefined;
  }

  function stampEndedMessage(message: object, role: string, rawMapped: ServerEvent[]): void {
    if (role !== "user" && role !== "assistant") return;
    const ended = rawMapped.find((item) => item.type === "message.end");
    if (ended?.type !== "message.end") return;
    const receiptIds = role === "assistant" && consumesJobResult(message) ? unconsumedJobResultIds : [];
    stampMessageIdentity(
      message,
      ended.messageId,
      role === "user" ? echoClientIds : [],
      role === "user" ? echoJobResultIds : receiptIds,
    );
    if (receiptIds.length > 0) unconsumedJobResultIds = [];
  }

  function withEchoAttachments(events: ServerEvent[]): ServerEvent[] {
    const attachments = echoAttachments;
    const identity =
      echoClientIds.length > 0
        ? { clientId: echoClientIds[0]!, ...(echoClientIds.length > 1 ? { clientIds: echoClientIds } : {}) }
        : {};
    return events.map((event) => {
      if ((event.type !== "message.start" && event.type !== "message.end") || event.message.role !== "user") {
        return event;
      }
      return {
        ...event,
        message: { ...event.message, ...identity, ...(attachments !== undefined ? { attachments } : {}) },
      };
    });
  }

  function recordEndedMessages(message: unknown, mapped: ServerEvent[]): boolean {
    let replyTargetSet = false;
    for (const item of mapped) {
      if (item.type !== "message.end") continue;
      streamed.delete(item.messageId);
      streamed.set(item.messageId, message);
      // Hidden wakes, job results, room prompts and other bots' messages have no owner to react to.
      if (
        item.message.role === "user" &&
        deps.roomId() === undefined &&
        deps.lane() === "interactive" &&
        !isBotInboundText(item.message.text)
      ) {
        replyTo = item.messageId;
        replyTargetSet = true;
      }
    }
    while (streamed.size > STREAMED_KEEP) {
      const oldest = streamed.keys().next().value;
      if (oldest === undefined) break;
      streamed.delete(oldest);
    }
    return replyTargetSet;
  }

  function persistUserAttachments(): void {
    if (echoAttachments === undefined) return;
    // pi persists the user message right after notifying listeners, so this entry lands
    // just before it in the transcript; history attaches it to that message.
    try {
      deps.session.sessionManager?.appendCustomEntry(USER_ATTACHMENTS_CUSTOM_TYPE, { attachments: echoAttachments });
    } catch {
      // History then shows the text only, as before.
    }
    echoAttachments = undefined;
  }

  function persistedMessageId(messageId: string): string | undefined {
    const message = streamed.get(messageId);
    if (message === undefined) return undefined;
    const branch = deps.session.sessionManager?.getBranch?.() ?? [];
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index];
      if (entry !== undefined && entry.type === "message" && entry.message === message) return entry.id;
    }
    return undefined;
  }

  return {
    expectAttachments,
    forgetInput,
    resetForRun: () => {
      unconsumedJobResultIds = [];
    },
    clearUnconsumedJobResults: () => {
      unconsumedJobResultIds = [];
    },
    onUserMessageStart,
    stampEndedMessage,
    withEchoAttachments,
    recordEndedMessages,
    persistUserAttachments,
    persistedMessageId,
    replyTarget: () => {
      if (replyTo === undefined || deps.roomId() !== undefined) return undefined;
      return { messageId: persistedMessageId(replyTo) ?? replyTo, liveId: replyTo };
    },
    dispose: () => {
      unechoedAttachments.length = 0;
    },
  };
}
