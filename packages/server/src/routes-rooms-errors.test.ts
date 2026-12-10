import { describe, expect, it } from "vitest";
import { roomFailure } from "./routes-rooms.js";

describe("room failure responses", () => {
  it.each([
    new Error("private path /srv/data/secret"),
    Object.assign(new Error("SQL detail /srv/data/secret"), { code: "ERR_SQLITE_ERROR" }),
  ])("hides unexpected room failures", (error) => {
    expect(roomFailure(error)).toEqual({ code: "internal", message: "服务器内部错误" });
  });

  it("preserves actionable room errors", () => {
    expect(roomFailure(Object.assign(new Error("群聊不存在"), { code: "not_found" })))
      .toEqual({ code: "not_found", message: "群聊不存在" });
  });
});
