import { describe, expect, it } from "vitest";
import { createUpdateSelfTool, type UpdateSelfPatch, type UpdateSelfResult } from "./update-self.js";

function fakeDeps(initial: UpdateSelfResult = { name: "管家", avatar: null }) {
  const patches: UpdateSelfPatch[] = [];
  let bot = initial;
  const deps = {
    update: (patch: UpdateSelfPatch): UpdateSelfResult => {
      patches.push(patch);
      bot = { name: patch.name ?? bot.name, avatar: patch.avatar ?? bot.avatar };
      return bot;
    },
  };
  return { deps, patches, current: () => bot };
}

async function run(tool: ReturnType<typeof createUpdateSelfTool>, args: Record<string, unknown>) {
  return tool.execute("call-1", args, undefined, undefined, {} as never);
}

describe("update_self", () => {
  it("renames the bot", async () => {
    const { deps, patches } = fakeDeps();
    const result = await run(createUpdateSelfTool(deps), { name: "  小助手 " });
    expect(patches).toEqual([{ name: "小助手" }]);
    expect(result.content[0]).toMatchObject({ type: "text", text: "已改名为「小助手」" });
  });

  it("changes only the avatar", async () => {
    const { deps, patches, current } = fakeDeps();
    const result = await run(createUpdateSelfTool(deps), { avatar: "🦉" });
    expect(patches).toEqual([{ avatar: "🦉" }]);
    expect(current()).toEqual({ name: "管家", avatar: "🦉" });
    expect(result.content[0]).toMatchObject({ type: "text", text: "头像已换成 🦉" });
  });

  it("changes name and avatar in one call", async () => {
    const { deps, patches } = fakeDeps();
    const result = await run(createUpdateSelfTool(deps), { name: "阿管", avatar: "❤️" });
    expect(patches).toEqual([{ name: "阿管", avatar: "❤️" }]);
    expect(result.content[0]).toMatchObject({ type: "text", text: "已改名为「阿管」，头像换成 ❤️" });
  });

  it("rejects an empty patch and an avatar that is more than one emoji", async () => {
    const { deps, patches } = fakeDeps();
    const tool = createUpdateSelfTool(deps);
    await expect(run(tool, { name: "   " })).rejects.toThrow("请给出新名字或新头像");
    await expect(run(tool, { avatar: "🦉🦉" })).rejects.toThrow("头像只能是一个表情");
    await expect(run(tool, { avatar: "owl" })).rejects.toThrow("头像只能是一个表情");
    expect(patches).toEqual([]);
  });
});
