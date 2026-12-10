import { describe, expect, it } from "vitest";
import type { BotActivity, BotView, ChatMessage, JobView, RoomView, ToolCallView } from "@pibot/protocol";
import { chatReducer, conversationPreview, initialChatState, initialConversationState } from "../state/chatReducer.js";
import type { ChatState, Presence } from "../types.js";
import { keepStableRecord } from "../hooks/useStableRecord.js";
import {
  chatListPresence,
  jobsOfChat,
  presenceWithJobs,
  samePresence,
  capChars,
  IDLE_PRESENCE,
  presenceDotClass,
  presenceFromActivity,
  presenceFromTurnState,
  presenceLabel,
  presenceToActivity,
  presenceToTurnState,
  RECEIVED_TTL_MS,
  resolvePresence,
  selectPresence,
  showsStatusLine,
  workingLabelFromTool,
} from "./presence.js";

function tool(name: string, summary: string, extra: Partial<ToolCallView> = {}): ToolCallView {
  return {
    id: `${name}-1`,
    botId: "bot-1",
    messageId: "a1",
    name,
    class: "activity",
    summary,
    status: "running",
    startedAt: 1,
    ...extra,
  };
}

describe("presenceLabel", () => {
  it("returns one short word per kind and nothing when idle", () => {
    expect(presenceLabel({ kind: "idle", since: 0 })).toBe("");
    expect(presenceLabel({ kind: "received", since: 1 })).toBe("正在输入");
    expect(presenceLabel({ kind: "thinking", since: 1 })).toBe("思考中");
    expect(presenceLabel({ kind: "working", label: "正在跑测试", since: 1 })).toBe("正在跑测试");
    expect(presenceLabel({ kind: "working", since: 1 })).toBe("正在处理");
    expect(presenceLabel({ kind: "replying", since: 1 })).toBe("正在回复");
    expect(presenceLabel({ kind: "waiting", label: "等待确认", since: 1 })).toBe("等待确认");
    expect(presenceLabel({ kind: "waiting", since: 1 })).toBe("等待中");
  });

  it("prefixes the speaking bot in a room", () => {
    expect(presenceLabel({ kind: "received", botId: "a", since: 1 }, "Alice")).toBe("Alice 正在输入");
    expect(presenceLabel({ kind: "thinking", botId: "a", since: 1 }, "Alice")).toBe("Alice 思考中");
    expect(presenceLabel({ kind: "replying", botId: "a", since: 1 }, "Alice")).toBe("Alice 正在回复");
    expect(presenceLabel({ kind: "working", label: "正在跑测试", botId: "a", since: 1 }, "Alice")).toBe(
      "Alice 正在跑测试",
    );
  });

  it("never shows commands, paths, or tool names", () => {
    const words = [
      presenceLabel({ kind: "working", label: "正在处理", since: 1 }),
      presenceLabel(presenceFromActivity({ kind: "tool", label: "正在运行 bash: pnpm test", since: 1 }, "bot-1")),
    ];
    for (const word of words) {
      expect(word).not.toMatch(/bash|pnpm|test|\//);
      expect(Array.from(word).length).toBeLessThanOrEqual(12);
    }
  });

  it("caps a working label at 20 characters", () => {
    expect(presenceLabel({ kind: "working", label: "正在处理一件非常非常长的事情还没有做完呢吧", since: 1 })).toBe(
      capChars("正在处理一件非常非常长的事情还没有做完呢吧", 20),
    );
  });
});

describe("presenceFromActivity", () => {
  it("keeps the fixed busy-elsewhere line for a group turn waiting on private chat", () => {
    const next = presenceFromActivity({ kind: "waiting_bot", label: "忙着，稍后回", since: 9 }, "bot-1");
    expect(next).toMatchObject({ kind: "waiting", label: "忙着，稍后回" });
    expect(presenceToActivity(next)?.kind).toBe("waiting_bot");
  });

  it("maps protocol kinds onto the six presence kinds without copying command labels", () => {
    const cases: Array<[BotActivity["kind"], Presence["kind"], string | undefined]> = [
      ["received", "received", undefined],
      ["thinking", "thinking", undefined],
      ["replying", "replying", undefined],
      ["tool", "working", "正在处理"],
      ["waiting_approval", "waiting", "等待确认"],
      ["waiting_input", "waiting", "等你选择"],
      ["waiting_bot", "waiting", "等待其他助手回复"],
      ["compacting", "working", "正在压缩"],
    ];
    for (const [kind, wantKind, wantLabel] of cases) {
      const next = presenceFromActivity({ kind, label: "正在运行 bash: /tmp/x", since: 9 }, "bot-1");
      expect(next.kind).toBe(wantKind);
      expect(next.botId).toBe("bot-1");
      expect(next.label).toBe(wantLabel);
      expect(JSON.stringify(next)).not.toContain("bash");
    }
  });
});

describe("live thinking phrase", () => {
  it("keeps core's 正在 phrase and falls back to 思考中 for anything else", () => {
    const live = presenceFromActivity({ kind: "thinking", label: "正在确认手动触发机制", since: 9 }, "bot-1");
    expect(presenceLabel(live)).toBe("正在确认手动触发机制");
    expect(presenceLabel(live, "Alice")).toBe("Alice 正在确认手动触发机制");
    expect(presenceToActivity(live)).toEqual({ kind: "thinking", label: "正在确认手动触发机制", since: 9 });
    expect(presenceLabel(presenceFromActivity({ kind: "thinking", label: "思考中", since: 9 }, "bot-1"))).toBe("思考中");
  });

  it("survives a turn.state ping", () => {
    const live: Presence = { kind: "thinking", label: "正在核对配置", botId: "bot-1", since: 1 };
    expect(presenceFromTurnState("running", "bot-1", live)).toBe(live);
  });
});

describe("presenceFromTurnState", () => {
  it("does not downgrade working or replying to thinking", () => {
    const working: Presence = { kind: "working", label: "正在处理", botId: "bot-1", since: 1 };
    expect(presenceFromTurnState("running", "bot-1", working).kind).toBe("working");
    const replying: Presence = { kind: "replying", botId: "bot-1", since: 1 };
    expect(presenceFromTurnState("running", "bot-1", replying).kind).toBe("replying");
  });

  it("promotes idle/received to thinking when the turn starts", () => {
    expect(presenceFromTurnState("running", "bot-1", undefined).kind).toBe("thinking");
    expect(presenceFromTurnState("running", "bot-1", { kind: "received", botId: "bot-1", since: 1 }).kind).toBe(
      "thinking",
    );
  });

  it("maps idle and waiting_approval", () => {
    expect(presenceFromTurnState("idle", "bot-1", { kind: "thinking", botId: "bot-1", since: 1 }).kind).toBe("idle");
    expect(presenceFromTurnState("waiting_approval", "bot-1", undefined)).toMatchObject({
      kind: "waiting",
      label: "等待确认",
    });
  });
});

describe("resolvePresence", () => {
  it("expires received after the ttl", () => {
    const received: Presence = { kind: "received", botId: "bot-1", since: 1, until: 1_000 };
    expect(resolvePresence(received, 999).kind).toBe("received");
    expect(resolvePresence(received, 1_000).kind).toBe("idle");
    expect(resolvePresence(undefined).kind).toBe("idle");
    expect(resolvePresence(IDLE_PRESENCE).kind).toBe("idle");
  });
});

describe("selectPresence", () => {
  it("fills a working label from the running tool in that conversation", () => {
    const state: ChatState = {
      ...initialChatState,
      presence: {
        "bot:bot-1": { kind: "working", label: "正在处理", botId: "bot-1", since: 1 },
      },
      conversations: {
        "bot:bot-1": {
          ...initialConversationState(),
          tools: { t1: tool("bash", "bash: pnpm test") },
        },
      },
    };
    const next = selectPresence(state, "bot:bot-1");
    expect(next.kind).toBe("working");
    expect(next.label).toBe("正在操作电脑");
    expect(next.label).not.toMatch(/bash|pnpm/);
  });

  it("fills a working label from the running tool's intent", () => {
    const state: ChatState = {
      ...initialChatState,
      presence: {
        "bot:bot-1": { kind: "working", label: "正在处理", botId: "bot-1", since: 1 },
      },
      conversations: {
        "bot:bot-1": {
          ...initialConversationState(),
          tools: { t1: tool("bash", "bash: pnpm test", { intent: "跑一遍测试" }) },
        },
      },
    };
    expect(selectPresence(state, "bot:bot-1").label).toBe("跑一遍测试");
  });

  it("does not read another conversation's tools", () => {
    const state: ChatState = {
      ...initialChatState,
      presence: {
        "bot:bot-1": { kind: "idle", botId: "bot-1", since: 1 },
        "room:room-1": { kind: "working", label: "正在处理", botId: "bot-1", since: 1 },
      },
      conversations: {
        "bot:bot-1": {
          ...initialConversationState(),
          tools: { t1: tool("bash", "bash: pnpm test") },
        },
        "room:room-1": {
          ...initialConversationState(),
          tools: { t2: tool("web_search", "web_search: q", { id: "t2", messageId: "r1" }) },
        },
      },
    };
    expect(selectPresence(state, "bot:bot-1").kind).toBe("idle");
    expect(selectPresence(state, "room:room-1").label).toBe("正在搜索");
  });
});

describe("workingLabelFromTool", () => {
  it("reuses the activity phrase table and stays within 20 characters", () => {
    expect(workingLabelFromTool(tool("bash", "bash: pnpm test"))).toBe("正在操作电脑");
    expect(workingLabelFromTool(tool("web_search", "web_search: x"))).toBe("正在搜索");
    expect(Array.from(workingLabelFromTool(tool("bash", "bash: ls"))).length).toBeLessThanOrEqual(20);
  });

  it("prefers the model-written intent over the phrase table", () => {
    expect(workingLabelFromTool(tool("bash", "bash: pnpm test", { intent: "跑一遍测试" }))).toBe("跑一遍测试");
    expect(
      workingLabelFromTool(
        tool("bash", "bash: pnpm test", { intent: "正在处理一件非常非常长的事情还没有做完呢吧" }),
      ),
    ).toBe(capChars("正在处理一件非常非常长的事情还没有做完呢吧", 20));
    expect(workingLabelFromTool(tool("bash", "bash: pnpm test", { intent: "   " }))).toBe("正在操作电脑");
  });
});

describe("showsStatusLine", () => {
  it("shows a waiting state unless a card on screen already says it", () => {
    const waiting: Presence = { kind: "waiting", label: "等待其他助手回复", since: 1 };
    expect(showsStatusLine(waiting, false)).toBe(true);
    expect(showsStatusLine(waiting, true)).toBe(false);
    expect(showsStatusLine({ kind: "waiting", label: "等你选择", since: 1 }, false)).toBe(true);
    expect(showsStatusLine({ kind: "idle", since: 0 }, false)).toBe(false);
    // Busy states are not the card's business.
    expect(showsStatusLine({ kind: "thinking", since: 1 }, true)).toBe(true);
    expect(showsStatusLine({ kind: "replying", since: 1 }, false)).toBe(true);
  });
});

describe("presence helpers", () => {
  it("maps dots, turn state, and activity for avatars from the same presence", () => {
    expect(presenceDotClass({ kind: "idle", since: 0 })).toBe("is-idle");
    expect(presenceDotClass({ kind: "thinking", since: 1 })).toBe("is-thinking");
    expect(presenceDotClass({ kind: "working", since: 1 })).toBe("is-tool");
    expect(presenceDotClass({ kind: "waiting", since: 1 })).toBe("is-waiting");
    expect(presenceToTurnState({ kind: "thinking", since: 1 })).toBe("running");
    expect(presenceToTurnState({ kind: "waiting", since: 1 })).toBe("waiting_approval");
    expect(presenceToActivity({ kind: "idle", since: 0 })).toBeNull();
    expect(presenceToActivity({ kind: "received", since: 1 })?.kind).toBe("received");
  });

  it("keeps RECEIVED_TTL_MS at ten seconds", () => {
    expect(RECEIVED_TTL_MS).toBe(10_000);
  });
});

describe("presenceWithJobs", () => {
  const job = (patch: Partial<JobView>): JobView =>
    ({ id: "j1", botId: "hard", kind: "shell", title: "全量测试", status: "running", startedAt: 100, ...patch }) as JobView;

  it("speaks for an idle chat while a background job runs, naming the oldest job and its bot", () => {
    const shown = presenceWithJobs(IDLE_PRESENCE, [job({ id: "j2", botId: "slim", startedAt: 200 }), job({})]);
    expect(shown).toEqual({ kind: "waiting", label: "等「全量测试」跑完", botId: "hard", since: 100 });
    expect(presenceLabel(shown, "健壮性")).toBe("健壮性 等「全量测试」跑完");
  });

  it("leaves a busy chat and finished jobs alone", () => {
    const thinking: Presence = { kind: "thinking", botId: "lead", since: 1 };
    expect(presenceWithJobs(thinking, [job({})])).toBe(thinking);
    expect(presenceWithJobs(IDLE_PRESENCE, [job({ status: "succeeded" })])).toBe(IDLE_PRESENCE);
  });

  it("does not show a raw command as the job's name", () => {
    const shown = presenceWithJobs(IDLE_PRESENCE, [job({ title: "cd /repo && pytest -q", command: "cd /repo && pytest -q --tb=short" })]);
    expect(presenceLabel(shown, "健壮性")).toBe("健壮性 等「后台命令」跑完");
  });
});

describe("chatListPresence", () => {
  const job = (patch: Partial<JobView>): JobView =>
    ({ id: "j1", botId: "a", kind: "shell", title: "全量测试", status: "running", startedAt: 100, ...patch }) as JobView;
  const base: ChatState = {
    ...initialChatState,
    bots: [{ id: "a", name: "精简", state: "idle" } as BotView, { id: "b", name: "健壮", state: "idle" } as BotView],
    rooms: [{ id: "r1", name: "开发群", memberIds: ["a", "b"], speakingBotIds: [], queue: [] } as unknown as RoomView],
  };

  it("puts a job on the chat it was started from: a group's on the group, any other on the bot's own chat", () => {
    const jobs = { a: { j1: job({}), j2: job({ id: "j2", roomId: "r1", title: "构建", startedAt: 50 }) } };
    expect(jobsOfChat(jobs, "bot:a").map((item) => item.id)).toEqual(["j1"]);
    expect(jobsOfChat(jobs, "room:r1").map((item) => item.id)).toEqual(["j2"]);

    const rows = chatListPresence({ ...base, jobs: { a: { j2: job({ id: "j2", roomId: "r1", title: "构建" }) } } });
    expect(presenceLabel(rows["room:r1"]!, "精简")).toBe("精简 等「构建」跑完");
    expect(rows["bot:a"]!.kind).toBe("idle");
    expect(rows["bot:b"]!.kind).toBe("idle");
  });

  it("keeps the same rows while a reply streams, so the chat list need not re-render", () => {
    const started = chatReducer(
      { ...base, presence: { "bot:a": { kind: "replying", botId: "a", since: 5 } }, jobs: { b: { j1: job({ botId: "b" }) } } },
      { type: "message.start", message: { id: "m1", botId: "a", role: "assistant", text: "", createdAt: 5 } as ChatMessage },
    );
    const before = chatListPresence(started, 10);
    let state = started;
    for (const textDelta of ["你", "好"]) {
      state = chatReducer(state, { type: "message.delta", botId: "a", messageId: "m1", textDelta });
    }
    const after = chatListPresence(state, 10);
    expect(after).not.toBe(before);
    expect(keepStableRecord(before, after, samePresence)).toBe(before);
    expect(conversationPreview(state, "bot:a")).toEqual(conversationPreview(started, "bot:a"));

    const changed = chatListPresence({ ...state, presence: { "bot:a": { kind: "idle", botId: "a", since: 20 } } }, 10);
    expect(keepStableRecord(before, changed, samePresence)).toBe(changed);
  });
});
