import type { ServerEvent } from "@pibot/protocol";
import { describe, expect, it, vi } from "vitest";
import { createInputEcho } from "./input-echo.js";
import { USER_ATTACHMENTS_CUSTOM_TYPE } from "./history.js";
import { jobResultIdsOf, messageIdentityOf } from "./message-identity.js";

describe("createInputEcho", () => {
  it("matches echoed user messages, stamps client/job identity, and persists attachments", () => {
    const appendCustomEntry = vi.fn().mockReturnValue("entry-att");
    const piUser = {
      role: "user",
      content: [
        { type: "text", text: "see this\n\n[Image: original 10x10, displayed at 10x10.]" },
        { type: "image" },
      ],
    };
    const piAssistant = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] };
    const branch = [{ type: "message", id: "persisted-user", message: piUser }];

    const echo = createInputEcho({
      session: {
        sessionManager: {
          appendCustomEntry,
          getBranch: () => branch,
        },
      },
      roomId: () => undefined,
      lane: () => "interactive",
    });

    const attachments = [{ kind: "image" as const, url: "/media/a.png" }];
    echo.expectAttachments("see this", attachments, ["c1", "c2"], [{ type: "image", data: "x", mimeType: "image/png" }], ["job-1"]);

    echo.onUserMessageStart(piUser);
    const rawUserEnd: ServerEvent[] = [
      {
        type: "message.end",
        botId: "b1",
        messageId: "live-u1",
        message: { id: "live-u1", botId: "b1", role: "user", text: "see this", createdAt: 1 },
      },
    ];
    echo.stampEndedMessage(piUser, "user", rawUserEnd);
    const enriched = echo.withEchoAttachments(rawUserEnd);
    expect(enriched[0]).toMatchObject({
      type: "message.end",
      message: { clientId: "c1", clientIds: ["c1", "c2"], attachments },
    });

    expect(echo.recordEndedMessages(piUser, enriched)).toBe(true);
    expect(echo.replyTarget()).toEqual({ messageId: "persisted-user", liveId: "live-u1" });

    echo.persistUserAttachments();
    expect(appendCustomEntry).toHaveBeenCalledWith(USER_ATTACHMENTS_CUSTOM_TYPE, { attachments });

    const rawAssistantEnd: ServerEvent[] = [
      {
        type: "message.end",
        botId: "b1",
        messageId: "live-a1",
        message: { id: "live-a1", botId: "b1", role: "assistant", text: "done", createdAt: 2 },
      },
    ];
    echo.stampEndedMessage(piAssistant, "assistant", rawAssistantEnd);
    expect(messageIdentityOf(piUser)).toEqual({ liveId: "live-u1", clientId: "c1", clientIds: ["c1", "c2"] });
    expect(jobResultIdsOf(piUser)).toEqual(["job-1"]);
    expect(jobResultIdsOf(piAssistant)).toEqual(["job-1"]);
  });

  it("drops pending input on forgetInput and hides replyTarget in rooms", () => {
    let roomId: string | undefined;
    const echo = createInputEcho({
      session: {},
      roomId: () => roomId,
      lane: () => "interactive",
    });
    const pending = echo.expectAttachments("hello", [{ kind: "file", url: "/media/f.txt" }], ["c1"]);
    echo.forgetInput(pending);
    echo.onUserMessageStart({ content: "hello" });
    const events = echo.withEchoAttachments([
      {
        type: "message.end",
        botId: "b1",
        messageId: "live-1",
        message: { id: "live-1", botId: "b1", role: "user", text: "hello", createdAt: 1 },
      },
    ]);
    expect(events[0]).toMatchObject({ message: { id: "live-1" } });
    expect((events[0] as Extract<ServerEvent, { type: "message.end" }>).message.attachments).toBeUndefined();
    expect(echo.recordEndedMessages({ role: "user" }, events)).toBe(true);
    expect(echo.replyTarget()).toEqual({ messageId: "live-1", liveId: "live-1" });
    roomId = "room-1";
    expect(echo.replyTarget()).toBeUndefined();
  });
});
