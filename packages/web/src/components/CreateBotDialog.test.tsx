// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ create: vi.fn(), navigate: vi.fn(), success: vi.fn() }));
vi.mock("../api/index.js", () => ({ api: { createBot: mocks.create } }));
vi.mock("../router/index.js", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("../ui/index.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../ui/index.js")>(),
  useToast: () => ({ success: mocks.success }),
}));
import { CreateBotDialog, newBotAvatar } from "./CreateBotDialog.js";
import { mascotColor, mascotOf } from "./BotAvatar.js";
import { ROUTES } from "../router/routes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onCreated = vi.fn();
const initialAvatar = newBotAvatar([]);
const bots = [{ id: "existing", name: "已有助手", avatar: initialAvatar }];

beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

async function render(existingBots: typeof bots, existingBotsReady: boolean): Promise<void> {
  await act(async () => root.render(<CreateBotDialog open onClose={onClose} onCreated={onCreated}
    existingIds={existingBots.map((bot) => bot.id)} existingBots={existingBots} existingBotsReady={existingBotsReady} />));
}
function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((node) => node.getAttribute("aria-label") === label || node.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
async function click(label: string): Promise<void> {
  await act(async () => button(label).click());
}

describe("CreateBotDialog", () => {
  it("disables creation until the bot list is ready", async () => {
    await render([], false);
    expect(button("创建助手").disabled).toBe(true);
    await render(bots, true);
    expect(button("创建助手").disabled).toBe(false);
  });

  it("reseeds the untouched avatar when the bot list arrives", async () => {
    await render([], false);
    await render(bots, true);
    mocks.create.mockResolvedValue({ id: "new-bot" });
    await click("创建助手");
    const sent = (mocks.create.mock.calls[0]?.[0] as { avatar: string }).avatar;
    expect(mascotOf(sent)).not.toBe(mascotOf(initialAvatar));
    expect(mascotColor(sent)).not.toBe(mascotColor(initialAvatar));
  });

  it("shows shape and color picks on the form", async () => {
    await render([], true);
    expect(button("星空蔚蓝")).toBeTruthy();
    expect([...document.querySelectorAll("button")].some((node) => (node.getAttribute("aria-label") ?? "").startsWith("选择头像"))).toBe(true);
    expect(document.querySelector(".create-bot-dialog__preview")).not.toBeNull();
  });

  it("preserves a manually edited avatar when the bot list arrives", async () => {
    await render([], false);
    await click("星空蔚蓝");
    await render(bots, true);
    mocks.create.mockResolvedValue({ id: "new-bot" });
    await click("创建助手");
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ avatar: expect.stringMatching(/:#2563eb$/) }));
  });

  it("notifies the caller with the created bot before navigating to its chat", async () => {
    const created = { id: "new-bot", name: "新助手" };
    mocks.create.mockResolvedValue(created);
    await render([], true);
    await click("创建助手");
    expect(onCreated).toHaveBeenCalledExactlyOnceWith(created);
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(ROUTES.chat(created.id));
    expect(onCreated.mock.invocationCallOrder[0]).toBeLessThan(mocks.navigate.mock.invocationCallOrder[0]!);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
