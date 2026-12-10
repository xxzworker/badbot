// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { loadDraftAttachments, saveDraftAttachments } from "./drafts.js";
import type { Attachment } from "@pibot/protocol";

function image(name: string): Attachment {
  return { kind: "image", url: `/media/${name}` };
}

describe("draft attachments", () => {
  it("round-trips attachments under the conversation key", () => {
    saveDraftAttachments("bot:butler", [image("a.png")]);
    saveDraftAttachments("room:weekend", [{ kind: "file", url: "/media/b.pdf", name: "报告.pdf", size: 1024 }]);

    expect(loadDraftAttachments("bot:butler")).toEqual([image("a.png")]);
    expect(loadDraftAttachments("room:weekend")).toEqual([
      { kind: "file", url: "/media/b.pdf", name: "报告.pdf", size: 1024 },
    ]);
    // A direct chat and a room that share an id must not share a draft.
    expect(loadDraftAttachments("bot:weekend")).toEqual([]);
  });

  it("forgets the draft when the last attachment goes away", () => {
    saveDraftAttachments("bot:butler", [image("a.png")]);
    saveDraftAttachments("bot:butler", []);
    expect(localStorage.getItem("pibot_draft_attachments_butler")).toBeNull();
    expect(loadDraftAttachments("bot:butler")).toEqual([]);
  });

  it("ignores entries a chip cannot render instead of failing the whole draft", () => {
    localStorage.setItem(
      "pibot_draft_attachments_butler",
      JSON.stringify([
        image("a.png"),
        { kind: "image", url: "javascript:alert(1)" },
        { kind: "video" },
        { kind: "sticker", url: "/media/x.webp" },
        null,
        "string",
      ]),
    );
    expect(loadDraftAttachments("bot:butler")).toEqual([image("a.png")]);
  });

  it("treats unreadable storage as an empty draft", () => {
    localStorage.setItem("pibot_draft_attachments_butler", "{not json");
    expect(loadDraftAttachments("bot:butler")).toEqual([]);
    localStorage.setItem("pibot_draft_attachments_butler", JSON.stringify({ url: "/media/a.png" }));
    expect(loadDraftAttachments("bot:butler")).toEqual([]);
  });
});
