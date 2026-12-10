import { describe, expect, it } from "vitest";
import { InstanceLockError } from "./runtime/instance-lock.js";
import { startupProblem } from "./startup-problem.js";

describe("startupProblem", () => {
  it("says the port is taken and how to pick another", () => {
    const error = Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:8787"), { code: "EADDRINUSE", port: 8787 });
    expect(startupProblem(error)).toBe("端口 8787 已被占用，可能已经有一个 BadBot 在运行。换个端口启动：PIBOT_PORT=8790 pnpm start\n");
  });

  it("says another BadBot holds the data directory", () => {
    const error = new InstanceLockError("/srv/data", { pid: 42, hostname: "host", url: "http://127.0.0.1:8787", startedAt: "", heartbeatAt: "" });
    expect(startupProblem(error)).toContain("同一个数据目录只能运行一个 BadBot");
  });

  it("leaves anything else to crash with its stack", () => {
    expect(startupProblem(new Error("boom"))).toBeUndefined();
    expect(startupProblem("boom")).toBeUndefined();
  });
});
