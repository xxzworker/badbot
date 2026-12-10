import { describe, expect, it } from "vitest";
import { createCreateBotTool } from "./create-bot.js";

function context(tool: ReturnType<typeof createCreateBotTool>): Parameters<typeof tool.execute>[4] {
  return undefined as unknown as Parameters<typeof tool.execute>[4];
}

describe("create_bot tool", () => {
  it("creates only during an owner turn and reports the persisted identity", async () => {
    const created: Array<{ id: string; name: string; persona: string }> = [];
    const tool = createCreateBotTool({
      isOwnerTurn: () => true,
      newBotId: () => "architecture",
      createBot: (input) => {
        created.push(input);
        return { id: input.id ?? "missing", name: input.name };
      },
    });

    const result = await tool.execute(
      "call-1",
      { name: " 架构研究助手 ", persona: "长期研究软件架构，整理清晰的技术结论。" },
      undefined,
      undefined,
      context(tool),
    );

    expect(created).toEqual([
      {
        id: "architecture",
        name: "架构研究助手",
        persona: "长期研究软件架构，整理清晰的技术结论。",
        capabilities: { web: true, image: true, shell: false, mcp: false, memory: true },
      },
    ]);
    expect(result.content).toEqual([{ type: "text", text: "已创建常驻助手「架构研究助手」（id: architecture）。" }]);
  });

  it("rejects bot-origin or incomplete requests without calling persistence", async () => {
    let calls = 0;
    const tool = createCreateBotTool({
      isOwnerTurn: () => false,
      createBot: () => {
        calls += 1;
        return { id: "x", name: "x" };
      },
    });

    await expect(
      tool.execute("call-1", { name: "助手", persona: "职责" }, undefined, undefined, context(tool)),
    ).rejects.toThrow("只有用户本人直接要求");
    expect(calls).toBe(0);

    const ownerTool = createCreateBotTool({ isOwnerTurn: () => true, createBot: () => ({ id: "x", name: "x" }) });
    await expect(
      ownerTool.execute("call-2", { name: " ", persona: "职责" }, undefined, undefined, context(ownerTool)),
    ).rejects.toThrow("名称不能为空");
    await expect(
      ownerTool.execute("call-3", { name: "助手", persona: " " }, undefined, undefined, context(ownerTool)),
    ).rejects.toThrow("人设和主要职责");
  });
});
