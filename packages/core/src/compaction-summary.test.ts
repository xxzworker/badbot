import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type {
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createCompactionSummaryExtension, finishSummary, redactSummarySecrets } from "./compaction-summary.js";

const NOW = new Date(2026, 10, 20, 10, 0).getTime();

describe("redactSummarySecrets", () => {
  it.each([
    ["a password after 密码是", "x-ui 面板密码是 Hu7kd92xQ，记一下", "Hu7kd92xQ", "〔密码，原文略〕"],
    ["a password in backticks", "用户给的密码 `190517`，还没用上", "190517", "〔密码，原文略〕"],
    ["a JSON password", '"password": "s3cr3t-pass"', "s3cr3t-pass", "〔密码，原文略〕"],
    ["an env secret", "ADMIN_PASSWORD=houdao-123", "houdao-123", "〔密码，原文略〕"],
    ["an sk- key", "key 是 sk-cpa-1234567890abcdefXYZ", "sk-cpa-1234567890abcdefXYZ", "〔API key，原文略〕"],
    ["a bearer token", "Authorization: Bearer abcdefghijklmnop1234", "abcdefghijklmnop1234", "〔令牌，原文略〕"],
    ["a long token value", "access_token=AbCdEf1234567890", "AbCdEf1234567890", "〔令牌，原文略〕"],
    ["a node share link", "订阅里那条 vless://c9ff60f5@1.2.3.4:8447?pbk=xyz#美国1 能用", "vless://", "〔节点链接，原文略〕"],
    ["a password inside a URL", "git remote https://bot:Pa55word9@git.example.com/x.git", "Pa55word9", "〔密码，原文略〕"],
    ["a node uuid", "加韩国 uuid `c9ff60f5-82e1-4753-bbfa-bad2cc8f5f2a`", "c9ff60f5-82e1-4753-bbfa-bad2cc8f5f2a", "〔uuid，原文略〕"],
    ["a private key", "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3Nza\n-----END OPENSSH PRIVATE KEY-----", "AAAAB3Nza", "已隐藏私钥内容"],
  ])("masks %s", (_label, text, secret, clue) => {
    const masked = redactSummarySecrets(text);
    expect(masked).not.toContain(secret);
    expect(masked).toContain(clue);
  });

  it.each([
    ["a task id", "后台任务 87a6c778-a783-4a4c-86c2-e157f6ae43c1 还在跑"],
    ["a commit", "已推 `2a8c82d`，main 到 `a41b73dc`"],
    ["a token count", "上下文 token：4,953，max_tokens=8192"],
    ["password login talk", "SSH 密码登录已关闭（PasswordAuthentication no），密码为空"],
    ["a file path", "密钥文件在 /var/lib/pibot/data/ssh/id_ed25519"],
    ["a plain link", "报告在 https://example.com/report.md"],
  ])("leaves %s alone", (_label, text) => {
    expect(redactSummarySecrets(text)).toBe(text);
  });
});

describe("finishSummary", () => {
  it("drops owner questions first asked more than a week ago and keeps ongoing work", () => {
    const summary = [
      "## 还欠着的",
      "- 后台任务 87a6c778 在跑，跑完核对产物",
      "- 等用户确认 9111 端口要不要关（首次 11-18）",
      "- **仍未回**：198.51.100.26 那次登录是不是本人（首次 11-01）；40022 要不要限 IP（首次 11-15）",
      "- 等用户选主题（首次 11-10）",
      "",
      "## 聊过的事",
      "- 11-01 · 登录疑点（首次 11-01 提过）",
    ].join("\n");
    const finished = finishSummary(summary, NOW);
    expect(finished).toContain("后台任务 87a6c778 在跑");
    expect(finished).toContain("9111 端口要不要关（首次 11-18）");
    expect(finished).toContain("- **仍未回**：40022 要不要限 IP（首次 11-15）");
    expect(finished).not.toContain("198.51.100.26");
    expect(finished).not.toContain("等用户选主题");
    // Only 「还欠着的」 ages out.
    expect(finished).toContain("11-01 · 登录疑点");
  });

  it("keeps a question exactly a week old and reads a December date in January as last year", () => {
    expect(finishSummary("## 还欠着的\n- 仍未回：甲（首次 11-13）", NOW)).toContain("甲（首次 11-13）");
    const january = new Date(2027, 0, 3, 10, 0).getTime();
    expect(finishSummary("## 还欠着的\n- 仍未回：乙（首次 12-30）；丙（首次 12-20）", january)).toBe(
      "## 还欠着的\n- 仍未回：乙（首次 12-30）",
    );
  });

  it.each(["无", "无。", "- 无", "无群聊，全程私聊。", "没有群聊；全程私聊。", ""])(
    "drops a 「群里」 that only says %j",
    (body) => {
      const finished = finishSummary(`## 还欠着的\n无\n\n## 群里\n${body}\n\n## 聊过的事\n- 话题`, NOW);
      expect(finished).not.toContain("## 群里");
      expect(finished).toContain("## 聊过的事\n- 话题");
    },
  );

  it("keeps a 「群里」 that has a room in it", () => {
    const finished = finishSummary("## 群里\n- `room-1`（bot研究）：在比方案，我负责后端", NOW);
    expect(finished).toContain("## 群里");
    expect(finished).toContain("我负责后端");
  });

  it("masks a secret the summarizer copied anyway", () => {
    const finished = finishSummary("## 还欠着的\n- 面板密码是 Hu7kd92xQ，key sk-test1234567890abcdefXYZ", NOW);
    expect(finished).not.toContain("Hu7kd92xQ");
    expect(finished).not.toContain("sk-test1234567890abcdefXYZ");
    expect(finished).toContain("〔密码，原文略〕");
    expect(finished).toContain("〔API key，原文略〕");
  });
});

/** pi's window and reserve in these tests: the threshold is 8,000 and the summary can be waited out up to 9,000. */
const WINDOW = 10_000;
const RESERVE = 2_000;

type CompactHook = (
  event: SessionBeforeCompactEvent,
  ctx: { model: { contextWindow: number } },
) => Promise<SessionBeforeCompactResult | undefined>;

/** The summary hook on a fake pi; each summary request waits until the test answers it. */
function hookHarness() {
  const requests: Array<{ signal: AbortSignal; answer: (message: AssistantMessage) => void }> = [];
  const request = (_model: unknown, _context: unknown, signal: AbortSignal): Promise<AssistantMessage> =>
    new Promise((resolve) => {
      requests.push({ signal, answer: resolve });
    });
  const ext = createCompactionSummaryExtension({ complete: () => request });
  if (typeof ext === "function") throw new Error("expected a named extension");
  let hook: CompactHook | undefined;
  ext.factory({
    on: (_event: string, handler: CompactHook) => {
      hook = handler;
    },
  } as never);
  return {
    requests,
    compact: (event: SessionBeforeCompactEvent) => {
      if (hook === undefined) throw new Error("hook not registered");
      return hook(event, { model: { contextWindow: WINDOW } });
    },
    answer: (index: number, message: AssistantMessage | string) => {
      requests[index]?.answer(typeof message === "string" ? fauxAssistantMessage(message) : message);
    },
  };
}

function messageEntry(id: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date(NOW).toISOString(),
    message: { role: "user", content: `消息 ${id}`, timestamp: NOW },
  };
}

function compactionEntry(id: string): SessionEntry {
  return {
    type: "compaction",
    id,
    parentId: null,
    timestamp: new Date(NOW).toISOString(),
    summary: "上一份摘要",
    firstKeptEntryId: "e1",
    tokensBefore: 9_000,
  };
}

function compactEvent(options: {
  reason?: SessionBeforeCompactEvent["reason"];
  tokensBefore?: number;
  firstKeptEntryId?: string;
  branch?: SessionEntry[];
  signal?: AbortSignal;
} = {}): SessionBeforeCompactEvent {
  return {
    type: "session_before_compact",
    preparation: {
      firstKeptEntryId: options.firstKeptEntryId ?? "e2",
      messagesToSummarize: [{ role: "user", content: "早先聊过的事", timestamp: NOW }],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: options.tokensBefore ?? 8_500,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: RESERVE, keepRecentTokens: 100 },
    },
    branchEntries: options.branch ?? ["e1", "e2", "e3", "e4"].map(messageEntry),
    reason: options.reason ?? "threshold",
    willRetry: false,
    signal: options.signal ?? new AbortController().signal,
  };
}

/** Lets a settled summary request reach the hook's bookkeeping. */
function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

describe("compaction summary written in the background", () => {
  it("cancels at the threshold while the summary is written, then hands it over at a later ask", async () => {
    const harness = hookHarness();
    expect(await harness.compact(compactEvent({ firstKeptEntryId: "e2" }))).toEqual({ cancel: true });
    // Still being written: pi keeps going on the old context, and no second summary starts.
    expect(await harness.compact(compactEvent({ firstKeptEntryId: "e3", tokensBefore: 8_800 }))).toEqual({ cancel: true });
    expect(harness.requests).toHaveLength(1);

    harness.answer(0, "摘要正文");
    await flush();
    // The summary covers what came before e2; everything since stays word for word.
    const result = await harness.compact(compactEvent({ firstKeptEntryId: "e4", tokensBefore: 8_900 }));
    expect(result?.compaction).toMatchObject({ summary: "摘要正文", firstKeptEntryId: "e2", tokensBefore: 8_900 });
    expect(harness.requests).toHaveLength(1);
  });

  it.each([
    ["past the threshold by half the reserve", compactEvent({ tokensBefore: 9_000 })],
    ["on a context overflow", compactEvent({ reason: "overflow" })],
    ["on a manual compaction", compactEvent({ reason: "manual" })],
  ])("waits for the summary being written %s", async (_label, event) => {
    const harness = hookHarness();
    await harness.compact(compactEvent());
    let settled = false;
    const waiting = harness.compact(event).then((result) => {
      settled = true;
      return result;
    });
    await flush();
    expect(settled).toBe(false);

    harness.answer(0, "摘要正文");
    expect((await waiting)?.compaction).toMatchObject({ summary: "摘要正文", firstKeptEntryId: "e2" });
    expect(harness.requests).toHaveLength(1);
  });

  it("writes the summary inline, as before, when there is no room to wait", async () => {
    const harness = hookHarness();
    const event = compactEvent({ tokensBefore: 9_000, firstKeptEntryId: "e3" });
    const writing = harness.compact(event);
    await flush();
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]?.signal).toBe(event.signal);
    harness.answer(0, "摘要正文");
    expect((await writing)?.compaction).toMatchObject({ summary: "摘要正文", firstKeptEntryId: "e3" });
  });

  it.each([
    ["another compaction landed", [...["e1", "e2", "e3"].map(messageEntry), compactionEntry("c1"), messageEntry("e4")]],
    ["its first kept entry left the branch", ["e1", "e3", "e4"].map(messageEntry)],
  ])("drops a finished summary when %s", async (_label, branch) => {
    const harness = hookHarness();
    await harness.compact(compactEvent());
    harness.answer(0, "过时的摘要");
    await flush();
    // Not handed over: a fresh summary starts for the transcript as it is now.
    expect(await harness.compact(compactEvent({ branch, firstKeptEntryId: "e4" }))).toEqual({ cancel: true });
    expect(harness.requests).toHaveLength(2);
  });

  it("lets pi write its own summary once when the background one failed", async () => {
    const harness = hookHarness();
    await harness.compact(compactEvent());
    harness.answer(0, fauxAssistantMessage("", { stopReason: "error", errorMessage: "摘要失败" }));
    await flush();
    expect(await harness.compact(compactEvent())).toBeUndefined();
    // The failure was handed over once; a later threshold starts afresh instead of failing again.
    expect(await harness.compact(compactEvent())).toEqual({ cancel: true });
    expect(harness.requests).toHaveLength(2);
  });

  it("gives up only the wait when the owner stops, and keeps the summary for the next ask", async () => {
    const harness = hookHarness();
    await harness.compact(compactEvent());
    const stop = new AbortController();
    const waiting = harness.compact(compactEvent({ reason: "manual", signal: stop.signal }));
    stop.abort();
    expect(await waiting).toBeUndefined();
    expect(harness.requests[0]?.signal.aborted).toBe(false);

    harness.answer(0, "摘要正文");
    await flush();
    expect((await harness.compact(compactEvent({ reason: "manual" })))?.compaction?.summary).toBe("摘要正文");
    expect(harness.requests).toHaveLength(1);
  });
});
