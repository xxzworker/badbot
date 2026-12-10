import { describe, expect, it } from "vitest";
import { createShellToolDefinitions } from "./exec/shell-tools.js";
import {
  AGENT_RUNTIME_PROMPT_SECTIONS,
  ASK_USER_PROMPT_SECTION,
  CODING_PROMPT_SECTION,
  CREDENTIALS_PROMPT_SECTION,
  CHANNEL_REPLY_PROMPT_SECTION,
  DELIVERY_PROMPT_SECTION,
  MESSAGE_USER_PROMPT_SECTION,
  PLAN_PROMPT_SECTION,
  SUBAGENT_PROMPT_SECTION,
  WAKEUP_PROMPT_SECTION,
  remoteHostsPromptSection,
  roomsPromptSection,
  teammatesPromptSection,
  toolGuidelinesSection,
} from "./prompts.js";

describe("toolGuidelinesSection", () => {
  it("is empty for a chat-only bot", () => {
    expect(toolGuidelinesSection([])).toBe("");
  });

  it("brings back pi's rules for the shell tools, once each", () => {
    const tools = createShellToolDefinitions({ botId: "main", cwd: "/tmp" });
    const section = toolGuidelinesSection([...tools, ...tools]);
    expect(section.startsWith("工具使用规则：")).toBe(true);
    expect(section).toContain("- Use read to examine files instead of cat or sed.");
    expect(section).toContain("- Use edit for targeted changes. Batch changes to one file in a single call.");
    expect(section).toContain("Each edits[].oldText must exactly and uniquely match the original file.");
    expect(section).toContain("- Use write only for new files or complete rewrites.");
    expect(section).toContain("- Use bash for file operations like ls, rg, find");
    expect(section.split("Use edit for targeted changes").length - 1).toBe(1);
    // pi's PI_* environment hint only applies to its own CLI session.
    expect(section).not.toContain("PI_");
  });
});

describe("plan and wakeup prompt sections", () => {
  it("tells the model to keep a parallel todo list", () => {
    expect(PLAN_PROMPT_SECTION).toContain("update_plan");
    expect(PLAN_PROMPT_SECTION).toContain("in_progress");
    expect(PLAN_PROMPT_SECTION).toContain("completed");
    expect(PLAN_PROMPT_SECTION).toContain("cancelled");
    // Independent work may run concurrently without forcing fresh delegation.
    expect(PLAN_PROMPT_SECTION).toContain("独立工作可并行");
    expect(PLAN_PROMPT_SECTION).toContain("复用已有分工");
    expect(PLAN_PROMPT_SECTION).toContain("先确认文件归属再宣布");
    expect(PLAN_PROMPT_SECTION).toContain("别把用户不接的活派回去");
    expect(AGENT_RUNTIME_PROMPT_SECTIONS).toContain(WAKEUP_PROMPT_SECTION);
    expect(WAKEUP_PROMPT_SECTION).toContain("update_routine");
    expect(WAKEUP_PROMPT_SECTION).toContain("[JOB:routine]");
    expect(WAKEUP_PROMPT_SECTION).toContain("用户自己派");
    expect(WAKEUP_PROMPT_SECTION).toContain("[JOB:done]");
  });

  it("reconciles outstanding work on every wake, not only a timer", () => {
    expect(WAKEUP_PROMPT_SECTION).toContain("每次唤醒");
    expect(WAKEUP_PROMPT_SECTION).not.toContain("被定时唤醒时先");
    for (const state of ["哪些在跑", "哪些结果已到", "未完的下一步"]) {
      expect(WAKEUP_PROMPT_SECTION).toContain(state);
    }
    expect(WAKEUP_PROMPT_SECTION).toContain("静默不等于完成");
    expect(WAKEUP_PROMPT_SECTION).toContain("计划不算执行");
    expect(WAKEUP_PROMPT_SECTION).toContain("没做完就接着做或续派");
  });
});

describe("credentials and delivery prompt sections", () => {
  it("keeps secrets in the settings forms and reports the real state", () => {
    expect(AGENT_RUNTIME_PROMPT_SECTIONS).toContain(CREDENTIALS_PROMPT_SECTION);
    expect(AGENT_RUNTIME_PROMPT_SECTIONS).toContain(DELIVERY_PROMPT_SECTION);
    for (const page of ["模型与密钥", "消息渠道", "远程电脑", "连接器"]) {
      expect(CREDENTIALS_PROMPT_SECTION).toContain(page);
    }
    expect(CREDENTIALS_PROMPT_SECTION).toContain("不要在聊天里要");
    // The bot stops at a sign-in, OTP or payment step instead of filling it in for the owner.
    expect(CREDENTIALS_PROMPT_SECTION).toContain("不要代填或绕过");
    expect(DELIVERY_PROMPT_SECTION).toContain("说「完成」仅当已经做完并核过");
    expect(DELIVERY_PROMPT_SECTION).toContain("卡在哪");
    expect(DELIVERY_PROMPT_SECTION).toContain("按用户要的形式");
    // ERR-01: a failed step is fixed once (or tried another way), then the partial result is still handed over.
    expect(DELIVERY_PROMPT_SECTION).toContain("先自己修一次");
    expect(DELIVERY_PROMPT_SECTION).toContain("部分结果");
  });

  it("requires actual state before claiming work is still running", () => {
    expect(DELIVERY_PROMPT_SECTION).toContain("说「还在运行」前核实实际状态");
    // Matches the note exec/output-cut.ts writes into a cut output.
    expect(DELIVERY_PROMPT_SECTION).toContain("输出被截过的（有「省略了第…行」），没看到的部分不要下结论，用 grep -n 在全文里找。");
    expect(DELIVERY_PROMPT_SECTION).toContain("不把承诺当执行");
    expect(DELIVERY_PROMPT_SECTION).toContain("定时巡检（[JOB:routine]、[WAKEUP]）不用开场");
    expect(DELIVERY_PROMPT_SECTION).not.toContain("隐藏唤醒不用开场");
    expect(WAKEUP_PROMPT_SECTION).toContain("先用 message_user 说一句任务已结束");
    expect(MESSAGE_USER_PROMPT_SECTION).not.toContain("最多再发一条");
    expect(MESSAGE_USER_PROMPT_SECTION).not.toContain("不超过三条");
    expect(MESSAGE_USER_PROMPT_SECTION).toContain("切换大阶段");
    expect(MESSAGE_USER_PROMPT_SECTION).toContain("收到用户插话");
  });
});

describe("asking prompt section", () => {
  it("leaves what, whose and in whose name to the owner, and how to the bot", () => {
    expect(ASK_USER_PROMPT_SECTION).toContain("ask_user");
    expect(ASK_USER_PROMPT_SECTION).toContain("2 到 4 个选项");
    expect(ASK_USER_PROMPT_SECTION).toContain("由用户定");
    expect(ASK_USER_PROMPT_SECTION).toContain("别替用户挑一个做完再说");
    // Over-asking failure mode: the how is the bot's own call.
    expect(ASK_USER_PROMPT_SECTION).toContain("怎么做由你定");
    // A trailing offer is not how the owner is asked to decide.
    expect(ASK_USER_PROMPT_SECTION).toContain("回复别用「要不要我…」收尾");
    // "Could I judge it" is not the bar for deciding for the owner.
    expect(ASK_USER_PROMPT_SECTION).not.toContain("能自己判断就别问");
    expect(AGENT_RUNTIME_PROMPT_SECTIONS).not.toContain(ASK_USER_PROMPT_SECTION);
  });
});

describe("subagent prompt section", () => {
  it("frames general as the context-inheriting background workhorse and keeps reuse/no-polling rules", () => {
    expect(SUBAGENT_PROMPT_SECTION).toContain("general 是主力后台工作手");
    expect(SUBAGENT_PROMPT_SECTION).toContain("新派 general 会继承当前对话");
    expect(SUBAGENT_PROMPT_SECTION).toContain("effort=low");
    expect(SUBAGENT_PROMPT_SECTION).toContain("其他角色看不到对话");
    expect(SUBAGENT_PROMPT_SECTION).toContain("message_subagent");
    expect(SUBAGENT_PROMPT_SECTION).toContain("resume");
    expect(SUBAGENT_PROMPT_SECTION).toContain("check_subagent");
    expect(SUBAGENT_PROMPT_SECTION).toContain("完成后会自动叫醒你");
    expect(SUBAGENT_PROMPT_SECTION).toContain("不要轮询");
    expect(SUBAGENT_PROMPT_SECTION).toContain("不要告诉用户你在等");
    expect(AGENT_RUNTIME_PROMPT_SECTIONS).not.toContain(SUBAGENT_PROMPT_SECTION);
  });
});

describe("coding prompt section", () => {
  it("calls a dangerous command instead of announcing the approval card", () => {
    expect(CODING_PROMPT_SECTION).toContain("改代码前先读文件和项目的 AGENTS.md");
    expect(CODING_PROMPT_SECTION).toContain("确认卡会自己弹出来");
    expect(CODING_PROMPT_SECTION).toContain("不要自己编造确认步骤");
  });
});

describe("channel reply prompt section", () => {
  it("asks for a conclusion-first answer that fits a phone screen", () => {
    expect(CHANNEL_REPLY_PROMPT_SECTION).toContain("结论先行");
    expect(CHANNEL_REPLY_PROMPT_SECTION).toContain("一两句话");
    expect(CHANNEL_REPLY_PROMPT_SECTION).toContain("标题");
    expect(AGENT_RUNTIME_PROMPT_SECTIONS).not.toContain(CHANNEL_REPLY_PROMPT_SECTION);
  });
});

describe("teammatesPromptSection", () => {
  it("is empty without other bots", () => {
    expect(teammatesPromptSection("main", [])).toBe("");
    expect(teammatesPromptSection("main", [{ id: "main", name: "管家" }])).toBe("");
  });

  it("lists one teammate with only the trimmed first persona line", () => {
    expect(teammatesPromptSection("main", [
      { id: "engineer", name: "工程师", description: "  擅长写代码  \r\n第二行" },
    ])).toBe("队友：\n工程师（id: engineer）：擅长写代码");
  });

  it("lists multiple teammates in order and excludes itself", () => {
    expect(teammatesPromptSection("main", [
      { id: "engineer", name: "工程师", description: "写代码" },
      { id: "main", name: "管家", description: "自己的说明" },
      { id: "designer", name: "设计师" },
      { id: "researcher", name: "研究员", description: "  \n后续说明" },
    ])).toBe("队友：\n工程师（id: engineer）：写代码\n设计师（id: designer）\n研究员（id: researcher）");
  });

  it("clips descriptions after 40 characters and marks truncation", () => {
    const first = "长".repeat(40);
    expect(teammatesPromptSection("main", [
      { id: "short", name: "简短", description: first },
      { id: "long", name: "详细", description: `${first}多余的字\n第二行` },
    ])).toBe(`队友：\n简短（id: short）：${first}\n详细（id: long）：${first}…`);
  });
});

describe("roomsPromptSection", () => {
  it("lists the bot's rooms, or nothing when it has none", () => {
    expect(roomsPromptSection([])).toBe("");
    expect(roomsPromptSection([{ id: "team", name: "协作" }, { id: "lounge", name: "闲聊" }])).toBe(
      "你所在的群聊：协作（id: team）、闲聊（id: lounge）。",
    );
  });
});

describe("remote hosts prompt section", () => {
  it("says what each machine has, so the bot picks one without looking around first", () => {
    const section = remoteHostsPromptSection([
      { id: "mac", name: "办公室 Mac", host: "100.64.0.2", port: 22, user: "dev", dir: "/Users/dev/code", profile: { os: "macOS 26.5", arch: "arm64", gpu: "Apple M4", tools: ["git", "node"], claude: true, codex: false, freeBytes: 120 * 1024 ** 3 } },
      { id: "vps", name: "云服务器", host: "vps.example", port: 2222, user: "root", dir: "/root" },
    ]);
    expect(section).toContain("mac · 办公室 Mac · dev@100.64.0.2 · 目录 /Users/dev/code · macOS 26.5 arm64，Apple M4，剩余 120 GB，有 git、node，Claude Code 已登录，Codex 未登录");
    expect(section).toContain("vps · 云服务器 · root@vps.example:2222 · 目录 /root。");
  });
});
