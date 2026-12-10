// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { RouterProvider } from "../router/index.js";
import type { SkillView } from "@pibot/protocol";

const skills: SkillView[] = [
  { name: "nas-backup", description: "备份 NAS", path: "nas-backup/SKILL.md", updatedAt: 0 },
  { name: "weekly-report", description: "写周报", path: "weekly-report/SKILL.md", updatedAt: 0 },
];

const { getSkills, getSkill, deleteSkill } = vi.hoisted(() => ({
  getSkills: vi.fn(),
  getSkill: vi.fn(),
  deleteSkill: vi.fn(),
}));

vi.mock("../api/index.js", () => ({
  api: { getSkills, getSkill, deleteSkill },
}));

import { SkillsSection, skillFromHash } from "./SkillsSection.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const scrollIntoView = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  getSkills.mockReset();
  getSkills.mockResolvedValue({ skills });
  getSkill.mockReset();
  getSkill.mockResolvedValue({
    name: "nas-backup",
    description: "备份 NAS",
    path: "nas-backup/SKILL.md",
    updatedAt: 0,
    body: "---\nname: nas-backup\ndescription: 备份 NAS\n---\n\n# 备份 NAS\n\n先 rsync，再校验。",
  });
  deleteSkill.mockReset();
  deleteSkill.mockResolvedValue(undefined);
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function mount(entry: string): Promise<void> {
  window.history.replaceState(null, "", entry);
  await act(async () => {
    root.render(
      <RouterProvider>
        <SkillsSection />
      </RouterProvider>,
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
}

describe("SkillsSection", () => {
  it("gives every skill row an anchor id", async () => {
    await mount("/settings/memory");
    expect(container.querySelector("#skill-nas-backup")).not.toBeNull();
    expect(container.querySelector("#skill-weekly-report")).not.toBeNull();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("scrolls to and briefly highlights the row the hash names", async () => {
    await mount("/settings/memory#skill-weekly-report");
    const row = container.querySelector("#skill-weekly-report");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(row);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    expect(row?.classList.contains("is-highlighted")).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(row?.classList.contains("is-highlighted")).toBe(false);
  });

  it("follows a hash change while already on the page", async () => {
    await mount("/settings/memory");
    await act(async () => {
      window.location.hash = "#skill-nas-backup";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(scrollIntoView.mock.contexts[0]).toBe(container.querySelector("#skill-nas-backup"));
  });

  it("just opens the page for an unknown skill", async () => {
    await mount("/settings/memory#skill-missing");
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(container.querySelector(".is-highlighted")).toBeNull();
  });

  it("refreshes the shared catalog and shows a newly discovered skill", async () => {
    await mount("/settings/memory");
    getSkills.mockResolvedValue({
      skills: [...skills, { name: "nested-runbook", description: "带参考资料", path: "nested-runbook/SKILL.md", updatedAt: 1 }],
    });

    const refresh = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "刷新");
    expect(refresh).not.toBeUndefined();
    await act(async () => {
      refresh?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(container.querySelector("#skill-nested-runbook")).not.toBeNull();
    expect(getSkills).toHaveBeenCalledTimes(2);
  });

  it("opens a row to read the SKILL.md without the frontmatter", async () => {
    await mount("/settings/memory");
    const toggle = container.querySelector<HTMLButtonElement>("[aria-label='查看技能 nas-backup']");
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(getSkill).toHaveBeenCalledWith("nas-backup");
    const body = container.querySelector(".settings-skill-body");
    expect(body?.textContent).toContain("先 rsync，再校验。");
    expect(body?.textContent).not.toContain("name: nas-backup");
  });

  it("keeps a failed refresh honest instead of showing an empty catalog", async () => {
    getSkills.mockRejectedValue(new Error("技能服务不可用"));
    await mount("/settings/memory");

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("技能服务不可用");
    expect(container.textContent).not.toContain("还没有技能");
  });
});

describe("skillFromHash", () => {
  it("reads the skill name and ignores other hashes", () => {
    expect(skillFromHash("#skill-nas-backup")).toBe("nas-backup");
    expect(skillFromHash("#skill-%E5%A4%87%E4%BB%BD")).toBe("备份");
    expect(skillFromHash("#skill-")).toBeNull();
    expect(skillFromHash("#webhook")).toBeNull();
    expect(skillFromHash("#skill-%E0")).toBeNull();
  });
});

it("does not replace the current skill body with another skill's late error", async () => {
  let rejectFirst: (error: Error) => void = () => { throw new Error("no request"); };
  getSkill.mockImplementationOnce(() => new Promise<unknown>((_resolve, reject) => { rejectFirst = reject; }));
  getSkill.mockResolvedValueOnce({ body: "第二个技能内容" });
  await mount("/settings/memory");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看技能 nas-backup"]')!.click());
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看技能 weekly-report"]')!.click());
  expect(container.textContent).toContain("第二个技能内容");
  await act(async () => rejectFirst(new Error("第一个技能读取失败")));
  expect(container.textContent).toContain("第二个技能内容");
  expect(container.textContent).not.toContain("第一个技能读取失败");
});
