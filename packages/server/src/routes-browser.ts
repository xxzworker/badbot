import { connect, type Socket } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import type { BrowserHandoverGate } from "@pibot/core";
import { API_BASE, BROWSER_SCREEN_PATH, BROWSER_SCREEN_VNC_PATH, type BrowserScreenView, type ServerEvent, type SubagentActivityView } from "@pibot/protocol";
import type { BrowserDisplay } from "./browser-display.js";

export interface BrowserScreenDeps {
  /** The live screen, if the browser runs on one. */
  display: () => BrowserDisplay | undefined;
  /** Why there is none, once the browser tried to start on one. */
  unavailable: () => string | undefined;
  handover: Pick<BrowserHandoverGate, "current" | "resolve" | "onOwnerHold">;
  /** Owner check for the status read (throws when not signed in). */
  requireOwner: (request: FastifyRequest) => void;
  /** Owner and origin check for the WebSocket upgrade. */
  wsAllowed: (request: FastifyRequest) => boolean;
  log: { warn(fields: Record<string, unknown>, message: string): void };
}

/** Close codes the screen page reads: no screen, or the owner's turn with the mouse is over. */
export const SCREEN_CLOSED_NO_SCREEN = 4404;
export const SCREEN_CLOSED_HANDED_BACK = 4000;

export function browserScreenView(
  deps: Pick<BrowserScreenDeps, "display" | "unavailable" | "handover">,
  activity?: SubagentActivityView,
): BrowserScreenView {
  const handover = deps.handover.current();
  if (deps.display() === undefined) {
    return { available: false, reason: deps.unavailable() ?? "浏览器还没有启动" };
  }
  return { available: true, ...(handover !== undefined ? { handover } : {}), ...(activity !== undefined ? { activity } : {}) };
}

/**
 * GET the screen's state, and a WebSocket that carries the VNC stream to the owner's browser. The
 * owner gets input only while a hand-over is open: then the bridge goes to the control server,
 * otherwise to the view-only one. A hand-over ending closes every control bridge, so input stops the
 * moment the helper has the browser back. `?view=1` always gets the view-only one, even mid hand-over:
 * the chat's inline screen must never carry input, whatever its client does.
 */
export function registerBrowserScreenRoutes(app: FastifyInstance, deps: BrowserScreenDeps): { onEvent(event: ServerEvent): void; closeUnauthorized(): void } {
  const controlBridges = new Set<WebSocket>();
  const bridges = new Map<WebSocket, { request: FastifyRequest; vnc: Socket }>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const ownerIdle = (): void => {
    clearTimeout(idleTimer);
    const hold = deps.handover.current();
    if (hold === undefined || hold.botId !== undefined || controlBridges.size > 0) return;
    idleTimer = setTimeout(() => deps.handover.resolve(hold.handoverId, "returned"), 60_000);
  };
  const detach = deps.handover.onOwnerHold(ownerIdle);
  app.addHook("onClose", async () => { detach(); clearTimeout(idleTimer); });
  /** The browser helper running now, read off the broadcast, so a reloaded page can pick it up again. */
  let browserActivity: SubagentActivityView | undefined;

  app.get(`${API_BASE}${BROWSER_SCREEN_PATH}`, async (request) => {
    deps.requireOwner(request);
    return browserScreenView(deps, browserActivity);
  });

  app.get(
    `${API_BASE}${BROWSER_SCREEN_VNC_PATH}`,
    {
      websocket: true,
      preValidation: async (request, reply) => {
        if (!deps.wsAllowed(request)) await reply.code(401).send({ error: "unauthorized" });
      },
    },
    (socket, request) => {
      const display = deps.display();
      if (display === undefined) {
        socket.close(SCREEN_CLOSED_NO_SCREEN, "no screen");
        return;
      }
      const watchOnly = new URL(request.url, "http://screen").searchParams.get("view") === "1";
      const control = !watchOnly && deps.handover.current() !== undefined;
      if (control) { controlBridges.add(socket); clearTimeout(idleTimer); }
      const vnc: Socket = connect(display.socket(control ? "control" : "view"));
      bridges.set(socket, { request, vnc });
      vnc.on("data", (chunk) => {
        if (socket.readyState === socket.OPEN) socket.send(chunk, { binary: true });
      });
      socket.on("message", (data, isBinary) => {
        if (!isBinary) return;
        const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
        vnc.write(bytes);
      });
      const end = (): void => {
        if (controlBridges.delete(socket)) ownerIdle();
        bridges.delete(socket);
        vnc.destroy();
        if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) socket.close();
      };
      vnc.on("error", (error) => {
        deps.log.warn({ err: error.message }, "browser screen bridge failed");
        end();
      });
      vnc.on("close", end);
      socket.on("close", end);
      socket.on("error", end);
    },
  );

  return {
    closeUnauthorized() {
      for (const [socket, bridge] of bridges) {
        if (deps.wsAllowed(bridge.request)) continue;
        bridge.vnc.destroy();
        socket.close(4401, "unauthorized");
      }
    },
    onEvent(event) {
      if (event.type === "subagent.activity" && event.role === "browser") {
        const { type: _type, ...view } = event;
        if (event.state === "finished") {
          if (browserActivity?.id === event.id) browserActivity = undefined;
        } else browserActivity = view;
        return;
      }
      if (event.type !== "browser.handover.resolved") return;
      clearTimeout(idleTimer);
      for (const socket of controlBridges) socket.close(SCREEN_CLOSED_HANDED_BACK, "handed back");
      controlBridges.clear();
    },
  };
}
