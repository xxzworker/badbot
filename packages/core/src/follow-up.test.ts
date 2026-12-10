import { describe, expect, it } from "vitest";
import {
  ASK_FOLLOWUP_PREFIX,
  botMessageSenderName,
  allowsSilence,
  fallbackReply,
  followUpKind,
  followUpOrigin,
  isAskFollowUp,
  isBotInboundText,
  isProactiveOrigin,
  jobEndLines,
} from "./follow-up.js";
import {
  JOB_DONE_PREFIX,
  JOB_ROUTINE_PREFIX,
  JOB_UNKNOWN_PREFIX,
  JOB_QUIET_PREFIX,
  WAKEUP_FOLLOWUP_PREFIX,
} from "./wakeup-format.js";
import { STEER_PREFIX } from "./steer.js";

describe("followUpKind", () => {
  it("classifies by the prefix we wrote, not by the Chinese sentence", () => {
    expect(followUpKind(`${JOB_DONE_PREFIX}构建 结束（成功，用时 3 分钟）`)).toBe("job-finish");
    expect(followUpKind(`${JOB_QUIET_PREFIX}构建（abc）已经 15 分钟没有新输出，仍在运行。`)).toBe("job-quiet");
    expect(followUpKind(`${JOB_UNKNOWN_PREFIX}构建 状态未知（服务重启时仍在运行）`)).toBe("job-unknown");
    expect(followUpKind("[JOB] 构建 结束（成功，用时 3 分钟）")).toBe("job-finish");
    expect(followUpKind(`${ASK_FOLLOWUP_PREFIX}Bob 没有回复你的问题「在吗」`)).toBe("ask");
    expect(followUpKind(`${WAKEUP_FOLLOWUP_PREFIX}检查部署`)).toBe("wakeup");
    expect(followUpKind(`${JOB_ROUTINE_PREFIX}定时任务「巡检」结束（完成）`)).toBe("routine");
    expect(followUpKind("你好")).toBe("other");
  });
});

describe("jobEndLines", () => {
  it("builds a job-finish line from the follow-up text", () => {
    expect(
      jobEndLines(`${JOB_DONE_PREFIX}编码任务 结束（成功，用时 3 分钟）\nok\nlast line here`),
    ).toEqual(["后台任务「编码任务」已完成（成功，用时 3 分钟）：last line here"]);
  });

  it("reads the last line that says something, not a divider the log drew", () => {
    const log = ["部署完成", "----------------------------------------", "====", "─────────", "* * *"].join("\n");
    expect(jobEndLines(`${JOB_DONE_PREFIX}部署 结束（成功，用时 2 分钟）\n${log}`)).toEqual([
      "后台任务「部署」已完成（成功，用时 2 分钟）：部署完成",
    ]);
    // Only dividers: the line ends at the outcome, no dangling "：".
    expect(jobEndLines(`${JOB_DONE_PREFIX}部署 结束（成功，用时 2 分钟）\n---\n===`)).toEqual([
      "后台任务「部署」已完成（成功，用时 2 分钟）",
    ]);
  });

  it("never calls a failed or cancelled job done", () => {
    expect(jobEndLines(`${JOB_DONE_PREFIX}构建 结束（失败，退出码 1，用时 2 分钟）\n编译报错`)).toEqual([
      "后台任务「构建」失败了（用时 2 分钟）：编译报错",
    ]);
    expect(jobEndLines(`${JOB_DONE_PREFIX}构建 结束（已取消，用时 1 分钟）`)).toEqual([
      "后台任务「构建」已取消（用时 1 分钟）",
    ]);
    expect(jobEndLines(`${JOB_DONE_PREFIX}构建 结束（未知）`)).toEqual(["后台任务「构建」状态未知"]);
    expect(jobEndLines(`${JOB_DONE_PREFIX}构建 结束（部分完成，用时 4 分钟）`)).toEqual([
      "后台任务「构建」已结束（部分完成，用时 4 分钟）",
    ]);
  });

  it("builds a job-unknown line from the follow-up text", () => {
    expect(
      jobEndLines(`${JOB_UNKNOWN_PREFIX}部署 状态未知（服务重启时仍在运行，可能已执行也可能未执行）`),
    ).toEqual(["后台任务「部署」状态未知（服务重启时仍在运行）"]);
  });

  it("merges several successful jobs from one follow-up into a single line", () => {
    const merged = [
      `${JOB_DONE_PREFIX}调研 A 结束（成功，用时 3 分钟）\nA 的结论`,
      `${JOB_DONE_PREFIX}调研 B 结束（成功，用时 4 分钟）\nB 的结论`,
    ].join("\n\n");
    expect(jobEndLines(merged)).toEqual(["后台任务「调研 A」「调研 B」已完成"]);
  });

  it("keeps a failure beside the merged successes instead of folding it in", () => {
    const merged = [
      `${JOB_DONE_PREFIX}调研 A 结束（成功，用时 3 分钟）\nA 的结论`,
      `${JOB_DONE_PREFIX}调研 B 结束（成功，用时 4 分钟）\nB 的结论`,
      `${JOB_DONE_PREFIX}构建 C 结束（失败，退出码 1，用时 2 分钟）\nC 报错`,
    ].join("\n\n");
    expect(jobEndLines(merged)).toEqual([
      "后台任务「调研 A」「调研 B」已完成",
      "后台任务「构建 C」失败了（用时 2 分钟）：C 报错",
    ]);
  });

  it("counts past three and names how many instead of a wall of titles", () => {
    const merged = Array.from(
      { length: 5 },
      (_, i) => `${JOB_DONE_PREFIX}部署 ${i + 1} 结束（成功，用时 1 分钟）\nactive`,
    ).join("\n\n");
    expect(jobEndLines(merged)).toEqual(["后台任务「部署 1」「部署 2」「部署 3」等 5 项已完成"]);
  });

  it("leaves every cancelled or unknown job on its own line", () => {
    const merged = [
      `${JOB_DONE_PREFIX}构建 A 结束（已取消，用时 1 分钟）`,
      `${JOB_DONE_PREFIX}构建 B 结束（已取消，用时 1 分钟）`,
      `${JOB_UNKNOWN_PREFIX}部署 C 状态未知（服务重启时仍在运行，可能已执行也可能未执行）`,
    ].join("\n\n");
    expect(jobEndLines(merged)).toEqual([
      "后台任务「构建 A」已取消（用时 1 分钟）",
      "后台任务「构建 B」已取消（用时 1 分钟）",
      "后台任务「部署 C」状态未知（服务重启时仍在运行）",
    ]);
  });

  it("gives every job in a merged follow-up its own line", () => {
    const merged = [
      `${JOB_DONE_PREFIX}调研 A 结束（成功，用时 3 分钟）\nA 的结论`,
      `${JOB_DONE_PREFIX}调研 B 结束（失败，退出码 1，用时 4 分钟）\nB 报错`,
    ].join("\n\n");
    expect(jobEndLines(merged)).toEqual([
      "后台任务「调研 A」已完成（成功，用时 3 分钟）：A 的结论",
      "后台任务「调研 B」失败了（用时 4 分钟）：B 报错",
    ]);
  });

  it("has no line for a routine, a quiet job or a wakeup", () => {
    expect(jobEndLines(`${JOB_ROUTINE_PREFIX}定时任务「巡检」结束（完成）\n没有新情况`)).toEqual([]);
    expect(jobEndLines(`${JOB_QUIET_PREFIX}编码（id-1）已经 16 分钟没有新输出，仍在运行。`)).toEqual([]);
    expect(jobEndLines(`${WAKEUP_FOLLOWUP_PREFIX}检查部署`)).toEqual([]);
  });
});

describe("fallbackReply", () => {
  it("keeps wakeups silent", () => {
    expect(allowsSilence("wakeup")).toBe(true);
    expect(fallbackReply(`${WAKEUP_FOLLOWUP_PREFIX}检查部署`)).toBeUndefined();
  });

  it("lets a routine job stay silent; a job's end already has its line", () => {
    expect(allowsSilence("routine")).toBe(true);
    expect(
      fallbackReply(`${JOB_ROUTINE_PREFIX}定时任务「巡检」结束（完成）\n没有新情况`),
    ).toBeUndefined();
    expect(allowsSilence("job-finish")).toBe(false);
    expect(fallbackReply(`${JOB_DONE_PREFIX}编码任务 结束（成功，用时 3 分钟）\nlast`)).toBeUndefined();
    expect(fallbackReply(`${JOB_UNKNOWN_PREFIX}部署 状态未知（服务重启时仍在运行）`)).toBeUndefined();
  });

  it("tells the owner about a quiet job even when the bot says nothing", () => {
    expect(allowsSilence("job-quiet")).toBe(false);
    expect(fallbackReply(`${JOB_QUIET_PREFIX}编码（id-1）已经 16 分钟没有新输出，仍在运行。\n看看是不是卡住了`)).toBe(
      "后台任务「编码」已经 16 分钟没有新输出，仍在运行",
    );
  });

  it("uses a failed ask as the owner-facing line", () => {
    expect(isAskFollowUp(`${ASK_FOLLOWUP_PREFIX}Bob 没有回复你的问题「在吗」`)).toBe(true);
    expect(fallbackReply(`${ASK_FOLLOWUP_PREFIX}Bob 没有回复你的问题「在吗」`)).toBe(
      "Bob 没有回复你的问题「在吗」",
    );
  });

  it("does not dump a successful ask reply onto the owner chat", () => {
    expect(
      fallbackReply(`${ASK_FOLLOWUP_PREFIX}Bob 回复了你的问题「在吗」：\n在的，这是一篇很长的报告`),
    ).toBeUndefined();
  });
});

describe("isBotInboundText", () => {
  it("matches the inbound fence and ignores lookalikes", () => {
    expect(isBotInboundText("[来自 Alice 的消息]\n你好")).toBe(true);
    expect(isBotInboundText("[来自 助手B] 收到了吗")).toBe(false);
    expect(isBotInboundText("[ASK] Bob 回复了你的问题「在吗」：\n在")).toBe(false);
  });

  it("still matches a message the session file stored behind the owner's date stamp", () => {
    expect(isBotInboundText(`[2026-11-06 周五 17:20]\n[来自 Alice 的消息]\n你好`)).toBe(true);
    expect(isBotInboundText(`${STEER_PREFIX}[2026-11-06 周五 17:20]\n[来自 Alice 的消息]\n你好`)).toBe(true);
    expect(isAskFollowUp("[2026-11-06 周五 17:20]\n[ASK] Bob 回复了你的问题「在吗」：\n在")).toBe(true);
  });
});

describe("followUpOrigin", () => {
  it("reuses job/wakeup origins the push path already honours", () => {
    expect(followUpOrigin("job-finish")).toBe("job");
    expect(followUpOrigin("ask")).toBe("job");
    expect(followUpOrigin("wakeup")).toBe("wakeup");
    expect(followUpOrigin("routine")).toBe("wakeup");
    expect(isProactiveOrigin("job")).toBe(true);
    expect(isProactiveOrigin("bot")).toBe(false);
  });
});

describe("botMessageSenderName", () => {
  it("reads the sender from every bot-to-bot fence asks/runtime writes", () => {
    expect(botMessageSenderName("[来自 研究员 的消息]\n帮我查一下")).toBe("研究员");
    expect(botMessageSenderName("[ASK] 研究员 回复了你的问题「天气」：\n晴")).toBe("研究员");
    expect(botMessageSenderName("[ASK] 研究员 已经 10 分钟没回复你的问题「天气」")).toBe("研究员");
    expect(botMessageSenderName("[ASK] 研究员 没能收到你的提问（离线）。")).toBe("研究员");
    expect(botMessageSenderName("[ASK] 研究员 没有回复你的问题「天气」")).toBe("研究员");
    expect(botMessageSenderName("[ASK] 研究员 的运行被中止，没有回复你的问题「天气」")).toBe("研究员");
    expect(botMessageSenderName("[ASK] 服务重启，之前发给 研究员 的提问没有收到回复。")).toBe("研究员");
  });

  it("returns undefined for ordinary text", () => {
    expect(botMessageSenderName("你好")).toBeUndefined();
    expect(botMessageSenderName("[JOB:done] 构建 结束（成功）")).toBeUndefined();
  });

  it("ignores the owner date stamp history keeps in front of the fence", () => {
    expect(botMessageSenderName("[2026-11-06 周五 17:20]\n[来自 研究员 的消息]\n帮我查一下")).toBe("研究员");
    expect(botMessageSenderName("[2026-11-06 周五 17:20]\n[ASK] 研究员 没有回复你的问题「天气」")).toBe(
      "研究员",
    );
  });
});
