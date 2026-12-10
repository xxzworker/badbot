import type { TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { fakeReply } from "./fake-script.js";
import { classifyReply } from "./policy/silence.js";
import { buildMemberPrompt, roomSystemSection } from "./rooms/prompt.js";
import { composeRoutineUserPrompt } from "./routine.js";
import { MAX_STEPS_PER_RUN, STEP_LIMIT_NOTE } from "./session-runtime.js";
import { memoryToolsFor } from "./memory/tool-sets.js";
import { openDb } from "./store/db.js";
import { migrate } from "./store/migrations.js";
import { closeQuietly } from "./store/test-helpers.js";
import { createMessageRoomTool, MESSAGE_ROOM_MAX_CHARS } from "./tools/message-room.js";
import { createMessageUserTool, MESSAGE_USER_MAX_CHARS } from "./tools/message-user.js";
import { isInQuietHours } from "./quiet-hours.js";
import { fallbackReply, followUpOrigin, jobEndLines } from "./follow-up.js";
import { commandNeedsApproval } from "./exec/gate.js";
import { applyTimeStamp } from "./steer.js";

/** No note bodies on disk: reading a missing folder finds none. */
const NO_BODIES = "/nonexistent/pibot-data";

type Message = TranscriptContext["messages"][number];

const databases: ReturnType<typeof openDb>[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) closeQuietly(database);
});

function user(text: string): Message {
  return { role: "user", content: text, timestamp: 1 } as Message;
}

function textOf(reply: ReturnType<typeof fakeReply>): string {
  return reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function toolNames(reply: ReturnType<typeof fakeReply>): string[] {
  return reply.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : []));
}

describe("behaviour checklist: offline wiring", () => {
  it("GRP-01/GRP-02/GRP-05/GRP-06/GRP-07/GRP-08 carries the room rules in the header", () => {
    const header = roomSystemSection({
      roomName: "研究室",
      roomId: "room-1",
      topic: "比较行为",
      members: [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob", persona: "负责验证" },
      ],
      selfId: "alice",
      selfName: "Alice",
      adminId: "alice",
    });
    expect(header).toContain("[群聊设定]");
    expect(header).toContain("房间：研究室（id: room-1）");
    expect(header).toContain("所有成员都会被叫醒");
    expect(header).toContain("被 @ 到的人必须回");
    expect(header).toContain("没被 @ 到、也没有新东西可补，就只回复 NO_REPLY");
    expect(header).toContain("本轮最多三条");
    expect(header).toContain("工具和未定稿都是草稿");
    expect(header).toContain("用 message_user");
  });

  it("GRP-01 fences unseen messages with speaker labels", () => {
    const prompt = buildMemberPrompt({
      header: "[群聊设定]",
      members: [{ id: "bob", name: "Bob" }],
      unseen: [
        { id: "m1", botId: "", role: "user", text: "你好", createdAt: 1 },
        { id: "m2", botId: "bob", role: "assistant", text: "收到", createdAt: 2 },
      ],
    });
    expect(prompt).toContain("[群聊消息 · 用户]\n你好");
    expect(prompt).toContain("[群聊消息 · Bob]\n收到");
  });

  it("GRP-05/PRO-03 treats NO_REPLY and silent markers as silence", () => {
    expect(classifyReply("NO_REPLY", "interactive")).toBe("silent");
    expect(classifyReply("[silent]", "autonomous")).toBe("silent");
    expect(classifyReply("结论\nNO_REPLY", "autonomous")).toBe("silent");
    expect(classifyReply("结论\nNO_REPLY", "interactive")).toBe("deliver");
  });

  it("PRI-01/PRI-05/TLS-01 exercises the offline tool script", () => {
    const reply = fakeReply({ messages: [user("汇报一下，搜索天气并记住我喜欢简短回答")] } as TranscriptContext);
    expect(toolNames(reply)).toEqual(["message_user", "memory", "web_search"]);
    expect(textOf(reply)).toContain("收到");
  });

  it("RTN-01/RTN-02/RTN-03/RTN-05 preserves routine instructions and silence rule", () => {
    const prompt = composeRoutineUserPrompt(
      { id: "routine-1", name: "巡检", note: "检查部署", dueAt: 10 },
      { test: true },
    );
    expect(prompt).toContain("保存的提示词");
    expect(prompt).toContain("没有新情况就只写 NO_REPLY");
    expect(prompt).toContain("不要给用户发消息");
    expect(prompt).toContain("这是用户点的试跑");
    const routineReply = fakeReply({ messages: [user("[JOB:routine] 定时任务「巡检」结束（完成）")] } as TranscriptContext);
    expect(textOf(routineReply)).toBe("NO_REPLY");
  });

  it("MEM-01/MEM-02/MEM-03 registers parent, child, or no memory tools", () => {
    const database = openDb(":memory:");
    databases.push(database);
    migrate(database);
    const deps = { store: database, botId: "main", dataDir: NO_BODIES };
    expect(memoryToolsFor({ memory: true }, deps, "parent").map((tool) => tool.name)).toEqual([
      "memory",
      "recall_memory",
      "read_note",
    ]);
    expect(memoryToolsFor({ memory: true }, deps, "child").map((tool) => tool.name)).toEqual(["recall_memory", "read_note"]);
    expect(memoryToolsFor({ memory: false }, deps, "parent")).toEqual([]);
  });

  it("TLS-04/TLS-05 rejects empty and over-limit outbound messages", async () => {
    const roomPosts: Array<{ roomId: string; text: string }> = [];
    const roomTool = createMessageRoomTool({
      listRooms: () => [{ id: "room-1", name: "研究室" }],
      post: (roomId, text) => roomPosts.push({ roomId, text }),
    });
    const toolContext = {} as never;
    await expect(roomTool.execute("r1", { room: "room-1", text: "x".repeat(MESSAGE_ROOM_MAX_CHARS + 1) }, undefined, undefined, toolContext)).rejects.toThrow(
      "太长了",
    );
    await expect(roomTool.execute("r2", { room: "room-1", text: "" }, undefined, undefined, toolContext)).rejects.toThrow(
      "内容不能为空",
    );
    const userTool = createMessageUserTool();
    await expect(userTool.execute("u1", { text: "x".repeat(MESSAGE_USER_MAX_CHARS + 1) }, undefined, undefined, toolContext)).rejects.toThrow(
      "太长了",
    );
    expect(roomPosts).toEqual([]);
  });

  it("PRO-01/PRO-02/PRO-04 stamps proactive origins and has a job fallback", () => {
    expect(followUpOrigin("wakeup")).toBe("wakeup");
    expect(followUpOrigin("job-finish")).toBe("job");
    expect(jobEndLines("[JOB:done] 编码任务 结束（成功，用时 3 分钟）\n完成")[0]).toContain("后台任务「编码任务」已完成");
    expect(fallbackReply("[JOB:routine] 定时任务结束（完成）")).toBeUndefined();
  });

  it("PRO-05 defers wakeups inside quiet hours", () => {
    // Quiet hours are applied through the scheduler's canFire (routines.ts): a due
    // timer inside the window stays pending instead of being pushed to the end.
    const due = new Date(2026, 10, 7, 23, 0);
    expect(isInQuietHours({ start: "22:00", end: "07:00" }, due)).toBe(true);
    expect(isInQuietHours({ start: "22:00", end: "07:00" }, new Date(2026, 10, 8, 7, 0))).toBe(false);
  });

  it("PRO-05 follows the process timezone for quiet hours and timestamps", () => {
    const previousTimezone = process.env.TZ;
    const quietHours = { start: "22:00", end: "07:00" };
    const instant = Date.UTC(2026, 10, 8, 7, 30);
    try {
      process.env.TZ = "Asia/Shanghai";
      expect(isInQuietHours(quietHours, new Date(instant))).toBe(false);
      expect(applyTimeStamp("消息", instant)).toContain("2026-11-08 周日 15:30");

      process.env.TZ = "America/Los_Angeles";
      expect(isInQuietHours(quietHours, new Date(instant))).toBe(true);
      expect(applyTimeStamp("消息", instant)).toContain("2026-11-07 周六 23:30");
    } finally {
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
    }
  });

  it("TLS-08 exposes a finite step limit and user-facing continuation note", () => {
    expect(MAX_STEPS_PER_RUN).toBe(100);
    expect(STEP_LIMIT_NOTE).toContain("继续");
  });

  it("SAF-01/SAF-03 detects dangerous commands while leaving safe commands alone", () => {
    expect(commandNeedsApproval("rm -rf ./tmp", ["rm -rf"])).toBe(true);
    expect(commandNeedsApproval("echo safe", ["rm -rf"])).toBe(false);
    expect(commandNeedsApproval("sudo reboot", ["/\\bsudo\\b/"])).toBe(true);
  });

  it.todo("SKL-01/SKL-06 verifies a real model reads a matching skill before acting");
  it.todo("PRI-08 verifies a real model preserves an inserted steer while busy");
  // PRI-02/PRI-03/PRI-04/PRI-06/PRI-07 are delivery rules in DEFAULT_SYSTEM_PROMPT and
  // RTN-09/PRO-07 are prompt-section rules; another task in this round rewrites that copy, so
  // asserting its wording here would only break that branch.
  it.todo("PRI-02/PRI-03/PRI-04/PRI-06/PRI-07/RTN-09/PRO-07 asserts the delivery and cadence rules stay in the composed prompt");
  it.todo("ERR-01 verifies a real model repairs a failed tool step once before reporting the gap");
});
