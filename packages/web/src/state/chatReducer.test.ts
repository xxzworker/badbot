import { describe, expect, it } from "vitest";
import type {
  BotView,
  ChatMessage,
  JobView,
  ToolCallView,
} from "@pibot/protocol";
import { canLoadEarlier, chatReducer, conversationPreview, earlierHistoryBefore, initialChatState, initialConversationState } from "./chatReducer.js";
import { splitBubbles } from "../utils/bubbles.js";
import type { ChatAction, ChatMessage as LocalChatMessage, ChatState } from "../types.js";

describe("chatReducer", () => {
  const dummyBot: BotView = {
    id: "bot-1",
    name: "管家 Bot",
    state: "idle",
    activeJobs: 0,
    nextWakeupAt: 1700000000000,
  };

  const dummyBot2: BotView = {
    id: "bot-2",
    name: "代码工人 Bot",
    state: "idle",
    activeJobs: 0,
  };

  const botConv = (state: ChatState, botId = "bot-1") => state.conversations[`bot:${botId}`];
  const roomConv = (state: ChatState, roomId = "room-dev") => state.conversations[`room:${roomId}`];

  it("1. initialChatState should have default values", () => {
    expect(initialChatState.bots).toEqual([]);
    expect(initialChatState.activeBotId).toBeNull();
    expect(initialChatState.connection).toBe("connecting");
    expect(initialChatState.conversations).toEqual({});
  });

  it("2. turn.state updates bot state to running", () => {
    const state: ChatState = {
      ...initialChatState,
      bots: [dummyBot],
    };
    const next = chatReducer(state, {
      type: "turn.state",
      botId: "bot-1",
      state: "running",
    });
    expect(next.bots[0]?.state).toBe("running");
  });

  it("3. turn.state resets streamingMessageId when state turns idle", () => {
    const state: ChatState = {
      ...initialChatState,
      bots: [{ ...dummyBot, state: "running" }],
      conversations: { "bot:bot-1": { ...initialConversationState(), streamingMessageId: "msg-1" } },
    };
    const next = chatReducer(state, {
      type: "turn.state",
      botId: "bot-1",
      state: "idle",
    });
    expect(next.bots[0]?.state).toBe("idle");
    expect(botConv(next)?.streamingMessageId).toBeNull();
  });

  it("4. turn.state does not crash if bot is not in bots list", () => {
    const next = chatReducer(initialChatState, {
      type: "turn.state",
      botId: "bot-unknown",
      state: "running",
    });
    expect(next.bots).toEqual([]);
  });

  it("5. message.start appends new assistant message and sets streamingMessageId", () => {
    const msg: ChatMessage = {
      id: "msg-1",
      botId: "bot-1",
      role: "assistant",
      text: "",
      createdAt: 1000,
    };
    const next = chatReducer(initialChatState, {
      type: "message.start",
      message: msg,
    });
    expect(botConv(next)?.messages).toHaveLength(1);
    expect(botConv(next)?.messages[0]?.id).toBe("msg-1");
    expect(botConv(next)?.streamingMessageId).toBe("msg-1");
  });

  it("6. message.start appends new user message without setting streamingMessageId", () => {
    const msg: ChatMessage = {
      id: "msg-user-1",
      botId: "bot-1",
      role: "user",
      text: "你好",
      createdAt: 1000,
    };
    const next = chatReducer(initialChatState, {
      type: "message.start",
      message: msg,
    });
    expect(botConv(next)?.messages).toHaveLength(1);
    expect(botConv(next)?.streamingMessageId).toBeNull();
  });

  it("7. message.start updates existing message if same id arrives", () => {
    const msg1: ChatMessage = {
      id: "msg-1",
      botId: "bot-1",
      role: "assistant",
      text: "初步",
      createdAt: 1000,
    };
    const s1 = chatReducer(initialChatState, { type: "message.start", message: msg1 });
    const msg2: ChatMessage = {
      id: "msg-1",
      botId: "bot-1",
      role: "assistant",
      text: "覆盖更新",
      createdAt: 1000,
    };
    const s2 = chatReducer(s1, { type: "message.start", message: msg2 });
    expect(botConv(s2)?.messages).toHaveLength(1);
    expect(botConv(s2)?.messages[0]?.text).toBe("覆盖更新");
  });

  it("7b. an echo that matches two older copies leaves one bubble", () => {
    const user = (id: string, clientId?: string): ChatMessage => ({
      id,
      botId: "bot-1",
      role: "user",
      text: "你好",
      createdAt: 1000,
      ...(clientId !== undefined ? { clientId } : {}),
    });
    // History put pi's copy (no clientId) next to the optimistic copy; the live echo then matches both.
    const state: ChatState = {
      ...initialChatState,
      conversations: {
        "bot:bot-1": { ...initialConversationState(), messages: [user("local-1", "c1"), user("pi-1")] },
      },
    };
    const start = chatReducer(state, { type: "message.start", message: user("pi-1", "c1") });
    expect(botConv(start)?.messages.map((m) => m.id)).toEqual(["pi-1"]);
    const end = chatReducer(state, {
      type: "message.end",
      botId: "bot-1",
      messageId: "local-1",
      message: user("pi-1", "c1"),
    });
    expect(botConv(end)?.messages.map((m) => m.id)).toEqual(["pi-1"]);
  });

  it("7c. history folds pi's copy of a send into the unconfirmed optimistic copy", () => {
    const optimistic: LocalChatMessage = {
      id: "local-1",
      botId: "bot-1",
      role: "user",
      text: "你好",
      createdAt: 1000,
      clientId: "c1",
      delivery: "sending",
    };
    const state: ChatState = {
      ...initialChatState,
      conversations: { "bot:bot-1": { ...initialConversationState(), messages: [optimistic] } },
    };
    const next = chatReducer(state, {
      type: "local.mergeHistory",
      botId: "bot-1",
      messages: [{ id: "pi-1", clientId: "c1", botId: "bot-1", role: "user", text: "你好", createdAt: 1001 }],
      tools: [],
      hasMore: false,
    });
    expect(botConv(next)?.messages.map((m) => m.id)).toEqual(["pi-1"]);
  });

  it("7d. a reconnect's first page replaces live copies instead of doubling them", () => {
    const live = (id: string, role: "user" | "assistant", createdAt: number): LocalChatMessage => ({
      id,
      botId: "bot-1",
      role,
      text: role === "user" ? "你好" : "在",
      createdAt,
    });
    const state: ChatState = {
      ...initialChatState,
      conversations: {
        "bot:bot-1": {
          ...initialConversationState(),
          historyLoaded: true,
          messages: [live("uuid-u", "user", 1000), { ...live("uuid-a", "assistant", 1001), thinking: "想" }],
        },
      },
    };
    const next = chatReducer(state, {
      type: "local.setHistory",
      botId: "bot-1",
      messages: [{ ...live("entry-u", "user", 1000), liveId: "uuid-u" }, { ...live("entry-a", "assistant", 1001), liveId: "uuid-a", thinking: "想" }],
      tools: [],
      hasMore: false,
    });
    expect(botConv(next)?.messages.map((m) => m.id)).toEqual(["entry-u", "entry-a"]);
  });

  it("8. message.delta accumulates text and keeps the message streaming", () => {
    const msg: ChatMessage = {
      id: "msg-1",
      botId: "bot-1",
      role: "assistant",
      text: "你",
      createdAt: 1000,
    };
    const s1 = chatReducer(initialChatState, { type: "message.start", message: msg });
    const s2 = chatReducer(s1, {
      type: "message.delta",
      botId: "bot-1",
      messageId: "msg-1",
      textDelta: "好，世界！",
    });
    expect(botConv(s2)?.messages[0]?.text).toBe("你好，世界！");
    expect(botConv(s2)?.streamingMessageId).toBe("msg-1");
  });

  it("message.delta flagged thinking appends to thinking, not text", () => {
    let state = chatReducer(initialChatState, {
      type: "message.start",
      message: { id: "msg-think", botId: "bot-1", role: "assistant", text: "", createdAt: 100 },
    });
    for (const textDelta of ["先想", "一下"]) {
      state = chatReducer(state, { type: "message.delta", botId: "bot-1", messageId: "msg-think", textDelta, thinking: true });
    }
    state = chatReducer(state, { type: "message.delta", botId: "bot-1", messageId: "msg-think", textDelta: "好" });
    expect(botConv(state)?.messages[0]?.thinking).toBe("先想一下");
    expect(botConv(state)?.messages[0]?.text).toBe("好");
  });

  it("9. multiple message.delta events accumulate text sequentially", () => {
    let state = chatReducer(initialChatState, {
      type: "message.start",
      message: { id: "msg-stream", botId: "bot-1", role: "assistant", text: "", createdAt: 100 },
    });
    for (const textDelta of ["一", "二", "三"]) {
      state = chatReducer(state, {
        type: "message.delta",
        botId: "bot-1",
        messageId: "msg-stream",
        textDelta,
      });
    }
    expect(botConv(state)?.messages[0]?.text).toBe("一二三");
    expect(botConv(state)?.streamingMessageId).toBe("msg-stream");
  });

  it("10. message.delta without a prior start synthesizes assistant message with delta text", () => {
    const next = chatReducer(initialChatState, {
      type: "message.delta",
      botId: "bot-1",
      messageId: "msg-orphan",
      textDelta: "自动创建",
    });
    expect(botConv(next)?.messages).toHaveLength(1);
    expect(botConv(next)?.messages[0]?.id).toBe("msg-orphan");
    expect(botConv(next)?.messages[0]?.text).toBe("自动创建");
    expect(botConv(next)?.streamingMessageId).toBe("msg-orphan");
  });

  it("10d. message.reactions replaces the message's reactions", () => {
    let state = chatReducer(initialChatState, {
      type: "message.start",
      message: { id: "msg-1", botId: "bot-1", role: "assistant", text: "早", createdAt: 100 },
    });
    state = chatReducer(state, {
      type: "message.reactions",
      botId: "bot-1",
      messageId: "msg-1",
      reactions: [{ emoji: "👍", count: 1, mine: true }],
    });
    expect(botConv(state)?.messages[0]?.reactions).toEqual([{ emoji: "👍", count: 1, mine: true }]);
    state = chatReducer(state, {
      type: "message.reactions",
      botId: "bot-1",
      messageId: "msg-1",
      reactions: [],
    });
    expect(botConv(state)?.messages[0]?.reactions).toEqual([]);
  });

  it("10b. message.end after deltas shows the full authoritative text", () => {
    let state = chatReducer(initialChatState, {
      type: "message.start",
      message: { id: "msg-1", botId: "bot-1", role: "assistant", text: "", createdAt: 100 },
    });
    state = chatReducer(state, {
      type: "message.delta",
      botId: "bot-1",
      messageId: "msg-1",
      textDelta: "半句话",
    });
    expect(botConv(state)?.messages[0]?.text).toBe("半句话");
    state = chatReducer(state, {
      type: "message.end",
      botId: "bot-1",
      messageId: "msg-1",
      message: {
        id: "msg-1",
        botId: "bot-1",
        role: "assistant",
        text: "完整的一句话。",
        createdAt: 100,
      },
    });
    expect(botConv(state)?.messages[0]?.text).toBe("完整的一句话。");
    expect(botConv(state)?.streamingMessageId).toBeNull();
  });

  it("10c. a message that only receives message.end is added with its full text", () => {
    const next = chatReducer(initialChatState, {
      type: "message.end",
      botId: "bot-1",
      messageId: "msg-end-only",
      message: {
        id: "msg-end-only",
        botId: "bot-1",
        role: "assistant",
        text: "只收到结束事件。",
        createdAt: 100,
      },
    });
    expect(botConv(next)?.messages).toHaveLength(1);
    expect(botConv(next)?.messages[0]?.text).toBe("只收到结束事件。");
    expect(botConv(next)?.streamingMessageId).toBeNull();
  });

  it("11. message.end updates message text and attachments", () => {
    const s1 = chatReducer(initialChatState, {
      type: "message.start",
      message: { id: "msg-1", botId: "bot-1", role: "assistant", text: "片", createdAt: 100 },
    });
    const finalMsg: ChatMessage = {
      id: "msg-1",
      botId: "bot-1",
      role: "assistant",
      text: "完整回复",
      attachments: [{ kind: "image", url: "/media/1.png" }],
      createdAt: 100,
    };
    const s2 = chatReducer(s1, {
      type: "message.end",
      botId: "bot-1",
      messageId: "msg-1",
      message: finalMsg,
    });
    expect(botConv(s2)?.messages[0]?.text).toBe("完整回复");
    expect(botConv(s2)?.messages[0]?.attachments).toHaveLength(1);
  });

  it("12. message.end clears streamingMessageId when message completes", () => {
    const s1 = chatReducer(initialChatState, {
      type: "message.start",
      message: { id: "msg-1", botId: "bot-1", role: "assistant", text: "", createdAt: 100 },
    });
    expect(botConv(s1)?.streamingMessageId).toBe("msg-1");
    const s2 = chatReducer(s1, {
      type: "message.end",
      botId: "bot-1",
      messageId: "msg-1",
      message: { id: "msg-1", botId: "bot-1", role: "assistant", text: "完成", createdAt: 100 },
    });
    expect(botConv(s2)?.streamingMessageId).toBeNull();
  });

  it("13. message.end does not clear streamingMessageId if different messageId", () => {
    const state: ChatState = {
      ...initialChatState,
      conversations: { "bot:bot-1": { ...initialConversationState(), streamingMessageId: "other-msg" } },
    };
    const next = chatReducer(state, {
      type: "message.end",
      botId: "bot-1",
      messageId: "msg-1",
      message: { id: "msg-1", botId: "bot-1", role: "assistant", text: "完成", createdAt: 100 },
    });
    expect(botConv(next)?.streamingMessageId).toBe("other-msg");
  });

  it("14. tool.update adds new tool call view", () => {
    const tool: ToolCallView = {
      id: "t-1",
      botId: "bot-1",
      messageId: "msg-1",
      name: "bash",
      class: "activity",
      summary: "bash: ls -la",
      status: "running",
      startedAt: 1000,
    };
    const next = chatReducer(initialChatState, {
      type: "tool.update",
      tool,
    });
    expect(botConv(next)?.tools["t-1"]).toEqual(tool);
  });

  it("15. tool.update updates existing tool call view with output, status, endedAt", () => {
    const toolRunning: ToolCallView = {
      id: "t-1",
      botId: "bot-1",
      messageId: "msg-1",
      name: "bash",
      class: "activity",
      summary: "bash: ls -la",
      status: "running",
      startedAt: 1000,
    };
    const s1 = chatReducer(initialChatState, { type: "tool.update", tool: toolRunning });
    const s2 = chatReducer(s1, {
      type: "tool.update",
      tool: {
        ...toolRunning,
        status: "ok",
        output: "file1.txt\nfile2.txt",
        endedAt: 2000,
      },
    });
    const saved = botConv(s2)?.tools["t-1"];
    expect(saved?.status).toBe("ok");
    expect(saved?.output).toBe("file1.txt\nfile2.txt");
    expect(saved?.endedAt).toBe(2000);
  });

  it("16. job.update adds a new running job", () => {
    const job: JobView = {
      id: "job-1",
      botId: "bot-1",
      kind: "shell",
      title: "后台测试",
      status: "running",
      progress: "用例 1/10",
      startedAt: 1000,
    };
    const s = { ...initialChatState, bots: [dummyBot] };
    const next = chatReducer(s, { type: "job.update", job });
    expect(next.jobs["bot-1"]?.["job-1"]).toEqual(job);
    expect(next.bots[0]?.activeJobs).toBe(1);
  });

  it("17. job.update recalculates activeJobs count when status changes to succeeded", () => {
    const runningJob: JobView = {
      id: "job-1",
      botId: "bot-1",
      kind: "shell",
      title: "后台测试",
      status: "running",
      startedAt: 1000,
    };
    let state = chatReducer({ ...initialChatState, bots: [dummyBot] }, {
      type: "job.update",
      job: runningJob,
    });
    expect(state.bots[0]?.activeJobs).toBe(1);

    state = chatReducer(state, {
      type: "job.update",
      job: { ...runningJob, status: "succeeded", endedAt: 2000 },
    });
    expect(state.bots[0]?.activeJobs).toBe(0);
    expect(state.jobs["bot-1"]?.["job-1"]?.status).toBe("succeeded");
  });

  it("18. job.update tracks multiple jobs under same bot", () => {
    let state = { ...initialChatState, bots: [dummyBot] };
    state = chatReducer(state, {
      type: "job.update",
      job: { id: "j-1", botId: "bot-1", kind: "shell", title: "任务1", status: "running", startedAt: 100 },
    });
    state = chatReducer(state, {
      type: "job.update",
      job: { id: "j-2", botId: "bot-1", kind: "agent", title: "任务2", status: "running", startedAt: 200 },
    });
    expect(Object.keys(state.jobs["bot-1"] ?? {})).toHaveLength(2);
    expect(state.bots[0]?.activeJobs).toBe(2);
  });

  it("18b. local.setJobs refreshes jobs without dropping a live local record", () => {
    const running: JobView = {
      id: "j-live",
      botId: "bot-1",
      kind: "shell",
      title: "后台命令",
      status: "running",
      progress: "building",
      startedAt: 100,
    };
    const done: JobView = {
      id: "j-old",
      botId: "bot-1",
      kind: "agent",
      title: "子任务",
      status: "succeeded",
      startedAt: 50,
      endedAt: 80,
    };
    let state: ChatState = {
      ...initialChatState,
      bots: [dummyBot],
      jobs: {
        "bot-1": {
          stale: {
            id: "stale",
            botId: "bot-1",
            kind: "shell",
            title: "已过期",
            status: "running",
            startedAt: 1,
          },
        },
      },
    };
    state = chatReducer(state, { type: "local.setJobs", botId: "bot-1", jobs: [running, done] });
    expect(state.jobs["bot-1"]?.["j-live"]).toEqual(running);
    expect(state.jobs["bot-1"]?.["j-old"]?.status).toBe("succeeded");
    expect(state.jobs["bot-1"]?.["stale"]?.status).toBe("running");
    expect(state.bots[0]?.activeJobs).toBe(2);
  });

  it("18c. a job list response that lands late cannot revive a finished job", () => {
    const ended: JobView = {
      id: "j-done",
      botId: "bot-1",
      kind: "shell",
      title: "后台命令",
      status: "succeeded",
      startedAt: 100,
      endedAt: 140,
    };
    const lateRunning: JobView = {
      id: "j-done",
      botId: "bot-1",
      kind: "shell",
      title: "后台命令",
      status: "running",
      startedAt: 100,
    };
    let state: ChatState = {
      ...initialChatState,
      bots: [dummyBot],
      jobs: { "bot-1": { "j-done": ended } },
    };
    state = chatReducer(state, { type: "local.setJobs", botId: "bot-1", jobs: [lateRunning] });
    expect(state.jobs["bot-1"]?.["j-done"]?.status).toBe("succeeded");
    expect(state.bots[0]?.activeJobs).toBe(0);
  });

  it("19. bot.update updates existing bot", () => {
    const state = { ...initialChatState, bots: [dummyBot] };
    const updated: BotView = {
      ...dummyBot,
      name: "新名称",
      state: "waiting_approval",
    };
    const next = chatReducer(state, { type: "bot.update", bot: updated });
    expect(next.bots[0]?.name).toBe("新名称");
    expect(next.bots[0]?.state).toBe("waiting_approval");
  });

  it("20. bot.update adds new bot and sets activeBotId if null", () => {
    const next = chatReducer(initialChatState, {
      type: "bot.update",
      bot: dummyBot,
    });
    expect(next.bots).toHaveLength(1);
    expect(next.activeBotId).toBe("bot-1");
  });

  it("20b. an idle bot snapshot clears a stale 正在回复 but keeps 已收到 and cards", () => {
    const busy = { ...initialChatState, bots: [dummyBot], presence: { "bot:bot-1": { kind: "replying" as const, botId: "bot-1", since: 1 } } };
    const idleBot: BotView = { ...dummyBot, state: "idle" };
    expect(chatReducer(busy, { type: "bot.update", bot: idleBot }).presence["bot:bot-1"]?.kind).toBe("idle");
    const waiting = { ...busy, presence: { "bot:bot-1": { kind: "waiting" as const, label: "等待确认", botId: "bot-1", since: 1 } } };
    expect(chatReducer(waiting, { type: "bot.update", bot: idleBot }).presence["bot:bot-1"]?.kind).toBe("waiting");
    const received = { ...busy, presence: { "bot:bot-1": { kind: "received" as const, botId: "bot-1", since: 1 } } };
    expect(chatReducer(received, { type: "bot.update", bot: idleBot }).presence["bot:bot-1"]?.kind).toBe("received");
  });

  it("21. silent.turn appends a wakeup silent turn", () => {
    const next = chatReducer(initialChatState, {
      type: "silent.turn",
      botId: "bot-1",
      reason: "wakeup",
      at: 1700000000000,
    });
    expect(next.silentTurns["bot-1"]).toHaveLength(1);
    expect(next.silentTurns["bot-1"]?.[0]?.reason).toBe("wakeup");
  });

  it("22. silent.turn appends a job silent turn", () => {
    const s1 = chatReducer(initialChatState, {
      type: "silent.turn",
      botId: "bot-1",
      reason: "wakeup",
      at: 1000,
    });
    const s2 = chatReducer(s1, {
      type: "silent.turn",
      botId: "bot-1",
      reason: "job",
      at: 2000,
    });
    expect(s2.silentTurns["bot-1"]).toHaveLength(2);
    expect(s2.silentTurns["bot-1"]?.[1]?.reason).toBe("job");
  });

  it("23. silent.turn isolates records per botId", () => {
    let s = chatReducer(initialChatState, {
      type: "silent.turn",
      botId: "bot-1",
      reason: "wakeup",
      at: 1000,
    });
    s = chatReducer(s, {
      type: "silent.turn",
      botId: "bot-2",
      reason: "wakeup",
      at: 1500,
    });
    expect(s.silentTurns["bot-1"]).toHaveLength(1);
    expect(s.silentTurns["bot-2"]).toHaveLength(1);
  });

  it("24. approval.request records approval item and marks bot state waiting_approval", () => {
    const s = { ...initialChatState, bots: [dummyBot] };
    const next = chatReducer(s, {
      type: "approval.request",
      approvalId: "appr-1",
      botId: "bot-1",
      command: "rm -rf build",
      reason: "清理缓存",
    });
    expect(next.approvals["appr-1"]).toEqual({
      approvalId: "appr-1",
      botId: "bot-1",
      command: "rm -rf build",
      reason: "清理缓存",
    });
    expect(next.bots[0]?.state).toBe("waiting_approval");
  });

  it("25. approval.resolved records resolved decision 'allow'", () => {
    let s = { ...initialChatState, bots: [dummyBot] };
    s = chatReducer(s, {
      type: "approval.request",
      approvalId: "appr-1",
      botId: "bot-1",
      command: "git push",
      reason: "发布分支",
    });
    s = chatReducer(s, {
      type: "approval.resolved",
      approvalId: "appr-1",
      decision: "allow",
    });
    expect(s.approvals["appr-1"]?.resolvedDecision).toBe("allow");
  });

  it("26. approval.resolved records decision 'deny' or 'timeout'", () => {
    let s = { ...initialChatState, bots: [dummyBot] };
    s = chatReducer(s, {
      type: "approval.request",
      approvalId: "appr-2",
      botId: "bot-1",
      command: "sudo reboot",
      reason: "重启系统",
    });
    s = chatReducer(s, {
      type: "approval.resolved",
      approvalId: "appr-2",
      decision: "deny",
    });
    expect(s.approvals["appr-2"]?.resolvedDecision).toBe("deny");
  });

  it("ask.request records the question card", () => {
    const s = { ...initialChatState, bots: [dummyBot] };
    const next = chatReducer(s, {
      type: "ask.request",
      askId: "ask-1",
      botId: "bot-1",
      question: "用哪个模型？",
      options: ["快的", "强的"],
    });
    expect(next.asks["ask-1"]).toEqual({
      askId: "ask-1",
      botId: "bot-1",
      question: "用哪个模型？",
      options: ["快的", "强的"],
    });
  });

  it("ask.resolved records the picked answer", () => {
    let s = { ...initialChatState, bots: [dummyBot] };
    s = chatReducer(s, {
      type: "ask.request",
      askId: "ask-1",
      botId: "bot-1",
      question: "用哪个模型？",
      options: ["快的", "强的"],
    });
    s = chatReducer(s, {
      type: "ask.resolved",
      askId: "ask-1",
      decision: "answered",
      answer: "快的",
    });
    // The bubble's ask_user card keeps the answer in place; no card trails later replies.
    expect(s.asks["ask-1"]).toBeUndefined();
  });

  it("27. local.setBots sets bots and initializes activeBotId", () => {
    const next = chatReducer(initialChatState, {
      type: "local.setBots",
      bots: [dummyBot, dummyBot2],
    });
    expect(next.bots).toHaveLength(2);
    expect(next.activeBotId).toBe("bot-1");
  });

  it("27b. a snapshot of a room turn leaves the private chat idle", () => {
    const busyInRoom: BotView = {
      ...dummyBot,
      state: "running",
      activity: { kind: "tool", label: "正在运行 bash", roomId: "room-1", since: 1000 },
    };
    const next = chatReducer(initialChatState, { type: "local.setBots", bots: [busyInRoom] });
    expect(next.bots[0]?.state).toBe("idle");
    expect(next.presence["room:room-1"]?.kind).not.toBe("idle");
    expect(next.presence["bot:bot-1"]).toBeUndefined();
  });

  it("28. local.setBots preserves activeBotId if it still exists", () => {
    const state: ChatState = {
      ...initialChatState,
      bots: [dummyBot, dummyBot2],
      activeBotId: "bot-2",
    };
    const next = chatReducer(state, {
      type: "local.setBots",
      bots: [dummyBot, dummyBot2],
    });
    expect(next.activeBotId).toBe("bot-2");
  });

  it("29. local.selectBot changes activeBotId and closes sidebar", () => {
    const state: ChatState = {
      ...initialChatState,
      bots: [dummyBot, dummyBot2],
      activeBotId: "bot-1",
      sidebarOpen: true,
    };
    const next = chatReducer(state, {
      type: "local.selectBot",
      botId: "bot-2",
    });
    expect(next.activeBotId).toBe("bot-2");
    expect(next.sidebarOpen).toBe(false);
  });

  it("30. local.setHistory merges and deduplicates messages by id", () => {
    const m1: ChatMessage = { id: "m-1", botId: "bot-1", role: "user", text: "A", createdAt: 100 };
    const m2: ChatMessage = { id: "m-2", botId: "bot-1", role: "assistant", text: "B", createdAt: 200 };
    const s1 = chatReducer(initialChatState, {
      type: "message.start",
      message: m1,
    });
    const next = chatReducer(s1, {
      type: "local.setHistory",
      botId: "bot-1",
      messages: [m1, m2],
      tools: [],
      hasMore: false,
    });
    expect(botConv(next)?.messages).toHaveLength(2);
  });

  it("30a. the server's newest page confirms snapshot rows; an older page does not", () => {
    const m1: ChatMessage = { id: "m-1", botId: "bot-1", role: "user", text: "A", createdAt: 100 };
    const cached: ChatState = {
      ...initialChatState,
      conversations: { "bot:bot-1": { ...initialConversationState(), messages: [m1], historyLoaded: true, cached: true } },
    };
    const older = chatReducer(cached, { type: "local.mergeHistory", botId: "bot-1", messages: [], tools: [], hasMore: false });
    expect(botConv(older)?.cached).toBe(true);
    const newest = chatReducer(cached, { type: "local.setHistory", botId: "bot-1", messages: [m1], tools: [], hasMore: false });
    expect(botConv(newest)?.cached).toBe(false);
  });

  it("30b. local.setHistory replaces an optimistic bubble that shares a clientId", () => {
    const s1 = chatReducer(initialChatState, {
      type: "local.appendUserMessage",
      botId: "bot-1",
      text: "在吗",
      id: "local-1",
      clientId: "c-1",
      delivery: "failed",
    } as ChatAction);
    const next = chatReducer(s1, {
      type: "local.setHistory",
      botId: "bot-1",
      messages: [{ id: "srv-1", botId: "bot-1", role: "user", text: "在吗", createdAt: 100, clientId: "c-1" }],
      tools: [],
      hasMore: false,
    });
    expect(botConv(next)?.messages.map((message) => message.id)).toEqual(["srv-1"]);
    expect(botConv(next)?.messages[0]?.delivery).toBe("delivered");
  });

  it("30c. local.setHistory restores queued pending rows without duplicating the optimistic copy", () => {
    const optimistic: ChatMessage = {
      id: "local-1",
      botId: "bot-1",
      role: "user",
      text: "在吗",
      createdAt: 100,
      clientId: "c-1",
      delivery: "queued",
    };
    const stillQueued: ChatMessage = {
      id: "q-2",
      botId: "bot-1",
      role: "user",
      text: "还在排队",
      createdAt: 300,
      delivery: "queued",
    };
    const s1 = chatReducer(initialChatState, { type: "message.start", message: optimistic });
    const next = chatReducer(s1, {
      type: "local.setHistory",
      botId: "bot-1",
      messages: [],
      tools: [],
      hasMore: false,
      pending: [
        // same clientId: confirm and replace the existing queued bubble
        { ...optimistic, id: "q-1" },
        stillQueued,
      ],
    });
    expect(botConv(next)?.messages.map((message) => message.id)).toEqual(["q-1", "q-2"]);
    expect(botConv(next)?.messages[1]?.delivery).toBe("queued");
    expect(botConv(next)?.historyLoaded).toBe(true);
  });

  it("31. local.setHistory sorts messages chronologically by createdAt", () => {
    const m1: ChatMessage = { id: "m-1", botId: "bot-1", role: "user", text: "Later", createdAt: 300 };
    const m2: ChatMessage = { id: "m-2", botId: "bot-1", role: "assistant", text: "Earlier", createdAt: 100 };
    const next = chatReducer(initialChatState, {
      type: "local.setHistory",
      botId: "bot-1",
      messages: [m1, m2],
      tools: [],
      hasMore: false,
    });
    expect(botConv(next)?.messages[0]?.id).toBe("m-2");
    expect(botConv(next)?.messages[1]?.id).toBe("m-1");
  });

  it("32. local.setHistory merges tools by id", () => {
    const t1: ToolCallView = {
      id: "t-1",
      botId: "bot-1",
      messageId: "m-1",
      name: "edit",
      class: "deliverable",
      summary: "edit foo.ts",
      status: "ok",
      startedAt: 100,
    };
    const next = chatReducer(initialChatState, {
      type: "local.setHistory",
      botId: "bot-1",
      messages: [],
      tools: [t1],
      hasMore: false,
    });
    expect(botConv(next)?.tools["t-1"]).toEqual(t1);
    expect(botConv(next)?.historyLoaded).toBe(true);
  });

  it("33. local.mergeHistory sets historyLoaded and hasMoreHistory", () => {
    const next = chatReducer(initialChatState, {
      type: "local.mergeHistory",
      botId: "bot-1",
      messages: [],
      tools: [],
      hasMore: true,
    });
    expect(botConv(next)?.hasMoreHistory).toBe(true);
    expect(botConv(next)?.historyLoaded).toBe(true);
  });

  it("34. local.setConnectionStatus updates connection state", () => {
    const next = chatReducer(initialChatState, {
      type: "local.setConnectionStatus",
      status: "connected",
    });
    expect(next.connection).toBe("connected");
  });

  it("35. local.appendUserMessage appends optimistic human message", () => {
    const next = chatReducer(initialChatState, {
      type: "local.appendUserMessage",
      botId: "bot-1",
      text: "测试输入",
    });
    expect(botConv(next)?.messages).toHaveLength(1);
    expect(botConv(next)?.messages[0]?.role).toBe("user");
    expect(botConv(next)?.messages[0]?.text).toBe("测试输入");
    expect(botConv(next)?.messages[0]?.origin).toBe("human");
  });

  it("clears a bot draft when sending", () => {
    const withDraft = chatReducer(initialChatState, {
      type: "local.setDraft",
      botId: "bot-1",
      draft: "未发送",
    });
    const next = chatReducer(withDraft, {
      type: "local.appendUserMessage",
      botId: "bot-1",
      text: "发送",
    });
    expect(botConv(next)?.draft).toBe("");
  });

  it("36. local.setDraft stores draft text per bot", () => {
    const s1 = chatReducer(initialChatState, {
      type: "local.setDraft",
      botId: "bot-1",
      draft: "未发送的草稿",
    });
    expect(botConv(s1)?.draft).toBe("未发送的草稿");
  });

  it("37. local.setLightbox sets preview image url and resets", () => {
    const s1 = chatReducer(initialChatState, {
      type: "local.setLightbox",
      url: "https://example.com/img.png",
    });
    expect(s1.lightboxUrl).toBe("https://example.com/img.png");
    const s2 = chatReducer(s1, {
      type: "local.setLightbox",
      url: null,
    });
    expect(s2.lightboxUrl).toBeNull();
  });

  it("38. local.toggleSidebar toggles sidebar open state", () => {
    const s1 = chatReducer(initialChatState, {
      type: "local.toggleSidebar",
    });
    expect(s1.sidebarOpen).toBe(true);
    const s2 = chatReducer(s1, {
      type: "local.toggleSidebar",
      open: false,
    });
    expect(s2.sidebarOpen).toBe(false);
  });

  it("39. local.toggleSilentHistory toggles silent history visibility per bot", () => {
    const s1 = chatReducer(initialChatState, {
      type: "local.toggleSilentHistory",
      botId: "bot-1",
    });
    expect(s1.showSilentHistory["bot-1"]).toBe(true);
    const s2 = chatReducer(s1, {
      type: "local.toggleSilentHistory",
      botId: "bot-1",
    });
    expect(s2.showSilentHistory["bot-1"]).toBe(false);
  });

  it("40. unknown action returns state unmodified", () => {
    const rawAction = { type: "UNKNOWN_ACTION" } as unknown as ChatAction;
    const next = chatReducer(initialChatState, rawAction);
    expect(next).toBe(initialChatState);
  });

  it("41. optimistic message with clientId is replaced by message.start with same clientId", () => {
    const s1 = chatReducer(initialChatState, {
      type: "local.appendUserMessage",
      botId: "bot-1",
      text: "Optimistic hello",
      clientId: "client-abc-123",
      id: "optimistic-id-1",
    });
    expect(botConv(s1)?.messages).toHaveLength(1);
    expect(botConv(s1)?.messages[0]?.id).toBe("optimistic-id-1");
    expect(botConv(s1)?.messages[0]?.clientId).toBe("client-abc-123");

    // Server echoes back real user message with same clientId and official server id
    const confirmedMsg: ChatMessage = {
      id: "server-id-999",
      botId: "bot-1",
      role: "user",
      text: "Optimistic hello",
      clientId: "client-abc-123",
      createdAt: Date.now(),
    };
    const s2 = chatReducer(s1, {
      type: "message.start",
      message: confirmedMsg,
    });
    expect(botConv(s2)?.messages).toHaveLength(1);
    expect(botConv(s2)?.messages[0]?.id).toBe("server-id-999");
  });

  it("42. chat.reset clears messages and tools for the specified bot", () => {
    const s1 = chatReducer(initialChatState, {
      type: "local.appendUserMessage",
      botId: "bot-1",
      text: "Hello",
    });
    expect(botConv(s1)?.messages).toHaveLength(1);

    const s2 = chatReducer(s1, {
      type: "chat.reset",
      botId: "bot-1",
    });
    expect(botConv(s2)?.messages).toEqual([]);
    expect(botConv(s2)?.tools).toEqual({});
  });

  it("43. bot.removed filters out the bot and falls back to another bot", () => {
    const state: ChatState = {
      ...initialChatState,
      bots: [dummyBot, dummyBot2],
      activeBotId: "bot-1",
    };
    const next = chatReducer(state, {
      type: "bot.removed",
      botId: "bot-1",
    });
    expect(next.bots).toHaveLength(1);
    expect(next.bots[0]!.id).toBe("bot-2");
    expect(next.activeBotId).toBe("bot-2");
  });

  it("44. bot.activity updates activity and turn.state idle clears it", () => {
    const s1: ChatState = {
      ...initialChatState,
      bots: [dummyBot],
    };
    const s2 = chatReducer(s1, {
      type: "bot.activity",
      botId: "bot-1",
      activity: {
        kind: "tool",
        label: "正在运行 bash: pnpm test",
        since: 1700000000000,
      },
    });
    expect(s2.bots[0]?.activity?.kind).toBe("tool");
    expect(s2.bots[0]?.activity?.label).toBe("正在运行 bash: pnpm test");
    expect(s2.presence["bot:bot-1"]?.kind).toBe("working");
    expect(s2.presence["bot:bot-1"]?.label).toBe("正在处理");

    const s3 = chatReducer(s2, {
      type: "turn.state",
      botId: "bot-1",
      state: "idle",
    });
    expect(s3.bots[0]?.activity).toBeUndefined();
    expect(s3.presence["bot:bot-1"]?.kind).toBe("idle");
  });

  it("45. plan.update stores checklist and empty items clears it", () => {
    const s1 = chatReducer(initialChatState, {
      type: "plan.update",
      botId: "bot-1",
      items: [
        { id: "1", text: "步骤 1", status: "completed" },
        { id: "2", text: "步骤 2", status: "in_progress" },
      ],
      updatedAt: 1700000000000,
    });
    expect(s1.plans["bot-1"]).toHaveLength(2);
    expect(s1.plans["bot-1"]![0]?.status).toBe("completed");

    const s2 = chatReducer(s1, {
      type: "plan.update",
      botId: "bot-1",
      items: [],
      updatedAt: 1700000001000,
    });
    expect(s2.plans["bot-1"]).toBeNull();
  });

  it("46. context.update updates bot context usage", () => {
    const s1: ChatState = {
      ...initialChatState,
      bots: [dummyBot],
    };
    const s2 = chatReducer(s1, {
      type: "context.update",
      botId: "bot-1",
      usage: {
        tokens: 53000,
        contextWindow: 128000,
        percent: 42,
      },
    });
    expect(s2.bots[0]?.context?.percent).toBe(42);
    expect(s2.bots[0]?.context?.tokens).toBe(53000);
  });

  it("47. message.delivery updates user message delivery state", () => {
    const s1 = chatReducer(initialChatState, {
      type: "local.appendUserMessage",
      botId: "bot-1",
      text: "插话内容",
      id: "user-msg-1",
      clientId: "client-q",
      delivery: "queued",
    });
    expect(botConv(s1)?.messages[0]?.delivery).toBe("queued");

    const s2 = chatReducer(s1, {
      type: "message.delivery",
      botId: "bot-1",
      messageId: "user-msg-1",
      clientId: "client-q",
      state: "delivered",
    });
    expect(botConv(s2)?.messages[0]?.delivery).toBe("delivered");
  });

  it("clears the next wakeup when every routine is paused", () => {
    const at = Date.now() + 3600000;
    const paused = { id: "paused", botId: "bot-1", at, note: "检查", createdAt: 1, paused: true };
    const active = { ...paused, id: "active", at: at + 1000, paused: false };
    const state = { ...initialChatState, bots: [dummyBot] };
    const next = chatReducer(state, { type: "wakeup.update", botId: "bot-1", wakeups: [paused, active] });
    expect(next.bots[0]?.nextWakeupAt).toBe(active.at);
    const allPaused = chatReducer(next, { type: "wakeup.update", botId: "bot-1", wakeups: [paused] });
    expect(allPaused.bots[0]).not.toHaveProperty("nextWakeupAt");
    expect(allPaused.wakeups["bot-1"]).toEqual([paused]);
  });

  it("48. wakeup.update updates wakeups and nextWakeupAt", () => {
    const s1: ChatState = {
      ...initialChatState,
      bots: [dummyBot],
    };
    const futureTime = Date.now() + 3600000;
    const s2 = chatReducer(s1, {
      type: "wakeup.update",
      botId: "bot-1",
      wakeups: [
        {
          id: "w-1",
          botId: "bot-1",
          at: futureTime,
          note: "检查部署",
          createdAt: Date.now(),
        },
      ],
    });
    expect(s2.wakeups["bot-1"]).toHaveLength(1);
    expect(s2.bots[0]?.nextWakeupAt).toBe(futureTime);
  });

  it("49. context.compacted inserts system divider and resets tokens", () => {
    const s1: ChatState = {
      ...initialChatState,
      bots: [
        {
          ...dummyBot,
          context: { tokens: 100000, contextWindow: 128000, percent: 78 },
        },
      ],
    };
    const now = Date.now();
    const s2 = chatReducer(s1, {
      type: "context.compacted",
      botId: "bot-1",
      at: now,
      auto: false,
    });
    expect(botConv(s2)?.messages).toHaveLength(1);
    expect(botConv(s2)?.messages[0]?.role).toBe("system");
    expect(botConv(s2)?.messages[0]?.text).toContain("以上内容已压缩");
    expect(s2.bots[0]?.context?.tokens).toBeNull();
    expect(s2.bots[0]?.context?.percent).toBeNull();
  });

  it("49b. context.compacted shows the token drop when pi reports both counts", () => {
    const s1 = chatReducer(initialChatState, {
      type: "context.compacted",
      botId: "bot-1",
      at: Date.now(),
      auto: false,
      tokensBefore: 96_400,
      tokensAfter: 18_250,
    });
    expect(botConv(s1)?.messages[0]?.text).toBe("上下文已压缩：约 96k → 18k tokens");
  });

  it("49c. compactPending tracks queued busy compaction and clears on compacting, compacted, or idle", () => {
    const s1 = chatReducer(initialChatState, { type: "local.setCompactPending", botId: "bot-1", pending: true });
    expect(s1.compactPending["bot-1"]).toBe(true);

    const s2 = chatReducer(s1, {
      type: "bot.activity",
      botId: "bot-1",
      activity: { kind: "compacting", label: "正在压缩上下文", since: 1 },
    });
    expect(s2.compactPending["bot-1"]).toBeUndefined();

    const s3 = chatReducer(s1, { type: "context.compacted", botId: "bot-1", at: 2, auto: false });
    expect(s3.compactPending["bot-1"]).toBeUndefined();

    const s4 = chatReducer(s1, { type: "turn.state", botId: "bot-1", state: "idle" });
    expect(s4.compactPending["bot-1"]).toBeUndefined();
  });

  it("50. local.setHistory restores plan", () => {
    const s1 = chatReducer(initialChatState, {
      type: "local.setHistory",
      botId: "bot-1",
      messages: [],
      tools: [],
      hasMore: false,
      plan: [{ id: "1", text: "历史计划步骤", status: "pending" }],
    });
    expect(s1.plans["bot-1"]).toHaveLength(1);
    expect(s1.plans["bot-1"]![0]?.text).toBe("历史计划步骤");
  });

  it("52. a plan that finishes closes with a note in the transcript", () => {
    const s1 = chatReducer(initialChatState, {
      type: "plan.update",
      botId: "bot-1",
      items: [{ id: "1", text: "步骤 1", status: "in_progress" }],
      updatedAt: 1700000000000,
    });
    const s2 = chatReducer(s1, {
      type: "plan.update",
      botId: "bot-1",
      items: [{ id: "1", text: "步骤 1", status: "completed" }],
      updatedAt: 1700000001000,
    });
    expect(s2.plans["bot-1"]).toBeNull();
    expect(botConv(s2)?.messages.at(-1)?.text).toBe("计划已完成");

    const s3 = chatReducer(s2, {
      type: "plan.update",
      botId: "bot-1",
      items: [{ id: "1", text: "步骤 1", status: "completed" }],
      updatedAt: 1700000002000,
    });
    expect(botConv(s3)?.messages.filter((m) => m.text === "计划已完成")).toHaveLength(1);
  });

  it("52b. a plan with nothing left to do closes; a note only when something was done", () => {
    const s1 = chatReducer(initialChatState, {
      type: "plan.update",
      botId: "bot-1",
      items: [
        { id: "1", text: "步骤 1", status: "completed" },
        { id: "2", text: "步骤 2", status: "cancelled" },
      ],
      updatedAt: 1700000000000,
    });
    expect(s1.plans["bot-1"]).toBeNull();
    expect(botConv(s1)?.messages.at(-1)?.text).toBe("计划已完成");

    const s2 = chatReducer(initialChatState, {
      type: "plan.update",
      botId: "bot-1",
      items: [{ id: "1", text: "步骤 1", status: "cancelled" }],
      updatedAt: 1700000000000,
    });
    expect(s2.plans["bot-1"]).toBeNull();
    expect(botConv(s2)?.messages.some((m) => m.text === "计划已完成") === true).toBe(false);
  });

  it("53. the newest history page without a plan clears the one on screen", () => {
    let s = chatReducer(initialChatState, {
      type: "plan.update",
      botId: "bot-1",
      items: [{ id: "1", text: "步骤 1", status: "in_progress" }],
      updatedAt: 1700000000000,
    });
    s = chatReducer(s, { type: "local.mergeHistory", botId: "bot-1", messages: [], tools: [], hasMore: true });
    expect(s.plans["bot-1"]).toHaveLength(1);
    s = chatReducer(s, { type: "local.setHistory", botId: "bot-1", messages: [], tools: [], hasMore: false });
    expect(s.plans["bot-1"]).toBeNull();
  });

  it("51. local.appendUserMessage sets delivery queued when bot is running", () => {
    const s1: ChatState = {
      ...initialChatState,
      bots: [{ ...dummyBot, state: "running" }],
    };
    const s2 = chatReducer(s1, {
      type: "local.appendUserMessage",
      botId: "bot-1",
      text: "正在忙碌时发送",
    });
    expect(botConv(s2)?.messages[0]?.delivery).toBe("queued");
  });

  describe("group chat (rooms) reducer tests", () => {
    const sampleRoom = {
      id: "room-dev",
      name: "研发群",
      avatar: "💻",
      memberIds: ["bot-1", "bot-2"],
      adminId: "bot-1",
      speakingBotIds: [],
      queue: [],
      paused: false,
      lastMessageAt: 1000,
    };

    it("52. local.setRooms initializes rooms", () => {
      const next = chatReducer(initialChatState, {
        type: "local.setRooms",
        rooms: [sampleRoom],
      });
      expect(next.rooms).toHaveLength(1);
      expect(next.rooms[0]?.id).toBe("room-dev");
    });

    it("53. local.selectRoom switches activeRoomId and activeBotId", () => {
      const s1: ChatState = {
        ...initialChatState,
        activeBotId: "bot-1",
      };
      const next = chatReducer(s1, {
        type: "local.selectRoom",
        roomId: "room-dev",
      });
      expect(next.activeRoomId).toBe("room-dev");
      expect(next.activeBotId).toBeNull();
    });

    it("54. rooms.list updates room list preserving order", () => {
      const next = chatReducer(initialChatState, {
        type: "rooms.list",
        rooms: [sampleRoom],
      });
      expect(next.rooms).toHaveLength(1);
      expect(next.rooms[0]?.name).toBe("研发群");
    });

    it("55. room.update inserts new room or updates existing room state", () => {
      const s1 = chatReducer(initialChatState, {
        type: "local.setRooms",
        rooms: [sampleRoom],
      });
      const updatedRoom = {
        ...sampleRoom,
        speakingBotIds: ["bot-2"],
        queue: ["bot-1"],
        paused: true,
      };
      const s2 = chatReducer(s1, {
        type: "room.update",
        room: updatedRoom,
      });
      expect(s2.rooms[0]?.speakingBotIds).toEqual(["bot-2"]);
      expect(s2.rooms[0]?.paused).toBe(true);
      expect(s2.rooms[0]?.queue).toEqual(["bot-1"]);
    });

    it("55b. room.update with nobody speaking or queued clears a stuck room status", () => {
      const s1: ChatState = {
        ...initialChatState,
        rooms: [{ ...sampleRoom, speakingBotIds: ["bot-2"] }],
        presence: { "room:room-dev": { kind: "thinking", botId: "bot-2", since: 1 } },
      };
      const handedOn = chatReducer(s1, {
        type: "room.update",
        room: { ...sampleRoom, speakingBotIds: [], queue: ["bot-1"] },
      });
      // Someone is still queued: the status stays until they speak.
      expect(handedOn.presence["room:room-dev"]?.kind).toBe("thinking");
      const done = chatReducer(handedOn, { type: "room.update", room: sampleRoom });
      expect(done.presence["room:room-dev"]).toMatchObject({ kind: "idle", botId: "bot-2" });
      // A reconnect snapshot settles it the same way.
      const reloaded = chatReducer(s1, { type: "local.setRooms", rooms: [sampleRoom] });
      expect(reloaded.presence["room:room-dev"]?.kind).toBe("idle");
    });

    it("56. room.removed deletes room and clears activeRoomId if active", () => {
      const s1: ChatState = {
        ...initialChatState,
        rooms: [sampleRoom],
        activeRoomId: "room-dev",
      };
      const s2 = chatReducer(s1, {
        type: "room.removed",
        roomId: "room-dev",
      });
      expect(s2.rooms).toHaveLength(0);
      expect(s2.activeRoomId).toBeNull();
    });

    it("57. room.reset clears room messages and tools", () => {
      const s1: ChatState = {
        ...initialChatState,
        conversations: {
          "room:room-dev": {
            ...initialConversationState(),
            messages: [
              {
                id: "msg-1",
                botId: "",
                roomId: "room-dev",
                role: "user",
                text: "Hello",
                createdAt: 1000,
              },
            ],
            tools: {
              "tool-1": {
                id: "tool-1",
                botId: "bot-1",
                roomId: "room-dev",
                messageId: "msg-1",
                name: "bash",
                class: "activity",
                status: "ok",
                summary: "bash",
                startedAt: 1000,
              },
            },
          },
        },
      };
      const s2 = chatReducer(s1, {
        type: "room.reset",
        roomId: "room-dev",
      });
      expect(roomConv(s2)?.messages).toEqual([]);
      expect(roomConv(s2)?.tools).toEqual({});
    });

    it("58. local.setRoomHistory sets room messages, tools, and flags", () => {
      const s1 = chatReducer(initialChatState, {
        type: "local.setRoomHistory",
        roomId: "room-dev",
        messages: [
          {
            id: "msg-1",
            botId: "",
            roomId: "room-dev",
            role: "user",
            text: "历史消息",
            createdAt: 1000,
          },
        ],
        tools: [],
        hasMore: true,
      });
      expect(roomConv(s1)?.messages).toHaveLength(1);
      expect(roomConv(s1)?.historyLoaded).toBe(true);
      expect(roomConv(s1)?.hasMoreHistory).toBe(true);
    });

    it("59. local.mergeRoomHistory prepends older messages without duplicates", () => {
      const s1: ChatState = {
        ...initialChatState,
        conversations: {
          "room:room-dev": {
            ...initialConversationState(),
            messages: [
              {
                id: "msg-2",
                botId: "bot-1",
                roomId: "room-dev",
                role: "assistant",
                text: "新消息",
                createdAt: 2000,
              },
            ],
          },
        },
      };
      const s2 = chatReducer(s1, {
        type: "local.mergeRoomHistory",
        roomId: "room-dev",
        messages: [
          {
            id: "msg-1",
            botId: "",
            roomId: "room-dev",
            role: "user",
            text: "旧消息",
            createdAt: 1000,
          },
          {
            id: "msg-2",
            botId: "bot-1",
            roomId: "room-dev",
            role: "assistant",
            text: "新消息",
            createdAt: 2000,
          },
        ],
        tools: [],
        hasMore: false,
      });
      expect(roomConv(s2)?.messages).toHaveLength(2);
      expect(roomConv(s2)?.messages[0]?.id).toBe("msg-1");
      expect(roomConv(s2)?.messages[1]?.id).toBe("msg-2");
      expect(roomConv(s2)?.hasMoreHistory).toBe(false);
    });

    it("60. local.appendRoomUserMessage adds optimistic human message", () => {
      const s1 = chatReducer(initialChatState, {
        type: "local.appendRoomUserMessage",
        roomId: "room-dev",
        text: "@代码工人 请审查",
      });
      expect(roomConv(s1)?.messages).toHaveLength(1);
      expect(roomConv(s1)?.messages[0]?.role).toBe("user");
      expect(roomConv(s1)?.messages[0]?.text).toBe("@代码工人 请审查");
    });

    it("61. local.setRoomDraft saves draft per room", () => {
      const s1 = chatReducer(initialChatState, {
        type: "local.setRoomDraft",
        roomId: "room-dev",
        draft: "草稿内容",
      });
      expect(roomConv(s1)?.draft).toBe("草稿内容");
    });

    it("clears a room draft when sending", () => {
      const withDraft = chatReducer(initialChatState, {
        type: "local.setRoomDraft",
        roomId: "room-dev",
        draft: "未发送",
      });
      const next = chatReducer(withDraft, {
        type: "local.appendRoomUserMessage",
        roomId: "room-dev",
        text: "发送",
      });
      expect(roomConv(next)?.draft).toBe("");
    });

    it("62. message.start with roomId routes to roomMessages and sets roomStreamingMessageId", () => {
      const assistantMsg: ChatMessage = {
        id: "msg-ast-1",
        botId: "bot-1",
        roomId: "room-dev",
        role: "assistant",
        text: "",
        createdAt: 2000,
      };
      const s1 = chatReducer(initialChatState, {
        type: "message.start",
        message: assistantMsg,
      });
      expect(roomConv(s1)?.messages).toHaveLength(1);
      expect(roomConv(s1)?.streamingMessageId).toBe("msg-ast-1");
      expect(botConv(s1)).toBeUndefined();
    });

    it("63. message.delta with roomId accumulates room text", () => {
      const assistantMsg: ChatMessage = {
        id: "msg-ast-1",
        botId: "bot-1",
        roomId: "room-dev",
        role: "assistant",
        text: "第一句",
        createdAt: 2000,
      };
      const s1: ChatState = {
        ...initialChatState,
        conversations: {
          "room:room-dev": {
            ...initialConversationState(),
            messages: [assistantMsg],
            streamingMessageId: "msg-ast-1",
          },
        },
      };
      const s2 = chatReducer(s1, {
        type: "message.delta",
        botId: "bot-1",
        roomId: "room-dev",
        messageId: "msg-ast-1",
        textDelta: "，第二句",
      });
      expect(roomConv(s2)?.messages[0]?.text).toBe("第一句，第二句");
      expect(roomConv(s2)?.streamingMessageId).toBe("msg-ast-1");
    });

    it("63b. a room message that only receives message.end is added with its full text", () => {
      const next = chatReducer(initialChatState, {
        type: "message.end",
        botId: "bot-1",
        roomId: "room-dev",
        messageId: "msg-ast-end",
        message: {
          id: "msg-ast-end",
          botId: "bot-1",
          roomId: "room-dev",
          role: "assistant",
          text: "房间里的一次完整发言。",
          createdAt: 2000,
        },
      });
      expect(roomConv(next)?.messages).toHaveLength(1);
      expect(roomConv(next)?.messages[0]?.text).toBe("房间里的一次完整发言。");
    });

    it("64. message.end with roomId clears roomStreamingMessageId", () => {
      const assistantMsg: ChatMessage = {
        id: "msg-ast-1",
        botId: "bot-1",
        roomId: "room-dev",
        role: "assistant",
        text: "第一句，第二句",
        createdAt: 2000,
      };
      const s1: ChatState = {
        ...initialChatState,
        conversations: {
          "room:room-dev": {
            ...initialConversationState(),
            messages: [assistantMsg],
            streamingMessageId: "msg-ast-1",
          },
        },
      };
      const s2 = chatReducer(s1, {
        type: "message.end",
        botId: "bot-1",
        roomId: "room-dev",
        messageId: "msg-ast-1",
        message: assistantMsg,
      });
      expect(roomConv(s2)?.streamingMessageId).toBeNull();
    });

    it("65. tool.update with roomId routes to roomTools", () => {
      const tool: ToolCallView = {
        id: "tool-r-1",
        botId: "bot-1",
        roomId: "room-dev",
        messageId: "msg-ast-1",
        name: "web_search",
        class: "activity",
        status: "running",
        summary: "searching",
        startedAt: 1000,
      };
      const s1 = chatReducer(initialChatState, {
        type: "tool.update",
        tool,
      });
      expect(roomConv(s1)?.tools["tool-r-1"]).toBeDefined();
      expect(roomConv(s1)?.tools["tool-r-1"]?.name).toBe("web_search");
    });

    it("66. model.fallback with roomId inserts muted system line", () => {
      const s1 = chatReducer(initialChatState, {
        type: "model.fallback",
        botId: "bot-1",
        roomId: "room-dev",
        from: "deepseek/deepseek-reasoner",
        to: "deepseek/deepseek-chat",
        reason: "429 Rate Limit",
        at: 1000,
      });
      expect(roomConv(s1)?.messages).toHaveLength(1);
      const msg = roomConv(s1)?.messages[0]!;
      expect(msg.role).toBe("system");
      expect(msg.text).toBe(
        "主模型 deepseek/deepseek-reasoner 出错，已改用 deepseek/deepseek-chat（429 Rate Limit）",
      );
    });
  });

  describe("streaming and paragraph handling (M21 restoration)", () => {
    it("67. streaming paragraph split: splitBubbles produces separate bubbles from accumulated text", () => {
      let state = chatReducer(initialChatState, {
        type: "message.start",
        message: { id: "msg-stream", botId: "bot-1", role: "assistant", text: "", createdAt: 100 },
      });
      state = chatReducer(state, {
        type: "message.delta",
        botId: "bot-1",
        messageId: "msg-stream",
        textDelta: "第一段内容。\n\n第二段内容。\n\n第三段未完",
      });
      const text = botConv(state)?.messages[0]?.text ?? "";
      const bubbles = splitBubbles(text);
      expect(bubbles).toEqual(["第一段内容。", "第二段内容。", "第三段未完"]);
    });

    it("68. reconcile on message.end: end event authoritatively overrides partial text", () => {
      let state = chatReducer(initialChatState, {
        type: "message.start",
        message: { id: "msg-rec", botId: "bot-1", role: "assistant", text: "", createdAt: 100 },
      });
      state = chatReducer(state, {
        type: "message.delta",
        botId: "bot-1",
        messageId: "msg-rec",
        textDelta: "草稿部分",
      });
      expect(botConv(state)?.messages[0]?.text).toBe("草稿部分");
      state = chatReducer(state, {
        type: "message.end",
        botId: "bot-1",
        messageId: "msg-rec",
        message: {
          id: "msg-rec",
          botId: "bot-1",
          role: "assistant",
          text: "最终完整确定的权威正文。",
          createdAt: 100,
        },
      });
      expect(botConv(state)?.messages[0]?.text).toBe("最终完整确定的权威正文。");
      expect(botConv(state)?.streamingMessageId).toBeNull();
    });

    it("69. orphan delta: synthesizes assistant message with delta text and streamingMessageId", () => {
      const state = chatReducer(initialChatState, {
        type: "message.delta",
        botId: "bot-1",
        messageId: "msg-orphan",
        textDelta: "孤儿消息第一块",
      });
      expect(botConv(state)?.messages).toHaveLength(1);
      expect(botConv(state)?.messages[0]?.id).toBe("msg-orphan");
      expect(botConv(state)?.messages[0]?.text).toBe("孤儿消息第一块");
      expect(botConv(state)?.messages[0]?.role).toBe("assistant");
      expect(botConv(state)?.streamingMessageId).toBe("msg-orphan");
    });

    it("70. abort: turn.state idle resets streamingMessageId leaving partial text intact", () => {
      let state = chatReducer(initialChatState, {
        type: "message.start",
        message: { id: "msg-abort", botId: "bot-1", role: "assistant", text: "", createdAt: 100 },
      });
      state = chatReducer(state, {
        type: "message.delta",
        botId: "bot-1",
        messageId: "msg-abort",
        textDelta: "正在生成的回复，中断前的内容",
      });
      expect(botConv(state)?.streamingMessageId).toBe("msg-abort");
      expect(botConv(state)?.messages[0]?.text).toBe("正在生成的回复，中断前的内容");

      // User clicks stop -> server sends turn.state idle (no message.end)
      state = chatReducer(state, {
        type: "turn.state",
        botId: "bot-1",
        state: "idle",
      });
      expect(botConv(state)?.streamingMessageId).toBeNull();
      expect(botConv(state)?.messages[0]?.text).toBe("正在生成的回复，中断前的内容");
    });

    it("71. local.dismissApproval removes specific approval from state", () => {
      let state: ChatState = {
        ...initialChatState,
        approvals: {
          "appr-1": {
            approvalId: "appr-1",
            botId: "bot-1",
            command: "ls",
            reason: "test",
            resolvedDecision: "allow",
          },
          "appr-2": {
            approvalId: "appr-2",
            botId: "bot-1",
            command: "pwd",
            reason: "test2",
          },
        },
      };
      state = chatReducer(state, {
        type: "local.dismissApproval",
        approvalId: "appr-1",
      });
      expect(state.approvals["appr-1"]).toBeUndefined();
      expect(state.approvals["appr-2"]).toBeDefined();
    });

    it("72. local.appendUserMessage prunes resolved approvals but preserves pending approvals", () => {
      let state: ChatState = {
        ...initialChatState,
        bots: [dummyBot],
        approvals: {
          "appr-done": {
            approvalId: "appr-done",
            botId: "bot-1",
            command: "ldd /path/to/bin",
            reason: "check deps",
            resolvedDecision: "allow",
          },
          "appr-pending": {
            approvalId: "appr-pending",
            botId: "bot-1",
            command: "rm -rf /tmp/foo",
            reason: "cleanup",
          },
          "appr-other-bot": {
            approvalId: "appr-other-bot",
            botId: "bot-2",
            command: "ls",
            reason: "check",
            resolvedDecision: "allow",
          },
        },
      };

      state = chatReducer(state, {
        type: "local.appendUserMessage",
        botId: "bot-1",
        text: "接下来要做什么？",
      });

      // Resolved approval for bot-1 should be pruned so it doesn't linger below the new message
      expect(state.approvals["appr-done"]).toBeUndefined();
      // Pending approval for bot-1 must be kept
      expect(state.approvals["appr-pending"]).toBeDefined();
      // Resolved approval for other bots must not be touched
      expect(state.approvals["appr-other-bot"]).toBeDefined();
    });

    it("73. chat.reset clears approvals for the specified bot", () => {
      let state: ChatState = {
        ...initialChatState,
        bots: [dummyBot],
        approvals: {
          "appr-1": {
            approvalId: "appr-1",
            botId: "bot-1",
            command: "ls",
            reason: "test",
          },
          "appr-2": {
            approvalId: "appr-2",
            botId: "bot-2",
            command: "pwd",
            reason: "test2",
          },
        },
      };
      state = chatReducer(state, {
        type: "chat.reset",
        botId: "bot-1",
      });
      expect(state.approvals["appr-1"]).toBeUndefined();
      expect(state.approvals["appr-2"]).toBeDefined();
    });
  });

  it("keeps a server-queued message queued when the send ack arrives", () => {
    let state = chatReducer(initialChatState, {
      type: "local.appendUserMessage",
      botId: "main",
      text: "压缩时发",
      clientId: "c1",
      delivery: "queued",
    } as ChatAction);
    state = chatReducer(state, { type: "local.updateMessageDelivery", botId: "main", clientId: "c1", delivery: "delivered" } as ChatAction);
    expect(state.conversations["bot:main"]?.messages[0]?.delivery).toBe("queued");
    state = chatReducer(state, { type: "message.delivery", botId: "main", messageId: "x", clientId: "c1", state: "delivered" } as ChatAction);
    expect(state.conversations["bot:main"]?.messages[0]?.delivery).toBe("delivered");
    state = chatReducer(state, { type: "local.updateMessageDelivery", botId: "main", clientId: "c1", delivery: "failed" } as ChatAction);
    expect(state.conversations["bot:main"]?.messages[0]?.delivery).toBe("delivered");
  });

  describe("send confirmation races", () => {
    for (const scope of [{ botId: "main" }, { roomId: "team" }]) {
      const key = "botId" in scope ? "bot:main" : "room:team";
      const append: ChatAction = "botId" in scope
        ? { type: "local.appendUserMessage", botId: scope.botId, text: "你好", clientId: "c1", delivery: "sending" }
        : { type: "local.appendRoomUserMessage", roomId: scope.roomId, text: "你好", clientId: "c1", delivery: "sending" };
      const message: ChatMessage = {
        id: "server-1", botId: "botId" in scope ? scope.botId : "", ...scope,
        role: "user", text: "你好", clientId: "c1", createdAt: 100,
      };
      const confirmations: ChatAction[] = [
        { type: "message.start", message },
        { type: "message.end", botId: message.botId, ...scope, messageId: message.id, message },
        "botId" in scope
          ? { type: "local.setHistory", botId: scope.botId, messages: [message], tools: [], hasMore: false }
          : { type: "local.setRoomHistory", roomId: scope.roomId, messages: [message], tools: [], hasMore: false },
        { type: "local.updateMessageDelivery", ...scope, clientId: "c1", delivery: "delivered" },
      ];
      const failure: ChatAction = { type: "local.updateMessageDelivery", ...scope, clientId: "c1", delivery: "failed" };

      for (const confirmation of confirmations) {
        it(`${key}: ignores a request failure after ${confirmation.type} confirms the send`, () => {
          let state = chatReducer(initialChatState, append);
          state = chatReducer(state, confirmation);
          state = chatReducer(state, failure);
          const messages = state.conversations[key]?.messages;
          expect(messages).toHaveLength(1);
          expect(messages?.[0]?.delivery).not.toBe("failed");
          expect(messages?.[0]?.delivery).not.toBe("sending");
        });
      }

      it(`${key}: still marks an unconfirmed send failed and recovers on a late echo`, () => {
        let state = chatReducer(initialChatState, append);
        state = chatReducer(state, failure);
        expect(state.conversations[key]?.messages[0]?.delivery).toBe("failed");
        state = chatReducer(state, { type: "message.start", message });
        expect(state.conversations[key]?.messages).toHaveLength(1);
        expect(state.conversations[key]?.messages[0]?.delivery).not.toBe("failed");
      });
    }

    const append: ChatAction = {
      type: "local.appendUserMessage", botId: "main", text: "插话", clientId: "c1", delivery: "queued",
    };
    const message: ChatMessage = {
      id: "server-1", botId: "main", role: "user", text: "插话", clientId: "c1", createdAt: 100, delivery: "queued",
    };
    const failure: ChatAction = {
      type: "local.updateMessageDelivery", botId: "main", clientId: "c1", delivery: "failed",
    };
    const confirmations: ChatAction[] = [
      { type: "message.start", message },
      { type: "message.delivery", botId: "main", messageId: message.id, clientId: "c1", state: "queued" },
      { type: "local.updateMessageDelivery", botId: "main", clientId: "c1", delivery: "delivered" },
      { type: "local.setHistory", botId: "main", messages: [], pending: [message], tools: [], hasMore: false },
    ];
    for (const confirmation of confirmations) {
      it(`keeps a confirmed queue entry queued after ${confirmation.type} and a request failure`, () => {
        let state = chatReducer(initialChatState, append);
        state = chatReducer(state, confirmation);
        state = chatReducer(state, failure);
        expect(state.conversations["bot:main"]?.messages).toHaveLength(1);
        expect(state.conversations["bot:main"]?.messages[0]?.delivery).toBe("queued");
      });
    }

    it("marks an optimistic queue entry failed if the server has not confirmed it", () => {
      const state = chatReducer(chatReducer(initialChatState, append), failure);
      expect(state.conversations["bot:main"]?.messages[0]?.delivery).toBe("failed");
    });
  });

  describe("older history", () => {
    const msg = (id: string, createdAt: number): ChatMessage => ({
      id,
      botId: "bot-1",
      role: "user",
      text: id,
      origin: "human",
      createdAt,
    });
    const loaded = (messages: ChatMessage[], hasMore: boolean) => ({
      ...initialConversationState(),
      messages,
      historyLoaded: true,
      hasMoreHistory: hasMore,
    });

    it("pages from the earliest loaded message", () => {
      expect(earlierHistoryBefore([msg("b", 200), msg("a", 100), msg("c", 300)])).toEqual({ createdAt: 100, id: "a" });
      expect(earlierHistoryBefore([msg("z", 100), msg("a", 100)])).toEqual({ createdAt: 100, id: "z" });
      expect(earlierHistoryBefore([])).toBeNull();
    });

    it("prepends equal-time pages so the next cursor advances", () => {
      let state: ChatState = { ...initialChatState, conversations: { "bot:bot-1": loaded([msg("b", 7)], true) } };
      state = chatReducer(state, { type: "local.mergeHistory", botId: "bot-1", messages: [msg("a", 7)], tools: [], hasMore: true });
      const messages = state.conversations["bot:bot-1"]!.messages;
      expect(messages.map((m) => m.id)).toEqual(["a", "b"]);
      expect(earlierHistoryBefore(messages)).toEqual({ createdAt: 7, id: "a" });
    });

    it("loads only when there is an older page and none is in flight", () => {
      expect(canLoadEarlier(undefined)).toBe(false);
      expect(canLoadEarlier(loaded([msg("a", 1)], false))).toBe(false);
      expect(canLoadEarlier(loaded([], true))).toBe(false);
      expect(canLoadEarlier(loaded([msg("a", 1)], true))).toBe(true);
      expect(canLoadEarlier({ ...loaded([msg("a", 1)], true), loadingEarlier: true })).toBe(false);
    });

    it("marks a page in flight for its conversation and clears it when it ends", () => {
      let s: ChatState = { ...initialChatState, conversations: { "bot:bot-1": loaded([msg("a", 1)], true) } };
      s = chatReducer(s, { type: "local.earlierHistoryStart", key: "bot:bot-1" });
      expect(botConv(s)?.loadingEarlier).toBe(true);
      s = chatReducer(s, { type: "local.earlierHistoryEnd", key: "bot:bot-1" });
      expect(botConv(s)?.loadingEarlier).toBe(false);
    });

    it("prepends an older page in time order and keeps the newer messages", () => {
      let s: ChatState = { ...initialChatState, conversations: { "bot:bot-1": loaded([msg("c", 300), msg("d", 400)], true) } };
      s = chatReducer(s, {
        type: "local.mergeHistory",
        botId: "bot-1",
        messages: [msg("a", 100), msg("b", 200)],
        tools: [],
        hasMore: false,
      });
      expect(botConv(s)?.messages.map((m) => m.id)).toEqual(["a", "b", "c", "d"]);
      expect(botConv(s)?.hasMoreHistory).toBe(false);
    });
  });

  it("keeps one bubble for an image message: the optimistic copy and the server echo share a clientId", () => {
    const photo = { kind: "image" as const, url: "/api/media/cat.png", mimeType: "image/png" };
    let state = chatReducer(initialChatState, {
      type: "local.appendUserMessage",
      botId: "main",
      text: "看看这张",
      clientId: "c-img",
      attachments: [photo],
      delivery: "sending",
    } as ChatAction);
    // pi's echo, matched to the sent message by its text, comes back as start + end with the clientId.
    const echo = { id: "pi-u1", botId: "main", role: "user" as const, text: "看看这张", clientId: "c-img", attachments: [photo], createdAt: 5 };
    state = chatReducer(state, { type: "message.start", message: echo } as ChatAction);
    state = chatReducer(state, { type: "message.end", botId: "main", messageId: "pi-u1", message: echo } as ChatAction);
    const users = state.conversations["bot:main"]?.messages.filter((message) => message.role === "user") ?? [];
    expect(users).toHaveLength(1);
    expect(users[0]?.text).toBe("看看这张");
    expect(users[0]?.attachments).toEqual([photo]);
  });

  describe("presence store",
    () => {
      const room = {
        id: "room-dev",
        name: "研发群",
        avatar: "💻",
        memberIds: ["bot-1", "bot-2"],
        adminId: "bot-1",
        speakingBotIds: [],
        queue: [] as string[],
        paused: false,
        lastMessageAt: 1000,
      };

      it("writes 1:1 presence from bot.activity without roomId",
        () => {
          const s1: ChatState = { ...initialChatState, bots: [dummyBot] };
          const s2 = chatReducer(s1, {
            type: "bot.activity",
            botId: "bot-1",
            activity: { kind: "thinking", label: "思考中", since: 1 },
          });
          expect(s2.presence["bot:bot-1"]?.kind).toBe("thinking");
          expect(s2.bots[0]?.activity?.kind).toBe("thinking");
          expect(s2.presence["room:room-dev"]).toBeUndefined();
        });

      it("routes room-scoped activity to the room and leaves the 1:1 view idle",
        () => {
          const s1: ChatState = {
            ...initialChatState,
            bots: [dummyBot, dummyBot2],
            rooms: [room],
            presence: { "bot:bot-1": { kind: "idle", botId: "bot-1", since: 0 } },
          };
          const s2 = chatReducer(s1, {
            type: "bot.activity",
            botId: "bot-1",
            activity: {
              kind: "tool",
              label: "正在运行 bash: pnpm test",
              since: 2,
              roomId: "room-dev",
            },
          });
          expect(s2.presence["room:room-dev"]?.kind).toBe("working");
          expect(s2.presence["room:room-dev"]?.botId).toBe("bot-1");
          expect(s2.presence["bot:bot-1"]?.kind).toBe("idle");
          expect(s2.bots[0]?.activity).toBeUndefined();
          expect(s2.bots[0]?.state).toBe("idle");
        });

      it("routes turn.state with roomId to the room only",
        () => {
          const s1: ChatState = {
            ...initialChatState,
            bots: [{ ...dummyBot, state: "idle" }],
            rooms: [room],
          };
          const s2 = chatReducer(s1, {
            type: "turn.state",
            botId: "bot-1",
            roomId: "room-dev",
            state: "running",
          });
          expect(s2.presence["room:room-dev"]?.kind).toBe("thinking");
          expect(s2.bots[0]?.state).toBe("idle");
          expect(s2.presence["bot:bot-1"]).toBeUndefined();
        });

      it("sets optimistic received and clears it on real activity or expire",
        () => {
          let s = chatReducer(initialChatState, {
            type: "local.presenceReceived",
            key: "bot:bot-1",
            botId: "bot-1",
          });
          expect(s.presence["bot:bot-1"]?.kind).toBe("received");
          expect(s.presence["bot:bot-1"]?.until).toBeGreaterThan(Date.now());

          s = chatReducer(s, {
            type: "bot.activity",
            botId: "bot-1",
            activity: { kind: "thinking", label: "思考中", since: Date.now() },
          });
          expect(s.presence["bot:bot-1"]?.kind).toBe("thinking");

          s = chatReducer(initialChatState, {
            type: "local.presenceReceived",
            key: "room:room-dev",
          });
          s = chatReducer(s, { type: "local.presenceExpire", key: "room:room-dev" });
          expect(s.presence["room:room-dev"]?.kind).toBe("idle");
        });

      it("does not let optimistic received overwrite working",
        () => {
          const s1 = chatReducer(
            { ...initialChatState, presence: { "bot:bot-1": { kind: "working", label: "正在处理", botId: "bot-1", since: 1 } } },
            { type: "local.presenceReceived", key: "bot:bot-1", botId: "bot-1" },
          );
          expect(s1.presence["bot:bot-1"]?.kind).toBe("working");
        });

      it("idles the room, not 1:1, when activity is cleared after a room turn",
        () => {
          let s: ChatState = {
            ...initialChatState,
            bots: [dummyBot],
            rooms: [room],
            presence: {
              "bot:bot-1": { kind: "idle", botId: "bot-1", since: 0 },
              "room:room-dev": { kind: "replying", botId: "bot-1", since: 1 },
            },
          };
          s = chatReducer(s, { type: "bot.activity", botId: "bot-1", activity: null });
          expect(s.presence["room:room-dev"]?.kind).toBe("idle");
          expect(s.presence["bot:bot-1"]?.kind).toBe("idle");
          expect(s.bots[0]?.activity).toBeUndefined();
        });
    });
});


describe("conversationPreview", () => {
  it("shows the last owner-facing line instead of a bot-to-bot exchange", () => {
    const state: ChatState = {
      ...initialChatState,
      conversations: {
        "bot:bot-1": {
          ...initialConversationState(),
          historyLoaded: true,
          messages: [
            { id: "u1", botId: "bot-1", role: "user", text: "你们俩聊两句", createdAt: 1 },
            { id: "a1", botId: "bot-1", role: "assistant", text: "我去问问", createdAt: 2 },
            {
              id: "ask-out:a1",
              botId: "bot-1",
              role: "assistant",
              text: "你平时接哪种活？",
              createdAt: 3,
              origin: "bot",
              fromBotId: "bot-2",
            },
            { id: "ack", botId: "bot-1", role: "system", text: "已发给 代码工人 Bot，等它回复", createdAt: 4 },
            {
              id: "ask1",
              botId: "bot-1",
              role: "user",
              text: "[ASK] 代码工人 Bot 回复了你的问题「你平时接哪种活？」：\n我接提醒和盯梢",
              createdAt: 5,
              origin: "bot",
              fromBotId: "bot-2",
            },
          ],
        },
      },
    };
    expect(conversationPreview(state, "bot:bot-1")).toEqual({ text: "我去问问", time: 2 });
  });

  it("keeps the server preview until the history loads", () => {
    const state: ChatState = {
      ...initialChatState,
      previews: { "bot:bot-1": { text: "早上好", time: 7 } },
    };
    expect(conversationPreview(state, "bot:bot-1")).toEqual({ text: "早上好", time: 7 });
  });

  it("closes an open lightbox when switching bots or rooms", () => {
    const withLightbox: ChatState = {
      ...initialChatState,
      activeBotId: "bot-1",
      lightboxUrl: "/media/a.png",
      lightboxUrls: ["/media/a.png", "/media/b.png"],
    };
    const nextBot = chatReducer(withLightbox, { type: "local.selectBot", botId: "bot-2" });
    expect(nextBot.lightboxUrl).toBeNull();
    expect(nextBot.lightboxUrls).toBeUndefined();

    const nextRoom = chatReducer(withLightbox, { type: "local.selectRoom", roomId: "room-1" });
    expect(nextRoom.lightboxUrl).toBeNull();
    expect(nextRoom.lightboxUrls).toBeUndefined();
  });
});
