// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { FeedbackProvider } from "../../ui/index.js";
import { ProfileSettingsPage } from "./ProfileSettingsPage.js";

const { authMock } = vi.hoisted(() => ({
  authMock: {
    profile: {
      displayName: "老陈",
      avatar: "☕",
      createdAt: 1729000000000,
      passwordless: undefined,
      preferences: {
        theme: "system",
        enterToSend: true,
        notifyOnProactive: true,
        showSilentTurns: false,
        mutedBots: [],
      },
    },
    updateProfile: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock("../../auth/AuthContext.js", () => ({
  useAuth: () => authMock,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  authMock.profile = {
    displayName: "老陈",
    avatar: "☕",
    createdAt: 1729000000000,
    passwordless: undefined,
    preferences: {
      theme: "system",
      enterToSend: true,
      notifyOnProactive: true,
      showSilentTurns: false,
      mutedBots: [],
    },
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(): Promise<void> {
  await act(async () => {
    root.render(
      <FeedbackProvider>
        <ProfileSettingsPage />
      </FeedbackProvider>,
    );
  });
}

describe("ProfileSettingsPage", () => {
  it("keeps profile drafts when another settings page updates preferences", async () => {
    await mount();
    const input = container.querySelector<HTMLInputElement>("#profile-display-name")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "未保存的昵称");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    authMock.profile = { ...authMock.profile, preferences: { ...authMock.profile.preferences, enterToSend: false } };
    await mount();
    expect(input.value).toBe("未保存的昵称");
  });

  it("renders profile card with name, badge, and metadata", async () => {
    await mount();
    expect(container.textContent).toContain("老陈");
    expect(container.textContent).toContain("管理员");
    expect(container.textContent).toContain("加入于");
    expect(container.textContent).toContain("恢复首字母");
  });

  it("handles resetting to initial text avatar", async () => {
    await mount();
    const clearBtn = container.querySelector(".settings-profile-card__action button") as HTMLButtonElement | null;
    expect(clearBtn).not.toBeNull();
    await act(async () => {
      clearBtn?.click();
    });
    // Now avatar is null, initial text button is selected
    const initialAvatarBtn = container.querySelector(".settings-avatar-option--initial") as HTMLButtonElement;
    expect(initialAvatarBtn.getAttribute("aria-pressed")).toBe("true");
    // Clear button on card disappears when avatar is null
    expect(container.querySelector(".settings-profile-card__action")).toBeNull();
  });

  it("disables save button when not dirty, enables and submits when modified", async () => {
    await mount();
    const saveBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.textContent).toBe("已是最新");

    const input = container.querySelector("#profile-display-name") as HTMLInputElement;
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      nativeSetter?.call(input, "新昵称");
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(saveBtn.disabled).toBe(false);
    expect(saveBtn.textContent).toBe("保存资料");

    const form = container.querySelector("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(authMock.updateProfile).toHaveBeenCalledWith({
      displayName: "新昵称",
      avatar: "☕",
    });
  });

  it("allows setting a custom emoji as avatar", async () => {
    await mount();
    const customInput = container.querySelector(".settings-avatar-custom-input") as HTMLInputElement;
    expect(customInput).not.toBeNull();

    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      nativeSetter?.call(customInput, "🌟");
      customInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(container.querySelector(".settings-avatar-custom-current")?.textContent).toContain("🌟");
  });
});
