import { expect, it } from "vitest";
import { chatReducer, initialChatState } from "./chatReducer.js";
import { mergeMessages } from "./reducers/messages.js";
import type { ChatMessage } from "../types.js";

it("keeps an older attachment-only entry separate from a different unconfirmed send", () => {
  const pending: ChatMessage = { id: "local", botId: "main", role: "user", text: "", createdAt: 2,
    clientId: "new", delivery: "sending", attachments: [{ kind: "file", url: "/media/new.pdf" }] };
  const old: ChatMessage = { id: "old", botId: "main", role: "user", text: "", createdAt: 1,
    attachments: [{ kind: "file", url: "/media/old.pdf" }] };
  const merged = mergeMessages([pending], [old]);
  expect(merged).toHaveLength(2);
  expect(merged.find((message) => message.id === "local")).toEqual(pending);
});

it("replaces a partial stream by its persisted alias and clears the streaming marker", () => {
  let state = chatReducer(initialChatState, { type: "message.start", message: {
    id: "live", botId: "main", role: "assistant", text: "半句", createdAt: 100,
  } });
  state = chatReducer(state, { type: "local.setHistory", botId: "main", messages: [{
    id: "entry", liveId: "live", botId: "main", role: "assistant", text: "完整的一句", createdAt: 100,
  }], tools: [], hasMore: false });
  expect(state.conversations["bot:main"]?.messages.map((message) => [message.id, message.text])).toEqual([["entry", "完整的一句"]]);
  expect(state.conversations["bot:main"]?.streamingMessageId).toBeNull();
});

it("confirms every optimistic send included in one merged steer", () => {
  const pending = ["c1", "c2"].map((clientId): ChatMessage => ({ id: clientId, clientId, botId: "main", role: "user", text: "同一句", createdAt: 2, delivery: "queued" }));
  const history: ChatMessage = { id: "entry", botId: "main", role: "user", text: "同一句\n同一句", createdAt: 3, clientId: "c1", clientIds: ["c1", "c2"] };
  const merged = mergeMessages(pending, [history]);
  expect(merged).toHaveLength(1);
  expect(merged[0]?.delivery).toBe("delivered");
});


it("keeps equal-time rows outside a refreshed page and ignores late deltas for its persisted alias", () => {
  let state = chatReducer(initialChatState, { type: "message.start", message: {
    id: "live", botId: "main", role: "assistant", text: "partial", createdAt: 100,
  } });
  state = chatReducer(state, { type: "local.mergeHistory", botId: "main", messages: [{ id: "older", botId: "main", role: "user", text: "older", createdAt: 100 }], tools: [], hasMore: true });
  state = chatReducer(state, { type: "local.setHistory", botId: "main", messages: [{ id: "entry", liveId: "live", botId: "main", role: "assistant", text: "final", createdAt: 100 }], tools: [], hasMore: true });
  state = chatReducer(state, { type: "message.delta", botId: "main", messageId: "live", textDelta: "late" });
  expect(state.conversations["bot:main"]?.messages.map((message) => message.id)).toEqual(["older", "entry"]);
  expect(state.conversations["bot:main"]?.streamingMessageId).toBeNull();
});
