/**
 * Manual smoke test against a running pibot server (real DeepSeek call).
 *
 *   pnpm --filter @pibot/server build
 *   PIBOT_DATA_DIR=./data pnpm --filter @pibot/server exec node dist/main.js
 *   DEEPSEEK_API_KEY=... pnpm --filter @pibot/server run smoke:ws
 *
 * Env: PIBOT_URL (default ws://127.0.0.1:8787/ws), PIBOT_TOKEN (optional),
 *      PIBOT_SMOKE_TIMEOUT_MS (default 120000).
 *
 * Without DEEPSEEK_API_KEY the script skips and exits 0: a real key is required
 * to exercise the model, and tests must never depend on one.
 */
import { WebSocket, type RawData } from "ws";

const WS_PATH = "/ws";
const DEFAULT_URL = `ws://127.0.0.1:8787${WS_PATH}`;

interface RequestFrame {
  id: string;
  req: Record<string, unknown>;
}

type Frame =
  | { kind: "res"; id: string; ok: true; result: Record<string, unknown> }
  | { kind: "res"; id: string; ok: false; error: { code: string; message: string } }
  | { kind: "ev"; event: Record<string, unknown> };

function log(line: string): void {
  process.stdout.write(`${line}\n`);
}

function buildUrl(): string {
  const base = process.env["PIBOT_URL"] ?? DEFAULT_URL;
  const token = process.env["PIBOT_TOKEN"];
  if (token === undefined || token === "") return base;
  const url = new URL(base);
  url.searchParams.set("token", token);
  return url.toString();
}

function describeEvent(event: Record<string, unknown>): string {
  switch (event["type"]) {
    case "turn.state":
      return `turn.state -> ${String(event["state"])}`;
    case "message.start": {
      const message = event["message"] as { role?: unknown; text?: unknown } | undefined;
      return `message.start (${String(message?.role)})`;
    }
    case "message.delta":
      return `message.delta +${String(event["textDelta"]).length} chars`;
    case "message.end": {
      const message = event["message"] as { role?: unknown; text?: unknown } | undefined;
      return `message.end (${String(message?.role)}): ${JSON.stringify(String(message?.text ?? "").slice(0, 200))}`;
    }
    case "tool.update": {
      const tool = event["tool"] as { summary?: unknown; status?: unknown } | undefined;
      return `tool.update ${String(tool?.summary)} [${String(tool?.status)}]`;
    }
    default:
      return String(event["type"]);
  }
}

async function main(): Promise<number> {
  if (process.env["DEEPSEEK_API_KEY"] === undefined || process.env["DEEPSEEK_API_KEY"] === "") {
    log("skip: DEEPSEEK_API_KEY is not set (smoke test needs a real key)");
    return 0;
  }

  const url = buildUrl();
  const timeoutMs = Number.parseInt(process.env["PIBOT_SMOKE_TIMEOUT_MS"] ?? "120000", 10);
  log(`connecting ${url}`);

  const socket = new WebSocket(url);
  let requestCounter = 0;
  const pending = new Map<string, (frame: Frame) => void>();
  let assistantText = "";
  let steerSent = false;
  let turnCount = 0;
  let idleAfterSteer = false;

  const done = new Promise<number>((resolve) => {
    const timer = setTimeout(() => {
      log("timeout waiting for the turn to finish");
      resolve(1);
    }, timeoutMs);

    function finish(code: number): void {
      clearTimeout(timer);
      resolve(code);
    }

    function sendRequest(req: Record<string, unknown>): string {
      requestCounter += 1;
      const id = `smoke-${requestCounter}`;
      socket.send(JSON.stringify({ id, req } satisfies RequestFrame));
      return id;
    }

    socket.on("open", () => {
      log("connected");
      sendRequest({ type: "bots.list" });
    });

    socket.on("error", (error) => {
      log(`socket error: ${String(error)}`);
      finish(1);
    });

    socket.on("close", () => {
      log("socket closed");
    });

    socket.on("message", (data: RawData) => {
      const frame = JSON.parse(data.toString()) as Frame;

      if (frame.kind === "res") {
        const resolver = pending.get(frame.id);
        pending.delete(frame.id);
        resolver?.(frame);
        if (!frame.ok) log(`request ${frame.id} failed: ${frame.error.code} ${frame.error.message}`);
        return;
      }

      const event = frame.event;
      log(`  ${describeEvent(event)}`);

      if (event["type"] === "message.start") {
        const message = event["message"] as { role?: unknown } | undefined;
        if (message?.role === "assistant") assistantText = "";
      }
      if (event["type"] === "message.delta") {
        const delta = event["textDelta"];
        if (typeof delta === "string") assistantText += delta;
        if (!steerSent) {
          steerSent = true;
          log(">> sending a second message mid-answer (steer)");
          sendRequest({ type: "chat.send", botId: "main", text: "顺便用一句话说明你刚才被打断了。" });
        }
      }
      if (event["type"] === "turn.state") {
        if (event["state"] === "running") turnCount += 1;
        if (event["state"] === "idle" && steerSent) idleAfterSteer = true;
      }
      if (idleAfterSteer && assistantText !== "") {
        void (async () => {
          const id = sendRequest({ type: "chat.history", botId: "main", limit: 20 });
          await new Promise<void>((resolve) => {
            pending.set(id, (frame) => {
              if (frame.kind === "res" && frame.ok && frame.result["type"] === "chat.history") {
                const messages = frame.result["messages"];
                const count = Array.isArray(messages) ? messages.length : 0;
                log(`history after the turn: ${count} message(s), hasMore=${String(frame.result["hasMore"])}`);
              }
              resolve();
            });
          });
          log("smoke ok");
          finish(0);
        })();
        idleAfterSteer = false;
      }
    });

    // Kick off the conversation once bots.list comes back, so a failed handshake
    // fails fast instead of waiting for the timeout.
    pending.set("smoke-1", (frame) => {
      if (frame.kind === "res" && frame.ok) {
        log(`bots: ${JSON.stringify(frame.result["bots"])}`);
        log(">> chat.send (first message)");
        sendRequest({ type: "chat.send", botId: "main", text: "你好，用一句话介绍你自己。" });
      } else {
        log("bots.list failed");
        finish(1);
      }
    });
  });

  const code = await done;
  socket.close();
  return code;
}

process.exit(await main());
