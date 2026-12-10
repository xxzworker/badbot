import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attachment, BotActivity, ChatMessage, ServerEvent } from "@pibot/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ASK_BOT_MAX_HOPS,
  ASK_BOT_PROMPT_SECTION,
  ASK_BOT_MAX_PENDING,
  ASK_BOT_REMIND_MS,
  createAskBotRuntime,
  type AskBotRuntime,
} from "./runtime.js";
import { enterRoomTurn } from "../rooms/turn-context.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Delivery {
  botId: string;
  text: string;
  fromBotId: string;
  attachments?: Attachment[];
  reply?: boolean;
}

interface Harness {
  runtime: AskBotRuntime;
  deliveries: Delivery[];
  notices: Array<{ botId: string; text: string }>;
  notes: Array<{ botId: string; text: string; attachments?: Attachment[] }>;
  statuses: Array<{ botId: string; activity: BotActivity | null }>;
  dataDir: string;
  workspaceDir: string;
  mediaDir: string;
  failTargets: Set<string>;
  failNotes: Set<string>;
  busy: Set<string>;
}

function harness(dataDir?: string): Harness {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "pibot-asks-"));
  if (dataDir === undefined) dirs.push(dir);
  const deliveries: Delivery[] = [];
  const notices: Array<{ botId: string; text: string }> = [];
  const notes: Array<{ botId: string; text: string; attachments?: Attachment[] }> = [];
  const statuses: Array<{ botId: string; activity: BotActivity | null }> = [];
  const failTargets = new Set<string>();
  const failNotes = new Set<string>();
  const busy = new Set<string>();
  const workspaceDir = join(dir, "workspace");
  const mediaDir = join(dir, "media");
  mkdirSync(workspaceDir, { recursive: true });
  let copyId = 0;
  const runtime = createAskBotRuntime({
    dataDir: dir,
    listBots: () => [
      { id: "alice", name: "Alice", description: "设计助手" },
      { id: "bob", name: "Bob", description: "工程助手\n第二行" },
      { id: "carol", name: "Carol" },
      { id: "dave", name: "Dave" },
    ],
    deliver: async (input) => {
      if (failTargets.has(input.botId)) throw new Error("down");
      deliveries.push(input);
    },
    notice: (botId, text) => {
      notices.push({ botId, text });
    },
    leaveNote: async (botId, text, attachments) => {
      if (failNotes.has(botId)) throw new Error("down");
      notes.push({ botId, text, ...(attachments === undefined ? {} : { attachments }) });
    },
    media: {
      cwd: workspaceDir,
      mediaDir,
      mediaUrl: (fileName) => `/api/v1/media/${fileName}`,
      newId: () => `copy-${String(++copyId)}`,
    },
    onStatus: (botId, activity) => {
      statuses.push({ botId, activity });
    },
    isBusy: (botId) => busy.has(botId),
    now: () => 1000,
  });
  return {
    runtime,
    deliveries,
    notices,
    notes,
    statuses,
    dataDir: dir,
    workspaceDir,
    mediaDir,
    failTargets,
    failNotes,
    busy,
  };
}

function message(
  botId: string,
  role: ChatMessage["role"],
  text: string,
  id: string,
): ChatMessage {
  return { id, botId, role, text, createdAt: 1000 };
}

function userStart(botId: string, text: string): ServerEvent {
  const item = message(botId, "user", text, `u-${botId}-${text}`);
  return { type: "message.start", message: item };
}

function assistantEnd(botId: string, text: string): ServerEvent {
  const item = message(botId, "assistant", text, `a-${botId}-${text}`);
  return { type: "message.end", botId, messageId: item.id, message: item };
}

function idle(botId: string): ServerEvent {
  return { type: "turn.state", botId, state: "idle" };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe("ASK_BOT_PROMPT_SECTION", () => {
  it("asks for a self-contained hand-off that says what done looks like", () => {
    expect(ASK_BOT_PROMPT_SECTION).toContain("写清背景");
    expect(ASK_BOT_PROMPT_SECTION).toContain("做到什么算完、交回什么");
  });
});

describe("AskBotRuntime", () => {
  it.each([false, true])("contains a failing fallback notice when a reply cannot be delivered (answer: %s)", async (answer) => {
    const { dataDir } = harness();
    const runtime = createAskBotRuntime({
      dataDir,
      listBots: () => [{ id: "alice", name: "Alice" }, { id: "bob", name: "Bob" }],
      deliver: async ({ botId }) => {
        if (botId === "alice") throw new Error("delivery unavailable");
      },
      notice: async () => { throw new Error("notice unavailable"); },
    });
    await runtime.ask("alice", "bob", "问题");
    runtime.observe("bob", userStart("bob", "[来自 Alice 的消息]\n问题"));
    if (answer) runtime.observe("bob", assistantEnd("bob", "答案"));
    runtime.observe("bob", idle("bob"));
    // Vitest also checks that the background error callbacks leave no unhandled rejection.
    await flush();
    expect(runtime.listOpen("alice")).toEqual([]);
  });

  it("routes a question to the target and its reply back to the asker", async () => {
    const { runtime, deliveries, notices } = harness();
    const { target } = await runtime.ask("alice", "Bob", "现在几点了？");
    expect(target.id).toBe("bob");
    const inbound = "[来自 Alice 的消息]\n现在几点了？";
    expect(deliveries[0]).toEqual({ botId: "bob", text: inbound, fromBotId: "alice" });
    expect(deliveries[0]?.reply).toBeUndefined();
    expect(notices[0]).toEqual({ botId: "alice", text: "已发给 Bob，等它回复" });

    runtime.observe("bob", userStart("bob", inbound));
    runtime.observe("bob", assistantEnd("bob", "三点。"));
    runtime.observe("bob", idle("bob"));

    expect(deliveries[1]).toEqual({
      botId: "alice",
      text: "[ASK] Bob 回复了你的问题「现在几点了？」：\n三点。",
      fromBotId: "bob",
      reply: true,
    });
    expect(notices.some((notice) => notice.text.includes("没有回复"))).toBe(false);
  });

  it("sends the answer back to the group the question was asked from", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-asks-"));
    dirs.push(dir);
    const deliveries: Delivery[] = [];
    const roomNotes: Array<{ roomId: string; botId: string; text: string }> = [];
    const runtime = createAskBotRuntime({
      dataDir: dir,
      listBots: () => [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
      ],
      deliver: async (input) => {
        deliveries.push(input);
      },
      deliverToRoom: async (input) => {
        roomNotes.push(input);
      },
      notice: () => undefined,
    });
    const leave = enterRoomTurn("alice", "team");
    await runtime.ask("alice", "Bob", "现在几点了？");
    leave();
    const inbound = "[来自 Alice 的消息]\n现在几点了？";
    expect(deliveries).toEqual([{ botId: "bob", text: inbound, fromBotId: "alice" }]);

    runtime.observe("bob", userStart("bob", inbound));
    runtime.observe("bob", assistantEnd("bob", "三点。"));
    runtime.observe("bob", idle("bob"));

    expect(roomNotes).toEqual([
      { roomId: "team", botId: "alice", text: "[ASK] Bob 回复了你的问题「现在几点了？」：\n三点。" },
    ]);
    expect(deliveries).toHaveLength(1);
  });

  it("correlates answers when several questions wait behind a busy target", async () => {
    const { runtime, deliveries } = harness();
    await runtime.ask("alice", "bob", "第一个问题");
    await runtime.ask("alice", "bob", "第二个问题");
    const first = "[来自 Alice 的消息]\n第一个问题";
    const second = "[来自 Alice 的消息]\n第二个问题";

    runtime.observe("bob", userStart("bob", first));
    runtime.observe("bob", assistantEnd("bob", "答一"));
    // pi drained the next follow-up before settling: the first answer must already be done.
    runtime.observe("bob", userStart("bob", second));
    runtime.observe("bob", assistantEnd("bob", "答二"));
    runtime.observe("bob", idle("bob"));

    const replies = deliveries.filter((delivery) => delivery.botId === "alice").map((delivery) => delivery.text);
    expect(replies).toEqual([
      "[ASK] Bob 回复了你的问题「第一个问题」：\n答一",
      "[ASK] Bob 回复了你的问题「第二个问题」：\n答二",
    ]);
  });

  it("stops a chain after the hop limit", async () => {
    const { runtime, deliveries } = harness();
    await runtime.ask("alice", "bob", "一");
    const toBob = deliveries[0]?.text ?? "";
    runtime.observe("bob", userStart("bob", toBob));
    await runtime.ask("bob", "carol", "二");
    const toCarol = deliveries[1]?.text ?? "";
    runtime.observe("carol", userStart("carol", toCarol));
    await runtime.ask("carol", "dave", "三");
    const toDave = deliveries[2]?.text ?? "";
    runtime.observe("dave", userStart("dave", toDave));

    expect(ASK_BOT_MAX_HOPS).toBe(3);
    await expect(runtime.ask("dave", "alice", "四")).rejects.toThrow("转问链已经太长了");
  });

  it("caps pending questions per asker", async () => {
    const { runtime } = harness();
    for (let index = 0; index < ASK_BOT_MAX_PENDING; index += 1) {
      await runtime.ask("alice", "bob", `问题 ${String(index)}`);
    }
    await expect(runtime.ask("alice", "bob", "再来一个")).rejects.toThrow("在等回复");
  });

  it("closes the question with a follow-up when the target cannot take it", async () => {
    const { runtime, deliveries, notices, failTargets } = harness();
    failTargets.add("bob");
    await runtime.ask("alice", "bob", "在吗");
    await flush();
    expect(deliveries.some((row) => row.botId === "alice" && row.text.includes("没能收到"))).toBe(true);
    expect(notices.some((notice) => notice.text.includes("没能收到"))).toBe(false);
  });

  it("closes the question with a follow-up when the target never answers", async () => {
    const { runtime, notices, deliveries } = harness();
    await runtime.ask("alice", "bob", "在吗");
    const inbound = deliveries[0]?.text ?? "";
    runtime.observe("bob", userStart("bob", inbound));
    runtime.observe("bob", idle("bob"));
    expect(deliveries.some((row) => row.botId === "alice" && row.text.includes("没有回复你的问题「在吗」"))).toBe(true);
    expect(notices.some((notice) => notice.text.includes("没有回复"))).toBe(false);
  });

  it("reminds the asker once when the answer is slow, and not after it arrived", async () => {
    vi.useFakeTimers();
    try {
      const { runtime, deliveries } = harness();
      await runtime.ask("alice", "Bob", "部署好了吗");
      vi.advanceTimersByTime(ASK_BOT_REMIND_MS);
      await Promise.resolve();
      const reminders = (): string[] => deliveries.filter((row) => row.text.includes("分钟没回复")).map((row) => `${row.botId}:${row.text}`);
      expect(reminders()).toEqual(["alice:[ASK] Bob 已经 10 分钟没回复你的问题「部署好了吗」"]);
      vi.advanceTimersByTime(ASK_BOT_REMIND_MS);
      expect(reminders()).toHaveLength(1);

      await runtime.ask("alice", "Bob", "另一个问题");
      runtime.observe("bob", userStart("bob", "[来自 Alice 的消息]\n另一个问题"));
      runtime.observe("bob", assistantEnd("bob", "好了"));
      runtime.observe("bob", idle("bob"));
      vi.advanceTimersByTime(ASK_BOT_REMIND_MS);
      expect(reminders()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to ask itself", async () => {
    const { runtime } = harness();
    await expect(runtime.ask("alice", "alice", "自问")).rejects.toThrow("不能问自己");
  });

  it("closes orphaned questions after a restart", async () => {
    const first = harness();
    await first.runtime.ask("alice", "bob", "重启前的问题");
    const { runtime, deliveries } = harness(first.dataDir);
    await runtime.recoverAfterRestart();
    await Promise.resolve();
    expect(deliveries.some((row) => row.botId === "alice" && row.text.includes("服务重启"))).toBe(true);
    // The recovered row is gone, so the asker can start asking again.
    await runtime.ask("alice", "bob", "重启后的问题");
  });

  it("refers to the prompt roster without duplicating teammates in the tool description", () => {
    const { runtime } = harness();
    const description = runtime.createTool("alice").description ?? "";
    expect(description).toContain("队友名单见提示词");
    for (const value of ["alice", "Alice", "bob", "Bob", "Carol", "Dave", "工程助手", "设计助手", "可发给："]) {
      expect(description).not.toContain(value);
    }
    expect(description).not.toContain("第二行");
    expect(runtime.createTool("bob").description).toBe(description);
    expect(description).toContain("priority");
    expect(description).toContain("不要群发");
  });

  it("shows a live wait line on the asker until the reply lands", async () => {
    const { runtime, statuses, deliveries, busy } = harness();
    await runtime.ask("alice", "Bob", "现在几点了？");
    expect(statuses.at(-1)).toEqual({
      botId: "alice",
      activity: { kind: "waiting_bot", label: "正在等 Bob 回复", since: 1000 },
    });

    busy.add("alice");
    runtime.observe("bob", {
      type: "bot.activity",
      botId: "bob",
      activity: { kind: "tool", label: "正在运行 bash: date", since: 2000 },
    });
    expect(statuses.filter((row) => row.botId === "alice")).toHaveLength(1);

    busy.delete("alice");
    runtime.observe("alice", idle("alice"));
    expect(statuses.at(-1)?.activity?.label).toBe("等 Bob：正在运行 bash: date");

    const inbound = deliveries[0]?.text ?? "";
    runtime.observe("bob", userStart("bob", inbound));
    runtime.observe("bob", assistantEnd("bob", "三点。"));
    runtime.observe("bob", idle("bob"));
    expect(statuses.filter((row) => row.botId === "alice").at(-1)).toEqual({
      botId: "alice",
      activity: null,
    });
  });

  it("leaves a note without waking the target or occupying a pending slot", async () => {
    const { runtime, deliveries, notices, notes } = harness();
    const { ask } = await runtime.ask("alice", "Bob", "谢谢你刚才的帮助", false);
    expect(ask).toBeUndefined();
    expect(notes).toEqual([{ botId: "bob", text: "[来自 Alice 的消息]\n谢谢你刚才的帮助" }]);
    expect(deliveries).toEqual([]);
    expect(notices[0]).toEqual({ botId: "alice", text: "已留给 Bob" });
    expect(runtime.listOpen("alice")).toEqual([]);
  });

  it("sends a workspace image to the target with its alt text", async () => {
    const { runtime, deliveries, mediaDir, workspaceDir } = harness();
    writeFileSync(join(workspaceDir, "cat.png"), Buffer.from("png-bytes"));
    await runtime.ask("alice", "Bob", "看看这张图", true, [{ path: "cat.png", alt: "猫图" }]);
    expect(deliveries[0]?.attachments).toEqual([
      {
        kind: "image",
        url: "/api/v1/media/copy-1.png",
        name: "猫图",
        mimeType: "image/png",
        size: 9,
      },
    ]);
    expect(readFileSync(join(mediaDir, "copy-1.png"), "utf8")).toBe("png-bytes");
  });

  it("reuses an existing chat media image instead of copying it again", async () => {
    const { runtime, deliveries, mediaDir } = harness();
    mkdirSync(mediaDir, { recursive: true });
    writeFileSync(join(mediaDir, "hosted.png"), Buffer.from("hosted"));
    await runtime.ask("alice", "Bob", "还是这张", true, [
      { path: "http://pibot.test/api/v1/media/hosted.png", alt: "旧图" },
    ]);
    expect(readdirSync(mediaDir)).toEqual(["hosted.png"]);
    expect(deliveries[0]?.attachments?.[0]).toMatchObject({
      kind: "image",
      url: "/api/v1/media/hosted.png",
      name: "旧图",
    });
  });

  it("leaves an image note for the target's next wake", async () => {
    const { runtime, notes, workspaceDir } = harness();
    writeFileSync(join(workspaceDir, "cat.png"), Buffer.from("png-bytes"));
    await runtime.ask("alice", "bob", "给你看张图", false, [{ path: "cat.png" }]);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.attachments?.[0]).toMatchObject({ kind: "image", mimeType: "image/png" });
  });

  it("rejects too many images and non-image files in Chinese", async () => {
    const { runtime, deliveries, workspaceDir } = harness();
    const tooMany = Array.from({ length: 5 }, () => ({ path: "cat.png" }));
    await expect(runtime.ask("alice", "bob", "太多", true, tooMany)).rejects.toThrow(
      "一次最多发 4 张图片",
    );
    writeFileSync(join(workspaceDir, "notes.txt"), "hi");
    await expect(
      runtime.ask("alice", "bob", "文本", true, [{ path: "notes.txt" }]),
    ).rejects.toThrow("不是图片");
    await expect(
      runtime.ask("alice", "bob", "没有", true, [{ path: "missing.png" }]),
    ).rejects.toThrow("找不到文件");
    expect(deliveries).toEqual([]);
  });

  it("does not count notes toward the pending cap", async () => {
    const { runtime, notes } = harness();
    for (let index = 0; index < ASK_BOT_MAX_PENDING; index += 1) {
      await runtime.ask("alice", "bob", `问题 ${String(index)}`);
    }
    await runtime.ask("alice", "carol", "回头看一眼", false);
    expect(notes).toHaveLength(1);
    await expect(runtime.ask("alice", "bob", "再来一个")).rejects.toThrow("在等回复");
  });

  it("lets a hop-capped bot still leave a note", async () => {
    const { runtime, deliveries, notes } = harness();
    await runtime.ask("alice", "bob", "一");
    runtime.observe("bob", userStart("bob", deliveries[0]?.text ?? ""));
    await runtime.ask("bob", "carol", "二");
    runtime.observe("carol", userStart("carol", deliveries[1]?.text ?? ""));
    await runtime.ask("carol", "dave", "三");
    runtime.observe("dave", userStart("dave", deliveries[2]?.text ?? ""));
    await expect(runtime.ask("dave", "alice", "四")).rejects.toThrow("转问链已经太长了");
    await runtime.ask("dave", "alice", "先记一下", false);
    expect(notes).toEqual([{ botId: "alice", text: "[来自 Dave 的消息]\n先记一下" }]);
  });

  it("throws when leaveNote is not wired", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-asks-"));
    dirs.push(dir);
    const runtime = createAskBotRuntime({
      dataDir: dir,
      listBots: () => [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
      ],
      deliver: async () => undefined,
      notice: () => undefined,
    });
    await expect(runtime.ask("alice", "bob", "谢谢", false)).rejects.toThrow("还不支持留言");
  });

  it("refuses a note to itself and surfaces a leaveNote failure", async () => {
    const { runtime, failNotes } = harness();
    await expect(runtime.ask("alice", "alice", "自问", false)).rejects.toThrow("不能问自己");
    failNotes.add("bob");
    await expect(runtime.ask("alice", "bob", "谢谢", false)).rejects.toThrow("没能收到你的留言");
  });

  it("returns the leftover text from the tool for a note", async () => {
    const { runtime } = harness();
    const tool = runtime.createTool("alice");
    const noted = await tool.execute(
      "c1",
      { bot: "bob", message: "谢谢", priority: false },
      undefined,
      undefined,
      {} as never,
    );
    const noteText = noted.content[0]?.type === "text" ? noted.content[0].text : "";
    expect(noteText).toContain("已留给 Bob");
    const asked = await tool.execute(
      "c2",
      { bot: "bob", message: "现在几点了？", priority: true },
      undefined,
      undefined,
      {} as never,
    );
    const askText = asked.content[0]?.type === "text" ? asked.content[0].text : "";
    expect(askText).toContain("已发给 Bob");
  });

  it("cancels the asker's pending questions without restarting it", async () => {
    const { runtime, deliveries, notices } = harness();
    await runtime.ask("alice", "bob", "在吗");
    expect(runtime.abortFor("alice")).toEqual(["bob"]);
    expect(runtime.listOpen("alice")).toEqual([]);
    expect(notices.some((row) => row.text === "发给 Bob 的提问已取消")).toBe(true);
    expect(deliveries.filter((row) => row.botId === "alice")).toEqual([]);
  });

  it("keeps the answer visible when the question was withdrawn while the target was answering", async () => {
    const { runtime, deliveries, notices } = harness();
    await runtime.ask("alice", "bob", "在吗");
    const inbound = deliveries[0]?.text ?? "";
    runtime.observe("bob", userStart("bob", inbound));
    expect(runtime.abortFor("alice")).toEqual(["bob"]);

    runtime.observe("bob", assistantEnd("bob", "在的。"));
    runtime.observe("bob", idle("bob"));

    expect(notices.some((row) => row.text === "Bob 已经回复（提问已取消）：\n在的。")).toBe(true);
    expect(deliveries.filter((row) => row.botId === "alice")).toEqual([]);
  });

  it("drops a withdrawn answer slot once another turn takes the target", async () => {
    const { runtime, deliveries, notices } = harness();
    await runtime.ask("alice", "bob", "在吗");
    const inbound = deliveries[0]?.text ?? "";
    runtime.observe("bob", userStart("bob", inbound));
    runtime.abortFor("alice");

    runtime.observe("bob", userStart("bob", "用户自己的事"));
    runtime.observe("bob", assistantEnd("bob", "好的，处理用户的事。"));
    runtime.observe("bob", idle("bob"));

    expect(notices.filter((row) => row.text.includes("已经回复"))).toEqual([]);
  });

  it("does not repeat the answer of a target the stop already reported", async () => {
    const { runtime, deliveries, notices } = harness();
    await runtime.ask("alice", "bob", "在吗");
    const inbound = deliveries[0]?.text ?? "";
    runtime.observe("bob", userStart("bob", inbound));
    expect(runtime.abortFor("bob")).toEqual([]);
    await flush();

    runtime.observe("bob", assistantEnd("bob", "在的。"));
    runtime.observe("bob", idle("bob"));

    expect(notices.filter((row) => row.text.includes("已经回复"))).toEqual([]);
    expect(deliveries.filter((row) => row.botId === "alice")).toHaveLength(1);
  });

  it("tells the asker when the target is aborted", async () => {
    const { runtime, deliveries } = harness();
    await runtime.ask("alice", "bob", "在吗");
    expect(runtime.abortFor("bob")).toEqual([]);
    await flush();
    expect(
      deliveries.some(
        (row) => row.botId === "alice" && row.text.includes("运行被中止") && row.text.includes("在吗"),
      ),
    ).toBe(true);
    expect(runtime.listOpen("alice")).toEqual([]);
  });

  it("withdraws only the questions a bot sent, not the one it is answering", async () => {
    const { runtime, deliveries, notices } = harness();
    await runtime.ask("alice", "bob", "帮我查一下");
    await runtime.ask("bob", "carol", "数据在哪");
    expect(runtime.cancelSent("bob")).toEqual(["carol"]);
    await flush();
    expect(runtime.listOpen("bob")).toEqual([]);
    expect(runtime.listOpen("alice").map((row) => row.targetBotId)).toEqual(["bob"]);
    expect(notices.some((row) => row.botId === "bob" && row.text === "发给 Carol 的提问已取消")).toBe(true);
    expect(deliveries.some((row) => row.botId === "alice" && row.text.includes("运行被中止"))).toBe(false);
  });

  it("does not abort notes", async () => {
    const { runtime, notes } = harness();
    await runtime.ask("alice", "bob", "谢谢", false);
    expect(runtime.abortFor("alice")).toEqual([]);
    expect(notes).toHaveLength(1);
  });

  it("annotates an approval reason with the asking bot once the turn has started", async () => {
    const { runtime, deliveries } = harness();
    await runtime.ask("alice", "bob", "现在几点了？");
    expect(runtime.annotateReason("bob", "危险命令需要确认")).toBe("危险命令需要确认");
    runtime.observe("bob", userStart("bob", deliveries[0]?.text ?? ""));
    expect(runtime.currentAsker("bob")).toBe("alice");
    expect(runtime.annotateReason("bob", "危险命令需要确认")).toBe("危险命令需要确认（由 Alice 请求）");
  });
});
