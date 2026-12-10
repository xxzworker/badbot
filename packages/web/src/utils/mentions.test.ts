import { describe, expect, it } from "vitest";
import { highlightMentions } from "./mentions.js";

const NAMES = ["管家", "研究员", "运维"];

describe("highlightMentions", () => {
  it("wraps a known member name and the broadcast handle", () => {
    expect(highlightMentions("<p>@管家 看一下</p>", NAMES)).toBe(
      '<p><span class="mention">@管家</span> 看一下</p>'
    );
    // 「所有人」 is not a member but every group understands it.
    expect(highlightMentions("<p>@所有人 帮我看看</p>", NAMES)).toBe(
      '<p><span class="mention">@所有人</span> 帮我看看</p>'
    );
  });

  it("keeps unknown handles and bare @ as plain text", () => {
    expect(highlightMentions("<p>@someone hi</p>", NAMES)).toBe("<p>@someone hi</p>");
    expect(highlightMentions("<p>2 @ 3</p>", NAMES)).toBe("<p>2 @ 3</p>");
  });

  it("does not treat an email address as a mention", () => {
    expect(highlightMentions("<p>ops@运维.example</p>", ["运维"])).toBe("<p>ops@运维.example</p>");
  });

  it("prefers the longest matching name", () => {
    expect(highlightMentions("<p>@所有人</p>", ["所有", "所有人"])).toBe(
      '<p><span class="mention">@所有人</span></p>'
    );
  });

  it("leaves code blocks, inline code and links alone", () => {
    const html =
      '<div class="code-block"><pre><code class="language-bash">echo @所有人</code></pre></div>' +
      "<p>用 <code>@管家</code> 引用</p>" +
      '<p><a href="https://x.test/@管家">@管家</a> 的主页</p>';
    expect(highlightMentions(html, NAMES)).toBe(html);
  });

  it("still highlights the text after a code block", () => {
    const html = "<pre><code>@管家</code></pre><p>@管家 收到</p>";
    expect(highlightMentions(html, NAMES)).toBe(
      '<pre><code>@管家</code></pre><p><span class="mention">@管家</span> 收到</p>'
    );
  });

  it("highlights every occurrence and handles names with HTML characters", () => {
    expect(highlightMentions("<p>@运维 @运维</p>", NAMES)).toBe(
      '<p><span class="mention">@运维</span> <span class="mention">@运维</span></p>'
    );
    // The markdown renderer escapes the name, so the matcher has to look for the escaped form.
    expect(highlightMentions("<p>@A&amp;B hi</p>", ["A&B"])).toBe(
      '<p><span class="mention">@A&amp;B</span> hi</p>'
    );
  });

  it("returns the html untouched when there is nobody to match", () => {
    const html = "<p>@所有人 帮我看看</p>";
    expect(highlightMentions(html, [])).toBe(html);
    expect(highlightMentions(html, ["  "])).toBe(html);
    expect(highlightMentions("<p>没有提到谁</p>", NAMES)).toBe("<p>没有提到谁</p>");
  });
});
