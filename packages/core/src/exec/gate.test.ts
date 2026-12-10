import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalMode, ServerEvent } from "@pibot/protocol";
import { APPROVAL_DENIED_ERROR, APPROVAL_SKIPPED_ERROR, ApprovalGate, commandNeedsApproval } from "./gate.js";
import { ApprovalsRepo } from "../store/approvals-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { migrate } from "../store/migrations.js";
import { openDb } from "../store/db.js";
import { enterRoomTurn } from "../rooms/turn-context.js";

const databases: DatabaseSync[] = [];

function gate(events: ServerEvent[], approvalMode: ApprovalMode = "dangerous"): ApprovalGate {
  const db = openDb(":memory:");
  databases.push(db);
  migrate(db);
  return new ApprovalGate({
    repo: new ApprovalsRepo(db),
    security: () => ({ approvalMode, dangerousCommands: ["rm -rf", "/\\bsudo\\b/"] }),
    onEvent: (event) => events.push(event),
  });
}

afterEach(() => {
  for (const db of databases.splice(0)) closeQuietly(db);
});

describe("commandNeedsApproval", () => {
  it("matches substrings and slash-delimited regular expressions", () => {
    expect(commandNeedsApproval("rm -rf ./tmp", ["rm -rf"])).toBe(true);
    expect(commandNeedsApproval("sudo reboot", ["/\\bsudo\\b/"])).toBe(true);
    expect(commandNeedsApproval("echo safe", ["rm -rf", "/\\bsudo\\b/"])).toBe(false);
  });

  it("normalizes alternate rm spellings and wrappers", () => {
    for (const command of [
      "rm -fr x",
      "rm -r -f x",
      "rm --recursive --force x",
      "rm -Rf x",
      "FOO=1 rm -rf x",
      "env rm -rf x",
      "xargs rm -rf",
    ]) {
      expect(commandNeedsApproval(command, ["rm -rf"]), command).toBe(true);
    }
    for (const wrapper of ["nice", "nohup", "time", "command", "exec"]) {
      expect(commandNeedsApproval(`${wrapper} rm -fr x`, ["rm -rf"]), wrapper).toBe(true);
    }
    expect(commandNeedsApproval("echo ok; rm -fr x", ["rm -rf"])).toBe(true);
    expect(commandNeedsApproval("/bin/rm -fr x", ["rm -rf"])).toBe(true);
    expect(commandNeedsApproval("/usr/bin/git -C repo push", ["git push"])).toBe(true);
  });

  it("normalizes git global options and whitespace before matching", () => {
    for (const command of ["git -C repo push", "git  push", "git --no-pager push"]) {
      expect(commandNeedsApproval(command, ["git push"]), command).toBe(true);
    }
  });

  it("matches find -delete without false positives", () => {
    const defaults = ["/\\bfind\\b[^|;&]*\\s-delete\\b/"];
    expect(commandNeedsApproval("find . -delete", defaults)).toBe(true);
    expect(commandNeedsApproval("rm file.txt", ["rm -rf", ...defaults])).toBe(false);
    expect(commandNeedsApproval("git status", ["git push", ...defaults])).toBe(false);
    expect(commandNeedsApproval("find . -name x", defaults)).toBe(false);
  });
});

describe("ApprovalGate", () => {
  it("waits for allow before returning", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const waiting = approval.ensure("main", "rm -rf ./tmp");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = events.find((event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request");
    expect(request).toBeDefined();
    expect(approval.resolve(request?.approvalId ?? "", "allow")).toBe(true);
    await expect(waiting).resolves.toBeUndefined();
  });

  it("goes back to idle, not running, when the bot's own turn has ended", async () => {
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const events: ServerEvent[] = [];
    const approval = new ApprovalGate({
      repo: new ApprovalsRepo(db),
      security: () => ({ approvalMode: "dangerous", dangerousCommands: ["rm -rf"] }),
      onEvent: (event) => events.push(event),
      isRunning: () => false,
    });
    const waiting = approval.ensure("main", "rm -rf ./tmp");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = events.find((event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request");
    expect(approval.resolve(request?.approvalId ?? "", "allow")).toBe(true);
    await waiting;
    const states = events.flatMap((event) => (event.type === "turn.state" ? [event.state] : []));
    expect(states).toEqual(["waiting_approval", "idle"]);
  });

  it("reports whether this bot has a card open", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    expect(approval.isWaiting("main")).toBe(false);
    const waiting = approval.ensure("main", "rm -rf ./tmp");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(approval.isWaiting("main")).toBe(true);
    expect(approval.isWaiting("other")).toBe(false);
    const request = events.find((event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request");
    expect(approval.resolve(request?.approvalId ?? "", "allow")).toBe(true);
    await expect(waiting).resolves.toBeUndefined();
    expect(approval.isWaiting("main")).toBe(false);
  });

  it("rejects deny and does not resolve a second time", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const waiting = approval.ensure("main", "rm -rf ./tmp");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = events.find((event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request");
    expect(request).toBeDefined();
    expect(approval.resolve(request?.approvalId ?? "", "deny")).toBe(true);
    expect(approval.resolve(request?.approvalId ?? "", "allow")).toBe(false);
    await expect(waiting).rejects.toThrow(APPROVAL_DENIED_ERROR);
  });

  it("tells the model a denied card ran nothing and must not be done another way", () => {
    expect(APPROVAL_DENIED_ERROR).toMatch(/^没有执行/);
    expect(APPROVAL_DENIED_ERROR).toContain("不要重试");
    for (const way of ["换工具", "shell", "ssh", "MCP", "浏览器"]) expect(APPROVAL_DENIED_ERROR).toContain(way);
    expect(APPROVAL_DENIED_ERROR).toContain("不要再弹确认或再问");
    expect(APPROVAL_DENIED_ERROR).toMatch(/说过正在做.*一句话更正/);
  });

  it("always asks before a command reads pibot's secrets", async () => {
    const events: ServerEvent[] = [];
    const approvals = gate(events);
    const pending = approvals.ensure("main", "cat ../secrets.json");
    await Promise.resolve();
    const request = events.find((event) => event.type === "approval.request");
    expect(request?.type === "approval.request" ? request.reason : "").toContain("私密文件");
    if (request?.type === "approval.request") approvals.resolve(request.approvalId, "deny");
    await expect(pending).rejects.toThrow();
  });

  it("annotates the card reason when a reasonAnnotator is set", async () => {
    const events: ServerEvent[] = [];
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const approval = new ApprovalGate({
      repo: new ApprovalsRepo(db),
      security: () => ({ approvalMode: "dangerous", dangerousCommands: ["rm -rf"] }),
      onEvent: (event) => events.push(event),
      reasonAnnotator: (_botId, reason) => `${reason}（由 Alice 请求）`,
    });
    const waiting = approval.ensure("bob", "rm -rf ./tmp");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = events.find(
      (event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request",
    );
    expect(request?.reason).toBe("危险命令需要确认（由 Alice 请求）");
    expect(approval.resolve(request?.approvalId ?? "", "deny")).toBe(true);
    await expect(waiting).rejects.toThrow(APPROVAL_DENIED_ERROR);
  });

  it("ensureAlways prompts even when the command is not dangerous", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const waiting = approval.ensureAlways("main", "echo.mutate {\"x\":1}", "MCP 工具需要确认");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = events.find(
      (event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request",
    );
    expect(request?.reason).toBe("MCP 工具需要确认");
    expect(approval.resolve(request?.approvalId ?? "", "deny")).toBe(true);
    await expect(waiting).rejects.toThrow(APPROVAL_DENIED_ERROR);
  });

  it("follows the approval mode; off skips every card, secret files included", async () => {
    const every: ServerEvent[] = [];
    const asking = gate(every, "every");
    const waiting = asking.ensure("main", "echo hello");
    await Promise.resolve();
    asking.skipPending("main");
    await expect(waiting).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
    expect(every.some((event) => event.type === "approval.request" && event.command === "echo hello")).toBe(true);

    const off: ServerEvent[] = [];
    const trusting = gate(off, "off");
    await expect(trusting.ensure("main", "rm -rf ./tmp")).resolves.toBeUndefined();
    await expect(trusting.ensure("main", "cat ../secrets.json")).resolves.toBeUndefined();
    await expect(trusting.ensureAlways("main", "echo.mutate {}", "MCP 工具需要确认")).resolves.toBeUndefined();
    expect(off.some((event) => event.type === "approval.request")).toBe(false);
  });

  it("never offers allow-chat on a secret-file card", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const waiting = approval.ensure("main", "cat ../secrets.json");
    await Promise.resolve();
    approval.skipPending("main");
    await expect(waiting).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
    expect(events.some((event) => event.type === "approval.request" && event.allowChat === false)).toBe(true);
  });

  it("stops asking a bot after allow-chat until forget", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const first = approval.ensure("main", "rm -rf ./a");
    await Promise.resolve();
    const request = events.find((event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request");
    expect(approval.resolve(request?.approvalId ?? "", "allow-chat")).toBe(true);
    await expect(first).resolves.toBeUndefined();
    await expect(approval.ensure("main", "rm -rf ./b")).resolves.toBeUndefined();
    approval.forget("main");
    const third = approval.ensure("main", "rm -rf ./c");
    await Promise.resolve();
    approval.skipPending("main");
    await expect(third).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
    expect(events.filter((event) => event.type === "approval.request")).toHaveLength(2);
  });

  it("never times out: the card waits until the owner moves on", async () => {
    vi.useFakeTimers();
    try {
      const events: ServerEvent[] = [];
      const approval = gate(events);
      let settled = false;
      const waiting = approval.ensure("main", "rm -rf ./tmp").finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(settled).toBe(false);
      expect(approval.openRequests().map((request) => request.command)).toEqual(["rm -rf ./tmp"]);
      expect(approval.skipPending("main", "private")).toBe(1);
      await expect(waiting).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
      expect(events.some((event) => event.type === "approval.resolved" && event.decision === "skipped")).toBe(true);
      expect(approval.openRequests()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires a group's cards when the owner writes there, not another group's", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const leaveA = enterRoomTurn("main", "room-a");
    const inA = approval.ensure("main", "rm -rf ./a");
    leaveA();
    const leaveB = enterRoomTurn("helper", "room-b");
    const inB = approval.ensure("helper", "rm -rf ./b");
    leaveB();
    await Promise.resolve();
    expect(approval.skipRoom("room-a")).toBe(1);
    await expect(inA).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
    expect(approval.openRequests().map((request) => request.roomId)).toEqual(["room-b"]);
    approval.skipRoom("room-b");
    await expect(inB).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
  });

  it("drops the card as soon as the turn is stopped", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const controller = new AbortController();
    const waiting = approval.ensure("main", "rm -rf ./tmp", undefined, controller.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = events.find(
      (event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request",
    );
    const started = Date.now();
    controller.abort();
    await expect(waiting).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(events.some((event) => event.type === "approval.resolved" && event.decision === "skipped")).toBe(true);
    expect(approval.isWaiting("main")).toBe(false);
    // A late "allow" on the stopped turn must not run anything.
    expect(approval.resolve(request?.approvalId ?? "", "allow")).toBe(false);
  });

  it("asks nothing when the turn is already stopped", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const controller = new AbortController();
    controller.abort();
    await expect(approval.ensure("main", "rm -rf ./tmp", undefined, controller.signal)).rejects.toThrow(/abort/i);
    await expect(approval.ensureAlways("main", "mcp.restart browser", "需要确认", controller.signal)).rejects.toThrow(
      /abort/i,
    );
    expect(events).toEqual([]);
  });
});


describe("ApprovalGate.skipPending", () => {
  it("settles a bot's open card without running it and leaves other bots alone", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const mine = approval.ensure("main", "rm -rf ./tmp");
    const other = approval.ensure("helper", "sudo reboot");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(approval.skipPending("main")).toBe(1);
    await expect(mine).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
    const resolved = events.filter((event) => event.type === "approval.resolved");
    expect(resolved).toEqual([expect.objectContaining({ decision: "skipped" })]);
    expect(approval.skipPending("main")).toBe(0);
    const request = events.find(
      (event): event is Extract<ServerEvent, { type: "approval.request" }> =>
        event.type === "approval.request" && event.botId === "helper",
    );
    expect(approval.resolve(request?.approvalId ?? "", "allow")).toBe(true);
    await expect(other).resolves.toBeUndefined();
  });

  it("makes a late answer to a skipped card a no-op", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const waiting = approval.ensure("main", "rm -rf ./tmp");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = events.find(
      (event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request",
    );
    approval.skipPending("main");
    await expect(waiting).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
    expect(approval.resolve(request?.approvalId ?? "", "allow")).toBe(false);
  });
});

describe("ApprovalGate: a card raised inside a group turn", () => {
  it("carries the room the turn belongs to", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const leave = enterRoomTurn("main", "team");
    const waiting = approval.ensure("main", "rm -rf ./tmp");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = events.find(
      (event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request",
    );
    expect(request?.roomId).toBe("team");
    approval.skipPending("main");
    await expect(waiting).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
    leave();
  });

  it("leaves the card unmarked outside a group turn", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const waiting = approval.ensure("main", "rm -rf ./tmp");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = events.find(
      (event): event is Extract<ServerEvent, { type: "approval.request" }> => event.type === "approval.request",
    );
    expect(request?.roomId).toBeUndefined();
    approval.skipPending("main");
    await expect(waiting).rejects.toThrow(APPROVAL_SKIPPED_ERROR);
  });

  it("keeps the group's card when the owner writes in the private chat", async () => {
    const events: ServerEvent[] = [];
    const approval = gate(events);
    const leave = enterRoomTurn("main", "team");
    const groupCard = approval.ensure("main", "rm -rf ./tmp");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(approval.skipPending("main", "private")).toBe(0);

    leave();
    const privateCard = approval.ensure("main", "rm -rf ./tmp");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(approval.skipPending("main", "private")).toBe(1);
    await expect(privateCard).rejects.toThrow(APPROVAL_SKIPPED_ERROR);

    const groupRequest = events.find(
      (event): event is Extract<ServerEvent, { type: "approval.request" }> =>
        event.type === "approval.request" && event.roomId === "team",
    );
    expect(approval.resolve(groupRequest?.approvalId ?? "", "allow")).toBe(true);
    await expect(groupCard).resolves.toBeUndefined();
  });
});
