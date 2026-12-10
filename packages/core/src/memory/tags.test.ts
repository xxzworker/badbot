import { describe, expect, it } from "vitest";
import { groupMemoriesByTag, splitMemoryTag } from "@pibot/protocol";

describe("splitMemoryTag", () => {
  it("pulls a known leading tag out of the note", () => {
    expect(splitMemoryTag("[偏好] 回答尽量简短")).toEqual({ tag: "偏好", text: "回答尽量简短" });
    expect(splitMemoryTag("[人物]老王喜欢乌龙")).toEqual({ tag: "人物", text: "老王喜欢乌龙" });
  });

  it("treats untagged and unknown tags as 其他", () => {
    expect(splitMemoryTag("直接写的笔记")).toEqual({ tag: "其他", text: "直接写的笔记" });
    expect(splitMemoryTag("[杂项] 别的内容")).toEqual({ tag: "其他", text: "[杂项] 别的内容" });
  });
});

describe("groupMemoriesByTag", () => {
  it("groups in the fixed tag order and omits empty groups", () => {
    const groups = groupMemoriesByTag([
      { text: "没有标签" },
      { text: "[项目] pibot 前端" },
      { text: "[偏好] 简短" },
      { text: "[项目] m26 设置" },
    ]);
    expect(groups.map((group) => group.tag)).toEqual(["偏好", "项目", "其他"]);
    expect(groups[1]?.items).toHaveLength(2);
    expect(groups[2]?.items[0]?.text).toBe("没有标签");
  });
});
