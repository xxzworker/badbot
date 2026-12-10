import { describe, expect, it } from "vitest";
import { splitBubbles } from "./bubbles.js";

describe("splitBubbles", () => {
  it("returns an empty array for empty or whitespace-only text", () => {
    expect(splitBubbles("")).toEqual([]);
    expect(splitBubbles("   \n\n \t\n")).toEqual([]);
  });

  it("keeps text without a blank line as a single chunk, byte for byte", () => {
    expect(splitBubbles("你好，今天顺利吗？")).toEqual(["你好，今天顺利吗？"]);
    expect(splitBubbles("第一行\n第二行")).toEqual(["第一行\n第二行"]);
    expect(splitBubbles("  留白  ")).toEqual(["  留白  "]);
  });

  it("splits paragraphs on blank lines", () => {
    expect(splitBubbles("第一段\n\n第二段\n\n第三段")).toEqual([
      "第一段",
      "第二段",
      "第三段",
    ]);
  });

  it("treats a blank line with spaces as a separator and drops extra blanks", () => {
    expect(splitBubbles("甲\n  \n乙\n\n\n\n丙\n\n")).toEqual(["甲", "乙", "丙"]);
  });

  it("handles CRLF line endings", () => {
    expect(splitBubbles("第一段\r\n\r\n第二段")).toEqual(["第一段", "第二段"]);
    expect(splitBubbles("```js\r\nconst a = 1;\r\n\r\nconst b = 2;\r\n```")).toEqual([
      "```js\nconst a = 1;\n\nconst b = 2;\n```",
    ]);
  });

  it("keeps a fenced code block whole, including blank lines inside", () => {
    expect(splitBubbles("先跑这段：\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n跑完告诉我")).toEqual([
      "先跑这段：",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
      "跑完告诉我",
    ]);
  });

  it("treats a tilde fence the same way", () => {
    expect(splitBubbles("说明\n\n~~~\n第一段\n\n第二段\n~~~\n\n结束")).toEqual([
      "说明",
      "~~~\n第一段\n\n第二段\n~~~",
      "结束",
    ]);
  });

  it("lets an unclosed fence swallow the rest", () => {
    expect(splitBubbles("开头\n\n```js\nconst a = 1;\n\nconst b = 2;")).toEqual([
      "开头",
      "```js\nconst a = 1;\n\nconst b = 2;",
    ]);
  });

  it("merges a loose list into one chunk", () => {
    expect(splitBubbles("- 一\n\n- 二\n\n- 三")).toEqual(["- 一\n- 二\n- 三"]);
    expect(splitBubbles("1. 一\n\n2. 二")).toEqual(["1. 一\n2. 二"]);
  });

  it("keeps a fence under a list item inside that item, indentation and all", () => {
    const text = "1. 先装依赖：\n   ```bash\n   pnpm install\n   ```\n2. 再改配置";
    expect(splitBubbles(text)).toEqual([text]);
  });

  it("does not cut a deeply indented fence at a blank line inside it", () => {
    const text = "1. 再改配置：\n\n    ```json\n    {\n      \"port\": 8080,\n\n      \"host\": \"0.0.0.0\"\n    }\n    ```\n\n2. 最后重启";
    const chunks = splitBubbles(text);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain('    ```json\n    {\n      "port": 8080,\n\n      "host": "0.0.0.0"\n    }\n    ```');
    expect(chunks[0]).toMatch(/\n2\. 最后重启$/);
  });

  it("does not merge lists separated by a paragraph", () => {
    expect(splitBubbles("- 一\n\n中间一句\n\n- 二")).toEqual(["- 一", "中间一句", "- 二"]);
  });

  it("keeps a table and a blockquote whole", () => {
    expect(splitBubbles("看表：\n\n| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 2 |\n\n> 引用一行\n> 引用两行")).toEqual([
      "看表：",
      "| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 2 |",
      "> 引用一行\n> 引用两行",
    ]);
  });

  it("keeps a quoted blank line inside a blockquote", () => {
    expect(splitBubbles("> 第一行\n>\n> 第三行\n\n之后")).toEqual([
      "> 第一行\n>\n> 第三行",
      "之后",
    ]);
  });

  it("trims each chunk", () => {
    expect(splitBubbles("  甲  \n\n  乙  ")).toEqual(["甲", "乙"]);
  });
});