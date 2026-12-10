import { expect, it } from "vitest";
import { createServerMetrics } from "./server-metrics.js";

it("omits paused routines from snapshots and clears a previously active next wakeup", () => {
  const nextWakeupAt = new Map<string, number>();
  const metrics = createServerMetrics({
    dataDir: "/unused", pool: {
      get: () => undefined,
      getOrCreate: async () => { throw new Error("unused"); },
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      disposeAll: async () => undefined,
    }, inbox: undefined,
    listBotConfigs: () => [{ id: "main", name: "管家" }], nextWakeupAt,
  });
  metrics.rememberWakeups("main", [{ at: 1, paused: true }, { at: 2 }]);
  expect(metrics.botViews()[0]?.nextWakeupAt).toBe(2);
  metrics.rememberWakeups("main", [{ at: 1, paused: true }]);
  expect(metrics.botViews()[0]).not.toHaveProperty("nextWakeupAt");
});
