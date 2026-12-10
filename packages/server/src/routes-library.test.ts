import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@pibot/protocol";
import { collectLibrary, linksIn } from "./routes-library.js";

const msg = (over: Partial<ChatMessage> & Pick<ChatMessage, "id" | "createdAt">): ChatMessage => ({
  botId: "main",
  role: "user",
  text: "",
  ...over,
});

describe("linksIn", () => {
  it("strips trailing punctuation and markdown closers", () => {
    expect(linksIn("看 https://a.com/x。还有 [b](https://b.com/y), 以及 https://c.com/z).")).toEqual([
      "https://a.com/x",
      "https://b.com/y",
      "https://c.com/z",
    ]);
  });
  it("keeps balanced parentheses", () => {
    expect(linksIn("https://en.wikipedia.org/wiki/Foo_(bar)")).toEqual([
      "https://en.wikipedia.org/wiki/Foo_(bar)",
    ]);
  });
});

describe("collectLibrary", () => {
  it("lists attachments and links newest first, once per URL", () => {
    const items = collectLibrary([
      msg({ id: "a", createdAt: 1, text: "https://x.com", attachments: [{ kind: "image", url: "/api/v1/media/1.png", name: "1.png" }] }),
      msg({ id: "b", createdAt: 2, role: "assistant", text: "again https://x.com", attachments: [{ kind: "video", url: "/api/v1/media/2.mov" }] }),
    ]);
    expect(items.map((item) => [item.kind, item.url, item.messageId])).toEqual([
      ["video", "/api/v1/media/2.mov", "b"],
      ["link", "https://x.com", "b"],
      ["image", "/api/v1/media/1.png", "a"],
    ]);
    expect(items[2]).toMatchObject({ name: "1.png", createdAt: 1, role: "user" });
  });

  it("keeps what a generated picture was asked to show", () => {
    const generated = { toolCallId: "call", prompt: "林夏春装，9:16" };
    const [item] = collectLibrary([msg({ id: "a", createdAt: 1, attachments: [{ kind: "image", url: "/api/v1/media/1.png", generated }] })]);
    expect(item).toMatchObject({ prompt: "林夏春装，9:16" });
  });
});
