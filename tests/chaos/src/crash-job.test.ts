import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JobListResult } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  apiJson,
  bootstrapAuth,
  ChaosWs,
  chatHistory,
  killProcessGroup,
  makeTempDataDir,
  readLines,
  removeDir,
  sleep,
  startServer,
  waitFor,
  type ServerHandle,
} from "./harness.js";

/**
 * Scenario 1 (black box): SIGKILL the server while a detached shell job is
 * running, then restart on the same data dir. Recovery must mark the job
 * "unknown", never re-run it, and the job's side effect must happen exactly once.
 */

describe("chaos: crash during a shell job", () => {
  let handle: ServerHandle | undefined;
  let ws: ChaosWs | undefined;
  let dataDir: string | undefined;
  let jobPid: number | undefined;

  afterEach(async () => {
    ws?.close();
    ws = undefined;
    await handle?.stop();
    handle = undefined;
    if (jobPid !== undefined) {
      killProcessGroup(jobPid);
      jobPid = undefined;
    }
    if (dataDir !== undefined) {
      await removeDir(dataDir);
      dataDir = undefined;
    }
  });

  it("marks the job unknown on restart and never replays its side effect", async () => {
    dataDir = await makeTempDataDir("job");
    const sideEffect = join(dataDir, "side-effect.log");
    const pidFile = join(dataDir, "job.pid");
    const binDir = join(dataDir, "bin");
    mkdirSync(binDir, { recursive: true });

    // The fake model always starts `sleep 1 && echo done`; shadow sleep so the
    // job appends one marker, records its pid, then stays alive past the crash.
    const shim = join(binDir, "sleep");
    writeFileSync(
      shim,
      [
        "#!/bin/sh",
        "/bin/sleep 0.3",
        'printf \'job-ran\\n\' >> "$PIBOT_CHAOS_SIDE_EFFECT"',
        'printf \'%s\\n\' "$$" > "$PIBOT_CHAOS_JOB_PID"',
        "exec /bin/sleep 120",
        "",
      ].join("\n"),
    );
    chmodSync(shim, 0o755);

    const env = { PIBOT_CHAOS_SIDE_EFFECT: sideEffect, PIBOT_CHAOS_JOB_PID: pidFile };

    const first = await startServer({ dataDir, pathPrefix: binDir, env });
    handle = first;
    const { token } = await bootstrapAuth(first.baseUrl);
    ws = await ChaosWs.connect(first.baseUrl, token);

    const sent = await ws.request({ type: "chat.send", botId: "main", text: "后台任务演示" });
    expect(sent.type).toBe("ack");

    await waitFor("job side effect", () => (existsSync(sideEffect) ? true : undefined), 20_000);
    await waitFor("job pid file", () => (existsSync(pidFile) ? true : undefined), 10_000);
    const recordedPid = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(recordedPid) && recordedPid > 0) jobPid = recordedPid;

    const before = await apiJson<JobListResult>(first.baseUrl, token, "/api/v1/bots/main/jobs");
    expect(before.jobs).toHaveLength(1);
    expect(before.jobs[0]?.status).toBe("running");
    const jobId = before.jobs[0]?.id;
    expect(jobId).toBeDefined();
    if (jobId === undefined) throw new Error("job id missing");

    const crashedAt = Date.now();
    await first.crash();

    const second = await startServer({ dataDir, pathPrefix: binDir, env });
    handle = second;

    // Recovery runs before listen, so the very first successful poll must see unknown.
    const unknown = await waitFor(
      "job marked unknown after restart",
      async () => {
        const result = await apiJson<JobListResult>(second.baseUrl, token, "/api/v1/bots/main/jobs");
        const job = result.jobs.find((entry) => entry.id === jobId);
        return job?.status === "unknown" ? job : undefined;
      },
      20_000,
    );
    expect(unknown.status).toBe("unknown");

    // The butler is told once, through the job lane, and the job is not re-run.
    const recoveredWs = await ChaosWs.connect(second.baseUrl, token);
    ws = recoveredWs;
    const notified = await waitFor(
      "job-lane follow-up for the unknown job",
      async () => {
        const history = await chatHistory(recoveredWs, "main");
        const answered = history.messages.some(
          (message) => message.role === "assistant" && message.text.includes("状态未知"),
        );
        return answered ? history : undefined;
      },
      30_000,
    );
    expect(
      notified.messages.filter(
        (message) => message.role === "assistant" && message.text.includes("状态未知"),
      ),
    ).toHaveLength(1);
    // The injected [JOB] text is for the bot, not something the user said:
    // it never shows up as a user bubble in the transcript.
    expect(
      notified.messages.filter(
        (message) => message.role === "user" && message.text.startsWith("[JOB]"),
      ),
    ).toHaveLength(0);

    // Give a buggy auto-retry several seconds to show up as a new job/side effect.
    await sleep(3_000);
    const settled = await apiJson<JobListResult>(second.baseUrl, token, "/api/v1/bots/main/jobs");
    expect(settled.jobs).toHaveLength(1);
    expect(settled.jobs[0]?.id).toBe(jobId);
    expect(settled.jobs[0]?.status).toBe("unknown");
    expect(readLines(sideEffect)).toEqual(["job-ran"]);
    expect(Date.now() - crashedAt).toBeLessThan(60_000);
  }, 60_000);
});
