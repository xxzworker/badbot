import type { TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { fakeReply } from "./fake-script.js";
import { applySteerPrefix } from "./steer.js";

type Message = TranscriptContext["messages"][number];

function context(messages: Message[]): TranscriptContext {
  return { messages } as TranscriptContext;
}

function user(text: string): Message {
  return { role: "user", content: text, timestamp: 1 } as Message;
}

function toolNames(reply: ReturnType<typeof fakeReply>): string[] {
  return reply.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : []));
}

function textOf(reply: ReturnType<typeof fakeReply>): string {
  return reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

describe("offline demo model script", () => {
  it("echoes ordinary messages", () => {
    const reply = fakeReply(context([user("你好")]));
    expect(textOf(reply)).toBe("（离线演示）你说：你好");
    expect(toolNames(reply)).toEqual([]);
  });

  it("calls pibot tools for 计划 / 记住 / 提醒", () => {
    const reply = fakeReply(context([user("帮我列个计划，记住我叫老陈，明早提醒我看邮件")]));
    expect(reply.stopReason).toBe("toolUse");
    expect(toolNames(reply)).toEqual(["update_plan", "memory", "update_routine"]);
    const memory = reply.content.find((block) => block.type === "toolCall" && block.name === "memory");
    expect(memory?.type === "toolCall" && memory.arguments).toMatchObject({ action: "add", scope: "user" });
  });

  it("calls web_search and generate_image for 搜索 / 画", () => {
    const reply = fakeReply(context([user("搜索今日头条，再画一只猫")]));
    expect(toolNames(reply)).toEqual(["web_search", "generate_image"]);
    const search = reply.content.find((block) => block.type === "toolCall" && block.name === "web_search");
    const image = reply.content.find((block) => block.type === "toolCall" && block.name === "generate_image");
    expect(search?.type === "toolCall" && search.arguments).toMatchObject({ query: "今日头条" });
    expect(image?.type === "toolCall" && image.arguments).toMatchObject({ prompt: "一只猫" });
  });

  it("asks the owner to choose when the 选一个 keyword appears", () => {
    const reply = fakeReply(context([user("选一个方案")]));
    expect(toolNames(reply)).toEqual(["ask_user"]);
    const ask = reply.content.find((block) => block.type === "toolCall" && block.name === "ask_user");
    expect(ask?.type === "toolCall" && ask.arguments).toMatchObject({
      question: expect.any(String),
      options: ["方案一", "方案二", "方案三"],
    });
  });

  it("writes demo/note.md for 发文件, then attaches it once the write is done", () => {
    const first = fakeReply(context([user("请发文件")]));
    expect(toolNames(first)).toEqual(["write"]);
    const write = first.content.find((block) => block.type === "toolCall" && block.name === "write");
    expect(write?.type === "toolCall" && write.arguments).toMatchObject({ path: "demo/note.md" });
    const wrote = { role: "toolResult", toolCallId: "w", toolName: "write", content: [], isError: false, timestamp: 2 } as unknown as Message;
    const second = fakeReply(context([user("请发文件"), first as Message, wrote]));
    expect(toolNames(second)).toEqual(["attach_file"]);
    const attached = { role: "toolResult", toolCallId: "a", toolName: "attach_file", content: [], isError: false, timestamp: 3 } as unknown as Message;
    const closing = fakeReply(context([user("请发文件"), first as Message, wrote, second as Message, attached]));
    expect(toolNames(closing)).toEqual([]);
    expect(textOf(closing)).toContain("文件已经附上");
  });

  it("asks a named bot for 问<bot名>：<问题> at the start only", () => {
    const reply = fakeReply(context([user("问Bob：构建好了吗")]));
    expect(toolNames(reply)).toEqual(["ask_bot"]);
    const ask = reply.content.find((block) => block.type === "toolCall" && block.name === "ask_bot");
    expect(ask?.type === "toolCall" && ask.arguments).toMatchObject({ bot: "Bob", message: "构建好了吗", priority: true });
    expect(toolNames(fakeReply(context([user("有个问题：@main @helper 开始")])))).toEqual([]);
  });

  it("mentions the handoff member in a group turn", () => {
    const reply = fakeReply(context([user("[群聊设定]\n成员：Bob\n交给 @Bob 继续")]));
    expect(toolNames(reply)).toEqual([]);
    expect(textOf(reply)).toContain("@Bob");
  });

  it("echoes the human row instead of the room rules", () => {
    const reply = fakeReply(
      context([
        user(
          "[群聊设定]\n成员：Bob\n群里每条消息你都看得到：轮到你时会带上全部新消息。\n\n[群聊消息 · 用户]\n你好",
        ),
      ]),
    );
    expect(textOf(reply)).toBe("（离线演示）你说：你好");
  });

  it("stays silent in a group when the owner @-s someone else, as the room rules ask", () => {
    const header = "[群聊设定]\n成员：\n- 甲（id: a）\n- 乙（id: b）\n你是 乙（id: b）。";
    const reply = (line: string) => textOf(fakeReply(context([user(`${header}\n\n[群聊消息 · 用户]\n${line}`)])));
    expect(reply("@甲 只回答这一条")).toBe("NO_REPLY");
    expect(reply("@乙 你来")).toBe("（离线演示）你说：@乙 你来");
    expect(reply("@b 你来")).toBe("（离线演示）你说：@b 你来");
    expect(reply("@所有人 都说说")).toBe("（离线演示）你说：@所有人 都说说");
    expect(reply("大家好")).toBe("（离线演示）你说：大家好");
  });

  it("answers another member's post only when it @-s this member", () => {
    const turn = (post: string) =>
      textOf(
        fakeReply(
          context([
            user("[群聊设定]\n你是 乙（id: b）。\n\n[群聊消息 · 用户]\n@甲 开始"),
            { role: "assistant", content: [{ type: "text", text: "NO_REPLY" }], timestamp: 2 } as Message,
            user(`[群聊消息 · 甲]\n${post}`),
          ]),
        ),
      );
    expect(turn("我先说两句")).toBe("NO_REPLY");
    expect(turn("@乙 你接着做")).not.toBe("NO_REPLY");
    expect(turn("交给 @乙 继续")).toContain("@乙");
  });

  it("answers a room note that carries no owner line or member post", () => {
    const reply = fakeReply(context([user("[群聊设定]\n你是 乙（id: b）。\n\n[WAKEUP] 看一下进度")]));
    expect(textOf(reply)).not.toBe("NO_REPLY");
  });

  it("reports first, then calls the usual keyword tools", () => {
    const reply = fakeReply(context([user("汇报一下，运行测试")]));
    expect(toolNames(reply)).toEqual(["message_user", "bash"]);
    expect(textOf(reply)).toContain("收到");
  });

  it("closes a tool turn after the tool results", () => {
    const first = fakeReply(context([user("记住我喜欢简短回答")]));
    const toolResult = { role: "toolResult", toolCallId: "t", toolName: "memory", content: [], isError: false, timestamp: 2 } as unknown as Message;
    const closing = fakeReply(context([user("记住我喜欢简短回答"), first as Message, toolResult]));
    expect(toolNames(closing)).toEqual([]);
    expect(textOf(closing)).toContain("已经记下了");
  });

  it("ignores the steer marker and answers wakeups", () => {
    expect(textOf(fakeReply(context([user(applySteerPrefix("插一句"))])))).toBe("（离线演示）你说：插一句");
    expect(textOf(fakeReply(context([user("[WAKEUP] 看邮件")])))).toContain("提醒时间到：看邮件");
  });

  it("ignores hidden memory refresh notes and still answers the owner's latest message", () => {
    const reply = fakeReply(
      context([
        user("选一个"),
        user("长期记忆有变化（可能是你自己、主人或别的助手改的）；与你记下的冲突时按较新的做，把旧的改掉。\n新增：\n- 关于用户·其他：我喜欢简短回答（管家记下）"),
      ]),
    );
    expect(toolNames(reply)).toEqual(["ask_user"]);
  });

  it("stays silent on a routine job-done and still reports a user job", () => {
    expect(textOf(fakeReply(context([user("[JOB:routine] 定时任务「巡检」结束（完成）")])))).toBe("NO_REPLY");
    expect(textOf(fakeReply(context([user("[JOB:done] 编码任务 结束（成功，用时 3 分钟）")])))).toContain(
      "后台任务结果",
    );
  });

  it("answers a routine child prompt without scheduling another wakeup", () => {
    const prompt = [
      "你是定时任务「检查部署」这一次的执行者（id=abc）。",
      "",
      "---",
      "检查部署",
      "---",
    ].join("\n");
    const reply = fakeReply(context([user(prompt)]));
    expect(toolNames(reply)).toEqual([]);
    expect(textOf(reply)).toBe("（离线演示）定时任务跑完：检查部署");
  });
});
