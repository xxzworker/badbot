import { describe, expect, it } from "vitest";
import { settleAfterAbort } from "./subagent.js";

describe("settleAfterAbort", () => {
  it("passes a prompt's own result through", async () => {
    const controller = new AbortController();
    await expect(settleAfterAbort(Promise.resolve("结论"), controller.signal, 10)).resolves.toBe("结论");
  });

  it("gives up on a prompt that ignores its abort, so the job and its slot are freed", async () => {
    const controller = new AbortController();
    const never = new Promise<string>(() => undefined);
    const settled = settleAfterAbort(never, controller.signal, 20);
    controller.abort();
    await expect(settled).rejects.toThrow("子任务停止后没有结束");
  });

  it("waits out the grace for a prompt that winds down after the abort", async () => {
    const controller = new AbortController();
    const late = new Promise<string>((resolve) => {
      controller.signal.addEventListener("abort", () => setTimeout(() => resolve("收尾完成"), 5));
    });
    const settled = settleAfterAbort(late, controller.signal, 200);
    controller.abort();
    await expect(settled).resolves.toBe("收尾完成");
  });
});
