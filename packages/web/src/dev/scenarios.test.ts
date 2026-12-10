import { describe, expect, it } from "vitest";
import { getScenarioInitialState, SAMPLE_SVG } from "./scenarios.js";

describe("getScenarioInitialState", () => {
  it("returns initialChatState when scenario is null or empty", () => {
    const resNull = getScenarioInitialState(null);
    expect(resNull.scenarioName).toBeNull();
    expect(resNull.state.bots).toEqual([]);
    expect(resNull.state.connection).toBe("connecting");

    const resEmpty = getScenarioInitialState("");
    expect(resEmpty.scenarioName).toBeNull();
    expect(resEmpty.state.bots).toEqual([]);
  });

  it("returns initialChatState for unrecognized scenario", () => {
    const res = getScenarioInitialState("unknown_foo");
    expect(res.scenarioName).toBeNull();
    expect(res.state.bots).toEqual([]);
  });

  it("seeds 'empty' scenario correctly", () => {
    const res = getScenarioInitialState("empty");
    expect(res.scenarioName).toBe("empty");
    expect(res.state.connection).toBe("connected");
    expect(res.state.activeBotId).toBe("bot-guanjia");
    expect(res.state.bots).toHaveLength(2);
    expect(res.state.bots[0]!.name).toBe("管家 Bot");
    expect(res.state.conversations["bot:bot-guanjia"]?.historyLoaded).toBe(true);
    expect(res.state.conversations["bot:bot-guanjia"]?.messages).toEqual([]);
  });

  it("seeds 'streaming' scenario with running bot and in-progress stream", () => {
    const res = getScenarioInitialState("streaming");
    expect(res.scenarioName).toBe("streaming");
    expect(res.state.bots[0]!.state).toBe("running");
    const conv = res.state.conversations["bot:bot-guanjia"]!;
    expect(conv.streamingMessageId).toBe("msg-stream-1");

    const msgs = conv.messages;
    expect(msgs).toHaveLength(2);
    expect(msgs[0]!.role).toBe("user");
    expect(msgs[1]!.role).toBe("assistant");
    expect(msgs[1]!.id).toBe("msg-stream-1");

    const tools = conv.tools;
    expect(tools["tool-read"]?.status).toBe("running");

    const jobs = res.state.jobs["bot-guanjia"]!;
    expect(jobs["job-shell-1"]?.status).toBe("running");
  });

  it("seeds 'tools-folded' with 5 tools and image attachment", () => {
    const res = getScenarioInitialState("tools-folded");
    expect(res.scenarioName).toBe("tools-folded");
    expect(res.state.showSilentHistory["bot-guanjia"]).toBe(false);

    const conv = res.state.conversations["bot:bot-guanjia"]!;
    const msgs = conv.messages;
    expect(msgs[1]!.attachments).toBeDefined();
    expect(msgs[1]!.attachments![0]?.url).toBe(SAMPLE_SVG);

    const tools = conv.tools;
    expect(Object.keys(tools)).toHaveLength(6);
    expect(tools["tool-read"]?.status).toBe("ok");
    expect(tools["tool-bash"]?.status).toBe("ok");
    expect(tools["tool-grep"]?.status).toBe("ok");
    expect(tools["tool-edit"]?.class).toBe("deliverable");
    expect(tools["tool-write"]?.class).toBe("deliverable");
    expect(tools["tool-img"]?.class).toBe("card");
  });

  it("seeds 'tools-expanded' preserving scenarioName", () => {
    const res = getScenarioInitialState("tools-expanded");
    expect(res.scenarioName).toBe("tools-expanded");
    expect(res.state.showSilentHistory["bot-guanjia"]).toBe(false);
  });

  it("seeds 'silent-turn' with showSilentHistory=true and 3 history entries", () => {
    const res = getScenarioInitialState("silent-turn");
    expect(res.scenarioName).toBe("silent-turn");
    expect(res.state.showSilentHistory["bot-guanjia"]).toBe(true);
    expect(res.state.silentTurns["bot-guanjia"]).toHaveLength(3);
  });

  it("seeds 'approval' with waiting_approval state and pending approval command", () => {
    const res = getScenarioInitialState("approval");
    expect(res.scenarioName).toBe("approval");
    expect(res.state.bots[0]!.state).toBe("waiting_approval");

    const appr = res.state.approvals["appr-1"]!;
    expect(appr).toBeDefined();
    expect(appr.botId).toBe("bot-guanjia");
    expect(appr.command).toContain("rm -rf");
  });

  it("seeds 'cards' with an approval, an ask_user choice and a secret input together", () => {
    const res = getScenarioInitialState("cards");
    expect(Object.keys(res.state.approvals)).toEqual(["appr-1"]);
    expect(res.state.asks["ask-1"]?.options).toHaveLength(3);
    expect(res.state.secretRequests["secret-1"]?.keyName).toBe("GITHUB_TOKEN");
  });

  it("seeds 'showcase' as a morning: last-night request, 08:00 report, follow-up", () => {
    const res = getScenarioInitialState("showcase");
    const messages = res.state.conversations["bot:butler"]!.messages;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "assistant", "user", "assistant"]);
    expect(new Date(messages[2]!.createdAt).getHours()).toBe(8);
    expect(messages[2]!.origin).toBe("wakeup");
    expect(res.state.rooms.map((room) => room.name)).toEqual(["周末出游"]);
  });

  it("seeds 'bot-thread' with origin-bot messages for the collapsed thread", () => {
    const res = getScenarioInitialState("bot-thread");
    expect(res.scenarioName).toBe("bot-thread");
    const conv = res.state.conversations["bot:bot-guanjia"]!;
    expect(conv.messages.some((message) => message.id.startsWith("ask-out:"))).toBe(true);
    expect(conv.messages.some((message) => message.origin === "bot")).toBe(true);
  });

  it("seeds '300-messages' with 300 messages", () => {
    const res = getScenarioInitialState("300-messages");
    expect(res.scenarioName).toBe("300-messages");
    const conv = res.state.conversations["bot:bot-guanjia"]!;
    expect(conv.messages).toHaveLength(300);
    expect(conv.messages[0]!.id).toBe("msg-1");
    expect(conv.messages[299]!.id).toBe("msg-300");
  });

  it("seeds 'file-cards' with image, PDF, markdown, code, text logs, and unsupported files", () => {
    const res = getScenarioInitialState("file-cards");
    expect(res.scenarioName).toBe("file-cards");
    const msg = res.state.conversations["bot:bot-guanjia"]!.messages.find((m) => m.id === "file-a");
    expect(msg).toBeDefined();
    const names = msg!.attachments!.map((a) => a.name);
    expect(names).toEqual([
      "架构示意图.svg",
      "architecture-review.pdf",
      "release-notes.md",
      "worker.ts",
      "deploy.log",
      "compression-worker-rollout-2026-11-14T08-00-00Z-registry.example.com-pibot.log",
      "project-spec.docx",
      "release-bundle.zip",
    ]);
    const pdfAtt = msg!.attachments!.find((a) => a.name === "architecture-review.pdf")!;
    expect(pdfAtt.url.startsWith("data:application/pdf;base64,")).toBe(true);
    const decodedPdf = atob(pdfAtt.url.slice("data:application/pdf;base64,".length));
    expect(decodedPdf).toContain("%PDF-1.4");
    expect(decodedPdf).toContain("PiBot File Preview Architecture Review");
  });
});
