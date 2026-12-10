import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attachment } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMessageRoomTool,
  MESSAGE_ROOM_MAX_CHARS,
  resolveMemberRoom,
} from "./message-room.js";
import { MAX_SENT_IMAGES } from "./attach-file.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): { root: string; mediaDir: string } {
  const root = mkdtempSync(join(tmpdir(), "pibot-room-images-"));
  dirs.push(root);
  const mediaDir = join(root, "media");
  writeFileSync(join(root, "chart.png"), "png-bytes");
  writeFileSync(join(root, "notes.txt"), "text");
  return { root, mediaDir };
}

const rooms = [
  { id: "team", name: "协作" },
  { id: "lounge", name: "闲聊" },
  { id: "dup-a", name: "同名" },
  { id: "dup-b", name: "同名" },
];

describe("resolveMemberRoom", () => {
  it("matches id, unique name, and rejects a duplicated name", () => {
    expect(resolveMemberRoom(rooms, "team")?.id).toBe("team");
    expect(resolveMemberRoom(rooms, "闲聊")?.id).toBe("lounge");
    expect(resolveMemberRoom(rooms, "同名")).toBeUndefined();
    expect(resolveMemberRoom(rooms, "dup-a")?.id).toBe("dup-a");
    expect(resolveMemberRoom(rooms, "")).toBeUndefined();
  });
});

describe("message_room tool", () => {
  it("tells the model to stay short, that the whole room hears it, and that an @ names who takes over", () => {
    const tool = createMessageRoomTool({ listRooms: () => rooms, post: () => undefined });
    const description = tool.description ?? "";
    // Group-chat style: one to three sentences per message, and @Name directs it at a teammate.
    // The catalog line stays the short first sentence.
    expect(description).toContain("一两句即可");
    expect(description).toContain("群里其他成员都会被叫醒");
    expect(description).toContain("要谁接手写 @名字");
    expect(description.split(/[。.\n]/)[0]).toBe("把一条消息发到你所在的群聊，可以附上最多 4 张工作区里的图片");
  });

  it("posts to the named room", async () => {
    const posted: Array<{ roomId: string; text: string }> = [];
    const tool = createMessageRoomTool({
      listRooms: () => rooms,
      post: (roomId, text) => {
        posted.push({ roomId, text });
      },
    });
    type ExecuteContext = Parameters<typeof tool.execute>[4];
    const context = undefined as unknown as ExecuteContext;
    const result = await tool.execute("c1", { room: "协作", text: "  群里见  " }, undefined, undefined, context);
    expect(result.content).toEqual([{ type: "text", text: "已发送到 协作" }]);
    expect(posted).toEqual([{ roomId: "team", text: "群里见" }]);
  });

  it("rejects empty, overlong, and unknown rooms", async () => {
    const tool = createMessageRoomTool({
      listRooms: () => rooms,
      post: () => {
        throw new Error("should not post");
      },
    });
    type ExecuteContext = Parameters<typeof tool.execute>[4];
    const context = undefined as unknown as ExecuteContext;
    await expect(tool.execute("c1", { room: "team", text: "   " }, undefined, undefined, context)).rejects.toThrow(
      "内容不能为空",
    );
    await expect(
      tool.execute("c1", { room: "team", text: "x".repeat(MESSAGE_ROOM_MAX_CHARS + 1) }, undefined, undefined, context),
    ).rejects.toThrow("太长了，请拆成几条分开发。");
    await expect(tool.execute("c1", { room: "没有", text: "hi" }, undefined, undefined, context)).rejects.toThrow(
      "找不到这个群聊",
    );
  });

  it("says so when the bot is in no rooms", async () => {
    const tool = createMessageRoomTool({
      listRooms: () => [],
      post: () => {
        throw new Error("should not post");
      },
    });
    type ExecuteContext = Parameters<typeof tool.execute>[4];
    const context = undefined as unknown as ExecuteContext;
    await expect(tool.execute("c1", { room: "team", text: "hi" }, undefined, undefined, context)).rejects.toThrow(
      "你还没有加入任何群聊",
    );
  });

  it("posts workspace images with the alt text as the name", async () => {
    const { root, mediaDir } = workspace();
    const posted: Array<{ roomId: string; text: string; attachments?: Attachment[] }> = [];
    const tool = createMessageRoomTool({
      listRooms: () => rooms,
      post: (roomId, text, attachments) => {
        posted.push({ roomId, text, ...(attachments !== undefined ? { attachments } : {}) });
      },
      media: {
        cwd: root,
        mediaDir,
        mediaUrl: (fileName) => `/media/${fileName}`,
        newId: () => "img1",
      },
    });
    type ExecuteContext = Parameters<typeof tool.execute>[4];
    const context = undefined as unknown as ExecuteContext;
    const result = await tool.execute(
      "c1",
      { room: "team", text: "", images: [{ path: "chart.png", alt: "营收图" }] },
      undefined,
      undefined,
      context,
    );
    expect(result.content).toEqual([{ type: "text", text: "已发送到 协作" }]);
    expect(posted).toEqual([
      {
        roomId: "team",
        text: "",
        attachments: [
          {
            kind: "image",
            url: "/media/img1.png",
            name: "营收图",
            mimeType: "image/png",
            size: 9,
          },
        ],
      },
    ]);
    expect(readFileSync(join(mediaDir, "img1.png"), "utf8")).toBe("png-bytes");
  });

  it("rejects non-images, too many images, and missing media access", async () => {
    const { root, mediaDir } = workspace();
    const media = {
      cwd: root,
      mediaDir,
      mediaUrl: (fileName: string) => `/media/${fileName}`,
    };
    type ExecuteContext = Parameters<ReturnType<typeof createMessageRoomTool>["execute"]>[4];
    const context = undefined as unknown as ExecuteContext;
    const tool = createMessageRoomTool({ listRooms: () => rooms, post: () => undefined, media });
    await expect(
      tool.execute("c1", { room: "team", text: "x", images: [{ path: "notes.txt" }] }, undefined, undefined, context),
    ).rejects.toThrow("不是图片");
    const many = Array.from({ length: MAX_SENT_IMAGES + 1 }, () => ({ path: "chart.png" }));
    await expect(
      tool.execute("c1", { room: "team", text: "x", images: many }, undefined, undefined, context),
    ).rejects.toThrow(`一次最多发 ${String(MAX_SENT_IMAGES)} 张图片`);
    const noMedia = createMessageRoomTool({ listRooms: () => rooms, post: () => undefined });
    await expect(
      noMedia.execute("c1", { room: "team", text: "", images: [{ path: "chart.png" }] }, undefined, undefined, context),
    ).rejects.toThrow("当前不能发工作区里的图片");
  });
});
