import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AskUserCard } from "./AskUserCard.js";
import type { AskItem } from "../types.js";

describe("AskUserCard", () => {
  const pending: AskItem = {
    askId: "ask-1",
    botId: "bot-1",
    question: "用哪个模型？",
    options: ["快的", "强的"],
  };

  it("renders the question and one lettered button per option", () => {
    const html = renderToStaticMarkup(<AskUserCard item={pending} onRespond={vi.fn()} />);
    expect(html).toContain("用哪个模型？");
    expect(html).toContain("快的");
    expect(html).toContain("强的");
    expect(html).toContain(">A</span>");
    expect(html).toContain(">B</span>");
    expect(html).not.toContain("或自己写");
  });

});
