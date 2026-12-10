import type * as core from "@pibot/core";
import type { JobView } from "@pibot/protocol";
import type { InboxRepoLike } from "../contracts.js";
import type { PibotServer } from "../server.js";
import type { AssemblyRuntime } from "./assembly.js";
import type { JobsRuntime } from "./jobs.js";
import type { StorageRuntime } from "./storage.js";

const INBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface RecoveryDependencies {
  core: typeof core;
  storage: StorageRuntime;
  jobs: JobsRuntime;
  assembly: AssemblyRuntime;
  inboxRepo: InboxRepoLike;
}

export interface RecoveryRuntime {
  recoverAsks(): Promise<void>;
  reconcile(server: PibotServer, unknownJobs: JobView[]): void;
  configureMcpRebuild(server: PibotServer): void;
  startMcp(): void;
  stop(): void;
}

export function createRecovery(deps: RecoveryDependencies): RecoveryRuntime {
  const { storage, jobs, assembly, inboxRepo } = deps;
  let stopped = false;
  let retry: NodeJS.Timeout | undefined;
  return {
    stop: () => {
      stopped = true;
      clearTimeout(retry);
    },
    recoverAsks: () => assembly.asks.recoverAfterRestart(),
    reconcile: (server, unknownJobs) => {
      const emit = (event: Parameters<PibotServer["broadcast"]>[0]): void => server.broadcast(event);
      for (const job of unknownJobs) emit({ type: "job.update", job });
      inboxRepo.pruneSettled(Date.now() - INBOX_RETENTION_MS);
      // The owner's queued messages, and the job results a restart left undelivered (including the
      // jobs it cut off, now unknown), each back where its job was started. Neither waits for the
      // other: recovery waits out whole replies, and one bot's open approval card would hold up
      // every result. A bot that gets both answers the second as a follow-up of the first.
      void server.recoverInbox().catch((error: unknown) => {
        server.app.log.error({ err: String(error) }, "inbox recovery failed");
      });
      void jobs.jobRuntime.redeliverPending().catch((error: unknown) => {
        server.app.log.error({ err: String(error) }, "job result redelivery failed");
      });
      void jobs.jobRuntime.pruneLogs().catch((error: unknown) => {
        server.app.log.error({ err: String(error) }, "job log cleanup failed");
      });
    },
    configureMcpRebuild: (server) => {
      let mcpFingerprint = assembly.mcp.catalogFingerprint();
      let inFlight: Promise<void> | undefined;
      let retryDelay = 1000;
      assembly.mcpRebuild.run = () => {
        if (stopped) return Promise.resolve();
        if (inFlight !== undefined) return inFlight;
        clearTimeout(retry);
        inFlight = (async () => {
          while (!stopped) {
            const next = assembly.mcp.catalogFingerprint();
            if (next === mcpFingerprint) return;
            let failed = false;
            for (const bot of storage.store.bots.list()) {
              if (stopped) return;
              if (!bot.capabilities.mcp) continue;
              try {
                await server.rebuildBot(bot.id);
              } catch (error) {
                failed = true;
                server.app.log.error({ err: String(error), botId: bot.id }, "MCP session rebuild failed; retrying");
              }
            }
            if (failed) {
              if (!stopped) {
                retry = setTimeout(() => { void assembly.mcpRebuild.run(); }, retryDelay);
                retry.unref();
                retryDelay = Math.min(retryDelay * 2, 30_000);
              }
              return;
            }
            // A failed batch must leave the previous catalog eligible for retry. A catalog
            // change during this batch is picked up by the next serialized iteration.
            mcpFingerprint = next;
            retryDelay = 1000;
          }
        })().finally(() => { inFlight = undefined; });
        return inFlight;
      };
    },
    startMcp: () => {
      assembly.mcp.startAll().catch((error: unknown) => console.error("mcp startup failed", error));
    },
  };
}

