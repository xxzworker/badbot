import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { HostView } from "@pibot/protocol";
import { MachinesSection, profileParts } from "./MachinesSection.js";

describe("MachinesSection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the public key out of the page and shows a one-line empty state", () => {
    const pubKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKey pibot";

    const html = renderToStaticMarkup(
      <MachinesSection
        initialHosts={[]}
        initialPublicKey={pubKey}
        initialLoading={false}
      />
    );

    // The key and setup command live in the add dialog, which is closed here.
    expect(html).not.toContain("ssh-ed25519");
    expect(html).toContain("还没有远程电脑");
    expect(html).toContain("添加电脑");
  });

  it("renders host cards markup when hosts exist", () => {
    const mockHost: HostView = {
      id: "aliyun",
      name: "阿里云服务器",
      host: "1.2.3.4",
      port: 22,
      user: "root",
      dir: "/home/dev",
      hasOwnKey: false,
      status: "ok",
      fingerprint: "SHA256:abc123456",
    };

    const html = renderToStaticMarkup(
      <MachinesSection
        initialHosts={[mockHost]}
        initialPublicKey="ssh-key-123"
        initialLoading={false}
      />
    );

    expect(html).toContain("远程电脑");
    expect(html).toContain("阿里云服务器");
    expect(html).toContain("root@1.2.3.4:22");
    expect(html).toContain("工作目录: /home/dev");
    expect(html).toContain("指纹: SHA256:abc123456");
    expect(html).toContain("测试连接");
    expect(html).toContain("编辑");
    expect(html).toContain("删除");
  });

  it("says what the machine is and whether its coding agents can be used, and a full disk only when full", () => {
    const profile = { os: "macOS 26.5", arch: "arm64", gpu: "Apple M4", tools: ["git", "node"], claude: true, codex: false, freeBytes: 120 * 1024 ** 3 };
    expect(profileParts(profile)).toEqual(["macOS 26.5", "Apple M4", "Claude Code 已登录", "Codex 未登录"]);
    expect(profileParts({ os: "Ubuntu 24.04", arch: "x86_64", tools: [], freeBytes: 3 * 1024 ** 3 })).toEqual(["Ubuntu 24.04", "磁盘只剩 3 GB"]);
  });

  it("names the machine a host is reached through", () => {
    const jump: HostView = { id: "jump", name: "跳板机", host: "1.2.3.4", port: 22, user: "root", dir: "/root", hasOwnKey: false, status: "ok" };
    const inner: HostView = { ...jump, id: "inner", name: "内网机", host: "10.0.0.5", via: "jump" };
    const html = renderToStaticMarkup(<MachinesSection initialHosts={[jump, inner]} initialPublicKey="k" initialLoading={false} />);
    expect(html).toContain("经由 跳板机");
  });
});

