// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { dropLift, landOwnMessage, liftFromComposer } from "./sendFlight.js";

function ownRow(): HTMLElement {
  const row = document.createElement("div");
  row.className = "message-row is-user";
  row.innerHTML = '<div class="user-message-container"><div class="user-bubble"><div class="user-bubble-text">你好</div></div></div>';
  document.body.append(row);
  return row;
}

afterEach(() => {
  dropLift();
  document.body.innerHTML = "";
});

describe("send flight", () => {
  it("lifts nothing and hides nothing when the browser cannot animate", () => {
    const field = document.createElement("textarea");
    field.value = "你好";
    document.body.append(field);
    liftFromComposer(field, "你好");
    expect(document.querySelector(".send-flight")).toBeNull();
    const row = ownRow();
    landOwnMessage(row, "你好");
    expect(row.querySelector<HTMLElement>(".user-message-container")!.style.visibility).toBe("");
  });

  it("leaves a bubble alone when nothing was lifted for it", () => {
    const row = ownRow();
    landOwnMessage(row, "别的");
    expect(row.querySelector<HTMLElement>(".user-message-container")!.style.visibility).toBe("");
  });
});
