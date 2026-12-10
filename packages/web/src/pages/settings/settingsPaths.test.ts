import { describe, expect, it } from "vitest";
import { mountedSettingsPaths } from "./settingsPaths.js";

describe("mountedSettingsPaths", () => {
  it("renders the active page in the same commit it becomes active", () => {
    expect(mountedSettingsPaths([], "/settings/general")).toEqual(["/settings/general"]);
    expect(mountedSettingsPaths(["/settings/general"], "/settings/models")).toEqual(["/settings/general", "/settings/models"]);
  });

  it("keeps pages that were warmed or opened before, in the same order", () => {
    const opened = ["/settings/general", "/settings/models"];
    expect(mountedSettingsPaths(opened, "/settings/models")).toEqual(opened);
    expect(mountedSettingsPaths(opened, "/settings/general")).toEqual(opened);
  });
});
