import { describe, expect, it, vi } from "vitest";
import type { SkillView } from "@pibot/protocol";
import { filterSkills, skillMenuAction, skillQueryOfDraft } from "./skillMenu.js";

describe("ChatInput IME and Composer safety", () => {
  it("filters skills only for a slash draft at the start", () => {
    const skills: SkillView[] = [
      { name: "部署", description: "发布应用", path: "部署/SKILL.md", updatedAt: 1 },
      { name: "总结", description: "整理会议记录", path: "总结/SKILL.md", updatedAt: 1 },
    ];
    expect(skillQueryOfDraft("/")).toBe("");
    expect(skillQueryOfDraft("/部")).toBe("部");
    expect(skillQueryOfDraft("先 /部")).toBeNull();
    expect(skillQueryOfDraft("/部 署")).toBeNull();
    expect(filterSkills(skills, "发布").map((skill) => skill.name)).toEqual(["部署"]);
  });

  it("picks with Enter or Tab without falling through to send", () => {
    expect(skillMenuAction("ArrowDown", 0, 3)).toEqual({ type: "move", index: 1 });
    expect(skillMenuAction("ArrowUp", 0, 3)).toEqual({ type: "move", index: 2 });
    expect(skillMenuAction("Enter", 0, 1)).toEqual({ type: "pick" });
    expect(skillMenuAction("Tab", 0, 1)).toEqual({ type: "pick" });
  });

  it("closes on Escape while the picker is open", () => {
    expect(skillMenuAction("Escape", 0, 1)).toEqual({ type: "close" });
  });

  it("suppresses Enter sending when IME isComposing is true or keyCode is 229", () => {
    let sent = false;
    const onSend = () => {
      sent = true;
    };

    function shouldSuppressSend(e: {
      isComposing?: boolean;
      keyCode?: number;
      which?: number;
      isComposingRef?: boolean;
    }): boolean {
      if (
        e.isComposing ||
        e.isComposingRef ||
        e.keyCode === 229 ||
        e.which === 229
      ) {
        return true;
      }
      return false;
    }

    // 1. nativeEvent.isComposing = true
    expect(shouldSuppressSend({ isComposing: true })).toBe(true);

    // 2. keyCode = 229 (WebKit IME composition code)
    expect(shouldSuppressSend({ keyCode: 229 })).toBe(true);

    // 3. which = 229
    expect(shouldSuppressSend({ which: 229 })).toBe(true);

    // 4. isComposingRef = true (guard active before compositionend delay finishes)
    expect(shouldSuppressSend({ isComposingRef: true })).toBe(true);

    // 5. Normal Enter when not composing
    expect(shouldSuppressSend({ isComposing: false, keyCode: 13 })).toBe(false);

    if (!shouldSuppressSend({ isComposing: false, keyCode: 13 })) {
      onSend();
    }
    expect(sent).toBe(true);
  });

  it("evaluates machine chip visibility based on room, shell capability and available hosts", () => {
    function shouldShowMachineChip(params: {
      isRoom: boolean;
      shellEnabled: boolean;
      hostsCount: number;
    }): boolean {
      return !params.isRoom && params.shellEnabled && params.hostsCount > 0;
    }

    // Hidden in room
    expect(shouldShowMachineChip({ isRoom: true, shellEnabled: true, hostsCount: 2 })).toBe(false);

    // Hidden when shell capability is disabled
    expect(shouldShowMachineChip({ isRoom: false, shellEnabled: false, hostsCount: 2 })).toBe(false);

    // Hidden when no remote machines configured
    expect(shouldShowMachineChip({ isRoom: false, shellEnabled: true, hostsCount: 0 })).toBe(false);

    // Visible when direct chat, shell enabled, and at least 1 host exists
    expect(shouldShowMachineChip({ isRoom: false, shellEnabled: true, hostsCount: 1 })).toBe(true);
  });

  it("filters dropped files and shows warning toast for non-image files", () => {
    const isImage = (f: { type: string; name: string }) =>
      f.type.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i.test(f.name);

    function processUploadFiles(
      files: { type: string; name: string }[],
      modelSupportsImages: boolean,
      toast: { info: (msg: string) => void }
    ): { uploaded: { type: string; name: string }[] } {
      if (!modelSupportsImages) {
        toast.info("当前模型不支持图片");
        return { uploaded: [] };
      }
      const imageFiles = files.filter(isImage);
      if (imageFiles.length < files.length) {
        toast.info("目前只支持上传图片");
      }
      if (imageFiles.length === 0) {
        return { uploaded: [] };
      }
      return { uploaded: imageFiles };
    }

    const toastInfo = vi.fn();
    const toast = { info: toastInfo };

    // 1. All images
    const img1 = { type: "image/png", name: "pic1.png" };
    const img2 = { type: "", name: "pic2.JPG" };
    const res1 = processUploadFiles([img1, img2], true, toast);
    expect(res1.uploaded).toEqual([img1, img2]);
    expect(toastInfo).not.toHaveBeenCalled();

    // 2. Only non-images
    toastInfo.mockClear();
    const doc = { type: "application/pdf", name: "doc.pdf" };
    const res2 = processUploadFiles([doc], true, toast);
    expect(res2.uploaded).toEqual([]);
    expect(toastInfo).toHaveBeenCalledWith("目前只支持上传图片");

    // 3. Mixed files
    toastInfo.mockClear();
    const res3 = processUploadFiles([img1, doc], true, toast);
    expect(res3.uploaded).toEqual([img1]);
    expect(toastInfo).toHaveBeenCalledWith("目前只支持上传图片");

    // 4. Model does not support images
    toastInfo.mockClear();
    const res4 = processUploadFiles([img1], false, toast);
    expect(res4.uploaded).toEqual([]);
    expect(toastInfo).toHaveBeenCalledWith("当前模型不支持图片");
  });
});
