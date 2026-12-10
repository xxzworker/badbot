import { describe, expect, it } from "vitest";
import {
  buildMemberPrompt,
  fenceRoomMessage,
  isRoomPromptText,
  roomPromptAttachments,
  roomSystemSection,
  speakerLabel,
} from "./prompt.js";

const members = [
  { id: "alice", name: "Alice" },
  { id: "bob", name: "Bob" },
];

describe("room prompts", () => {
  it("fences a speaker line", () => {
    expect(fenceRoomMessage("Alice", "你好")).toBe("[群聊消息 · Alice]\n你好");
  });

  it("labels human, system and member messages", () => {
    expect(speakerLabel({ role: "user", botId: "" }, members)).toBe("用户");
    expect(speakerLabel({ role: "system", botId: "" }, members)).toBe("系统");
    expect(speakerLabel({ role: "assistant", botId: "bob" }, members)).toBe("Bob");
  });

  it("builds a system section and unseen fences", () => {
    const header = roomSystemSection({
      roomName: "协作",
      roomId: "team",
      topic: "修 bug",
      members,
      selfId: "alice",
      selfName: "Alice",
      adminId: "alice",
    });
    expect(header).toContain("房间：协作（id: team）");
    expect(header).toContain("你是管理员");
    expect(header).toContain("你是 Alice（id: alice）");
    expect(header).toContain("NO_REPLY");
    expect(header).toContain("所有成员都会被叫醒");
    expect(roomSystemSection({ roomName: "协作", roomId: "team", topic: "", members, selfId: "bob", selfName: "Bob", adminId: "alice" })).not.toContain("你是管理员");
    expect(header).toContain("message_user");
    expect(header).toContain("只发到私聊，群里看不到");
    // The DM-only rule must not contradict "if you are @-mentioned you must answer".
    expect(header).toContain("没被 @ 到、只想私下说，就回 NO_REPLY");
    expect(header).toContain("被 @ 到的人必须回");
    expect(header).toContain("工具和未定稿都是草稿");
    expect(header).toContain("本轮最多三条");
    expect(header).toContain("不要总结整段对话");
    expect(header).toContain("不要发“收到”“待命”“我在等”");
    // Speaking mid-turn goes through message_room, to this very room, and still ends in one answer.
    expect(header).toContain("message_room");
    expect(header).toContain("room 填 team");
    // Group-chat rule: reply-first does not apply in a room turn — do the work first,
    // then deliver the result once.
    expect(header).toContain("不用先回一句再动手，做完一次说结果");
    // A room turn runs on the bot's pooled private session, so every tool is registered: only
    // asking the owner and secrets need a private turn.
    expect(header).toContain("工具和私聊基本一样都能用");
    expect(header).toContain("只有问用户、要密钥只能私聊");
    expect(header).toContain("用 run_subagent 设 background 放后台");
    // Members take their work away and report back, instead of narrating progress in the room.
    expect(header).toContain("接下活就各自去干");
    expect(header).toContain("对用户用 message_user，对别的助手用 ask_bot");
    expect(header).toContain("这轮只说一句接了什么就结束；");
    expect(header).toContain("别因此说自己缺工具");
    expect(header).toContain("也别请群里的人登录或填密钥");

    const prompt = buildMemberPrompt({
      header,
      members,
      unseen: [
        { id: "m1", botId: "", role: "user", text: "hello @alice", createdAt: 1 },
        { id: "m2", botId: "bob", role: "assistant", text: "pong", createdAt: 2 },
      ],
    });
    expect(prompt).toContain("[群聊消息 · 用户]\nhello @alice");
    expect(prompt).toContain("[群聊消息 · Bob]\npong");
    expect(prompt.startsWith(header)).toBe(true);
  });

  it("tells members who does what from each persona's first line", () => {
    const header = roomSystemSection({
      roomName: "协作",
      roomId: "team",
      topic: "",
      members: [
        { id: "alice", name: "Alice", persona: "负责写代码，能用 shell。\n更多细节" },
        { id: "bob", name: "Bob" },
      ],
      selfId: "alice",
      selfName: "Alice",
      adminId: "alice",
    });
    expect(header).toContain("- Alice（id: alice）：负责写代码，能用 shell。\n- Bob（id: bob）\n");
    expect(header).not.toContain("更多细节");
  });

  it("omits the header when the member already has it", () => {
    const prompt = buildMemberPrompt({
      members,
      unseen: [{ id: "m1", botId: "", role: "user", text: "再来", createdAt: 1 }],
    });
    expect(prompt).toBe("[群聊消息 · 用户]\n再来");
  });

  it("recognizes a group prompt so private history can hide it", () => {
    expect(isRoomPromptText("[群聊设定]\n房间：协作")).toBe(true);
    expect(isRoomPromptText("[群聊消息 · 用户]\n大家好")).toBe(true);
    expect(isRoomPromptText("大家好")).toBe(false);
    expect(isRoomPromptText("（你这轮还没在群里说话：把结果用一两句话写进回复。确实不用说，就只回复 NO_REPLY。）")).toBe(true);
    expect(
      isRoomPromptText(
        "[2026-11-09 周日 21:05 · 群聊]\n（你这轮还没在群里说话：把结果用一两句话写进回复。确实不用说，就只回复 NO_REPLY。）",
      ),
    ).toBe(true);
  });

  it("lists attachments in the fence, so an attachment-only row is not empty", () => {
    const prompt = buildMemberPrompt({
      members,
      unseen: [
        {
          id: "m1",
          botId: "",
          role: "user",
          text: "",
          createdAt: 1,
          attachments: [{ kind: "image", url: "/api/v1/media/a.png" }],
        },
        {
          id: "m2",
          botId: "bob",
          role: "assistant",
          text: "报告在这",
          createdAt: 2,
          attachments: [
            { kind: "file", url: "/api/v1/media/x.pdf", name: "report.pdf" },
            { kind: "video", url: "/api/v1/media/v.mp4" },
          ],
        },
      ],
    });
    expect(prompt).toBe(
      "[群聊消息 · 用户]\n[图片：/api/v1/media/a.png]\n\n[群聊消息 · Bob]\n报告在这\n[发送了文件：report.pdf]\n[视频：/api/v1/media/v.mp4]",
    );
  });

  it("skips a row that carries only steps, so peers do not read an empty message", () => {
    const prompt = buildMemberPrompt({
      members,
      unseen: [
        { id: "m-ask", botId: "", role: "user", text: "查一下", createdAt: 1 },
        { id: "m-steps", botId: "alice", role: "assistant", text: "", createdAt: 2 },
        { id: "m-answer", botId: "alice", role: "assistant", text: "查完了", createdAt: 3 },
      ],
    });
    expect(prompt).toBe("[群聊消息 · 用户]\n查一下\n\n[群聊消息 · Alice]\n查完了");
  });

  it("keeps the newest images, capped", () => {
    const image = (n: number) => ({ kind: "image" as const, url: `/m/${String(n)}.png` });
    const rows = [{ attachments: [image(1), image(2), image(3)] }, {}, { attachments: [image(4), image(5)] }];
    expect(roomPromptAttachments(rows).map((item) => item.url)).toEqual(["/m/2.png", "/m/3.png", "/m/4.png", "/m/5.png"]);
  });
});
