import type { FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import type { ServerFrame } from "@pibot/protocol";

const WS_OPEN = 1;
const DEFAULT_SLOW_CONSUMER_BUFFER_BYTES = 1024 * 1024;
const configuredSlowConsumerBytes = Number(process.env["PIBOT_WS_SLOW_CONSUMER_BYTES"]);
export const SLOW_CONSUMER_BUFFER_BYTES =
  Number.isFinite(configuredSlowConsumerBytes) && configuredSlowConsumerBytes > 0
    ? Math.trunc(configuredSlowConsumerBytes)
    : DEFAULT_SLOW_CONSUMER_BUFFER_BYTES;

export function shouldDropSlowConsumer(socket: { bufferedAmount: number }): boolean {
  return socket.bufferedAmount > SLOW_CONSUMER_BUFFER_BYTES;
}

export interface WebSocketTransport {
  accept(socket: WebSocket, request?: FastifyRequest): void;
  send(socket: WebSocket, frame: ServerFrame): void;
  broadcast(frame: ServerFrame): void;
  closeUnauthorized(isAuthorized: (request: FastifyRequest) => boolean): void;
  clientCount(): number;
  slowConsumerDrops(): number;
  close(): void;
}

/**
 * Proxies close a socket that stays quiet (nginx after 60 s by default), so an idle chat tab came
 * back to a dead connection. A ping keeps the path warm; a client that missed the last pong is
 * gone (sleep, lost network) and is dropped rather than kept as a half-open socket.
 */
export const HEARTBEAT_MS = 25_000;

export interface WebSocketTransportOptions {
  onMessage: (socket: WebSocket, payload: string) => void;
  onError: (error: unknown) => void;
  onSlowConsumer: (bufferedAmount: number) => void;
  heartbeatMs?: number;
}

export function createWebSocketTransport(options: WebSocketTransportOptions): WebSocketTransport {
  const clients = new Set<WebSocket>();
  const socketRequests = new Map<WebSocket, FastifyRequest>();
  const answered = new Set<WebSocket>();
  let slowConsumerDropCount = 0;

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (client.readyState !== WS_OPEN) continue;
      if (!answered.has(client)) {
        clients.delete(client);
        socketRequests.delete(client);
        client.terminate();
        continue;
      }
      answered.delete(client);
      client.ping();
    }
  }, options.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();

  const send = (socket: WebSocket, frame: ServerFrame): void => {
    if (socket.readyState !== WS_OPEN) return;
    socket.send(JSON.stringify(frame));
  };

  return {
    accept(socket, request) {
      clients.add(socket);
      answered.add(socket);
      if (request !== undefined) socketRequests.set(socket, request);
      socket.on("close", () => {
        clients.delete(socket);
        answered.delete(socket);
        socketRequests.delete(socket);
      });
      socket.on("pong", () => {
        answered.add(socket);
      });
      socket.on("message", (data) => {
        options.onMessage(socket, data.toString());
      });
      socket.on("error", (error) => {
        options.onError(error);
      });
    },
    send,
    broadcast(frame) {
      const payload = JSON.stringify(frame);
      for (const client of clients) {
        if (client.readyState !== WS_OPEN) continue;
        if (shouldDropSlowConsumer(client)) {
          slowConsumerDropCount += 1;
          options.onSlowConsumer(client.bufferedAmount);
          clients.delete(client);
          client.close(4008, "slow consumer");
          continue;
        }
        client.send(payload);
      }
    },
    closeUnauthorized(isAuthorized) {
      for (const [socket, request] of socketRequests) {
        if (!isAuthorized(request)) socket.close(4401, "unauthorized");
      }
    },
    clientCount() {
      return clients.size;
    },
    slowConsumerDrops() {
      return slowConsumerDropCount;
    },
    close() {
      clearInterval(heartbeat);
      for (const client of clients) client.close();
      clients.clear();
      socketRequests.clear();
    },
  };
}
