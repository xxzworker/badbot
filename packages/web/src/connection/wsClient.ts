import {
  type ClientRequest,
  type RequestFrame,
  type ResponseResult,
  type ServerEvent,
  type ServerFrame,
  WS_PATH,
} from "@pibot/protocol";
import type { ConnectionStatus } from "../types.js";

export interface WsClientOptions {
  url?: string;
  reconnectInitialDelayMs?: number;
  reconnectMaxDelayMs?: number;
  reconnectFactor?: number;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (res: ResponseResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface OpenWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_BACKLOG = 500;
/** How long a liveness check waits for an answer before the socket is treated as dead. */
const VERIFY_TIMEOUT_MS = 4000;
/** iOS Safari can leave a WebSocket in CONNECTING forever; do not wait on that handshake. */
export const WS_CONNECT_TIMEOUT_MS = 8000;
/** A handshake that is still CONNECTING after the tab comes back is almost certainly dead. */
const STUCK_CONNECTING_MS = 2000;
/** Right after the tab comes back the phone's network is often still waking: retry often, without backoff. */
const RESUME_WINDOW_MS = 10_000;
const RESUME_RETRY_MS = 500;
/** A handshake after a resume still CONNECTING by now is replaced: hung, not slow, and the banner shows at 4 s. */
const RESUME_STUCK_MS = 3500;

/** The server refused a request; `message` is its Chinese explanation, fit to show as is. */
export class RequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RequestError";
    this.code = code;
  }
}

export class WsClient {
  private ws: WebSocket | null = null;
  private status: ConnectionStatus = "disconnected";
  private eventListeners = new Set<(event: ServerEvent) => void>();
  /** Events that arrive before anyone listens (a socket opened ahead of the app) wait for the first listener. */
  private backlog: ServerEvent[] = [];
  private statusListeners = new Set<(status: ConnectionStatus) => void>();
  private pendingRequests = new Map<string, PendingRequest>();
  private openWaiters: OpenWaiter[] = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectStartedAt = 0;
  /** When the socket last delivered any frame; a request that times out with nothing since means the socket is dead. */
  private lastFrameAt = 0;
  private resumedAt = 0;
  private stuckTimer: ReturnType<typeof setTimeout> | null = null;
  private probing = false;
  private currentDelay: number;
  private reqCounter = 0;
  private explicitlyClosed = false;
  private onlineListener: (() => void) | null = null;
  private visibilityListener: (() => void) | null = null;

  private readonly initialDelay: number;
  private readonly maxDelay: number;
  private readonly factor: number;
  private readonly requestTimeout: number;
  private readonly configuredUrl: string | undefined;

  constructor(options: WsClientOptions = {}) {
    this.configuredUrl = options.url;
    this.initialDelay = options.reconnectInitialDelayMs ?? 1000;
    this.maxDelay = options.reconnectMaxDelayMs ?? 10000;
    this.factor = options.reconnectFactor ?? 1.5;
    this.requestTimeout = options.requestTimeoutMs ?? 15000;
    this.currentDelay = this.initialDelay;
  }

  private resolveUrl(): string {
    if (this.configuredUrl) {
      return this.configuredUrl;
    }

    if (typeof window === "undefined") {
      return `ws://localhost:8788${WS_PATH}`;
    }

    const loc = window.location;
    const protocol = loc.protocol === "https:" ? "wss:" : "ws:";
    const host = loc.host;
    return `${protocol}//${host}${WS_PATH}`;
  }

  public connect(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) return;

    this.setupWindowListeners();
    this.explicitlyClosed = false;
    // A resumed socket can already be CLOSING before its close event arrives. Retire its
    // handlers and requests now, so that late event cannot close the replacement socket.
    if (this.ws !== null) this.handleSocketClose();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setStatus(this.status === "disconnected" ? "connecting" : "reconnecting");

    const targetUrl = this.resolveUrl();

    try {
      this.ws = new WebSocket(targetUrl);
    } catch {
      this.handleSocketClose();
      return;
    }

    const socket = this.ws;
    this.connectStartedAt = Date.now();
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws !== socket) return;
      if (socket.readyState === WebSocket.OPEN) return;
      this.dropSocket();
      this.handleSocketClose();
    }, WS_CONNECT_TIMEOUT_MS);

    this.ws.onopen = () => {
      this.clearConnectTimer();
      this.currentDelay = this.initialDelay;
      this.setStatus("connected");
      this.flushOpenWaiters();
    };

    this.ws.onmessage = (event) => {
      this.lastFrameAt = Date.now();
      if (typeof event.data !== "string") {
        return;
      }
      this.handleMessage(event.data);
    };

    this.ws.onerror = () => {
      // Error is followed by onclose
    };

    this.ws.onclose = () => {
      this.handleSocketClose();
    };
  }

  public disconnect(): void {
    this.explicitlyClosed = true;
    this.teardownWindowListeners();
    this.clearConnectTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.stuckTimer !== null) {
      clearTimeout(this.stuckTimer);
      this.stuckTimer = null;
    }
    // Reject any pending requests
    for (const [id, req] of this.pendingRequests.entries()) {
      clearTimeout(req.timer);
      req.reject(new Error("WebSocket disconnected"));
      this.pendingRequests.delete(id);
    }
    this.flushOpenWaiters(new Error("WebSocket disconnected"));
    this.dropSocket();
    this.setStatus("disconnected");
  }

  public reconnectImmediately(): void {
    if (this.explicitlyClosed) return;
    if (this.status === "connected" && this.ws?.readyState === WebSocket.OPEN) return;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Backoff grown while the tab was away says nothing about the network now: if this attempt
    // fails too, the next one should follow in a second, not ten.
    this.currentDelay = this.initialDelay;
    this.resumedAt = Date.now();
    if (this.ws?.readyState === WebSocket.CONNECTING && Date.now() - this.connectStartedAt >= STUCK_CONNECTING_MS) {
      this.dropSocket();
    }
    this.connect();
    // visibilitychange and focus arrive together, so no later event re-checks a handshake that iOS
    // left hanging after the resume; without this it waited out WS_CONNECT_TIMEOUT_MS behind the banner.
    if (this.stuckTimer !== null) clearTimeout(this.stuckTimer);
    this.stuckTimer = setTimeout(() => {
      this.stuckTimer = null;
      if (this.ws?.readyState !== WebSocket.CONNECTING || Date.now() - this.connectStartedAt < RESUME_STUCK_MS) return;
      this.dropSocket();
      this.connect();
    }, RESUME_STUCK_MS);
  }

  /**
   * After the computer sleeps or the network changes, a socket can still read as open while the
   * server dropped it long ago: nothing arrives and nothing says so. A cheap request either answers
   * or proves it dead, and a dead one is replaced at once (reconnecting reloads whatever was missed).
   */
  public verifyConnection(timeoutMs = VERIFY_TIMEOUT_MS): void {
    if (this.explicitlyClosed) return;
    const socket = this.ws;
    if (this.status !== "connected" || socket === null || socket.readyState !== WebSocket.OPEN) {
      this.reconnectImmediately();
      return;
    }
    // One probe at a time: visibilitychange, focus and pageshow often arrive together. It is sent even
    // with requests in flight (a request sent before the tab froze can wait out its whole timeout on a
    // dead socket). When it times out, sendWhenOpen replaces the socket only if nothing at all arrived
    // meanwhile, so a busy socket whose answers are merely slow is kept.
    if (this.probing) return;
    this.probing = true;
    this.request({ type: "bots.list" }, timeoutMs)
      .catch(() => undefined)
      .finally(() => {
        this.probing = false;
      });
  }

  private clearConnectTimer(): void {
    if (this.connectTimer === null) return;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private dropSocket(): void {
    const socket = this.ws;
    if (socket === null) return;
    this.clearConnectTimer();
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
      socket.close();
    }
    this.ws = null;
  }

  private setupWindowListeners(): void {
    if (typeof window === "undefined" || this.onlineListener !== null) return;

    this.onlineListener = () => {
      this.verifyConnection();
    };
    window.addEventListener("online", this.onlineListener);
    window.addEventListener("pageshow", this.onlineListener);
    // Waking a laptop by opening the lid may fire neither online nor visibilitychange.
    window.addEventListener("focus", this.onlineListener);

    if (typeof document !== "undefined") {
      this.visibilityListener = () => {
        if (document.visibilityState === "visible") {
          this.verifyConnection();
        }
      };
      document.addEventListener("visibilitychange", this.visibilityListener);
    }
  }

  private teardownWindowListeners(): void {
    if (typeof window !== "undefined" && this.onlineListener !== null) {
      window.removeEventListener("online", this.onlineListener);
      window.removeEventListener("pageshow", this.onlineListener);
      window.removeEventListener("focus", this.onlineListener);
      this.onlineListener = null;
    }
    if (typeof document !== "undefined" && this.visibilityListener !== null) {
      document.removeEventListener("visibilitychange", this.visibilityListener);
      this.visibilityListener = null;
    }
  }

  public request(req: ClientRequest, timeoutMs = this.requestTimeout): Promise<ResponseResult> {
    if (this.ws?.readyState === WebSocket.OPEN) {
      return this.sendWhenOpen(req, timeoutMs);
    }
    const deadline = Date.now() + timeoutMs;
    return this.waitUntilOpen(timeoutMs).then(() => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return Promise.reject(new Error(`Request timeout (${req.type})`));
      }
      return this.sendWhenOpen(req, remaining);
    });
  }

  private waitUntilOpen(timeoutMs: number): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.explicitlyClosed) return Promise.reject(new Error("WebSocket disconnected"));
    return new Promise((resolve, reject) => {
      const waiter: OpenWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.openWaiters.indexOf(waiter);
          if (index >= 0) this.openWaiters.splice(index, 1);
          reject(new Error("WebSocket is not connected"));
        }, timeoutMs),
      };
      this.openWaiters.push(waiter);
    });
  }

  private flushOpenWaiters(error?: Error): void {
    const waiters = this.openWaiters;
    this.openWaiters = [];
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      if (error !== undefined) waiter.reject(error);
      else waiter.resolve();
    }
  }

  private sendWhenOpen(req: ClientRequest, timeoutMs: number): Promise<ResponseResult> {
    return new Promise<ResponseResult>((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("WebSocket is not connected"));
        return;
      }

      this.reqCounter += 1;
      const id = `req-${Date.now()}-${this.reqCounter}`;
      const frame: RequestFrame = { id, req };
      const socket = this.ws;
      const sentAt = Date.now();

      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request timeout (${req.type})`));
        // Not one frame since the request went out: the socket is dead, not slow. A dead socket can read
        // as open for minutes after the tab resumes, and verifyConnection trusts in-flight requests.
        if (this.ws === socket && this.lastFrameAt < sentAt) {
          this.handleSocketClose();
          this.reconnectImmediately();
        }
      }, timeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timer });

      try {
        this.ws.send(JSON.stringify(frame));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(err instanceof Error ? err : new Error("Failed to send request"));
      }
    });
  }

  public onEvent(listener: (event: ServerEvent) => void): () => void {
    this.eventListeners.add(listener);
    const waiting = this.backlog;
    this.backlog = [];
    for (const event of waiting) listener(event);
    return () => this.eventListeners.delete(listener);
  }

  public onStatusChange(listener: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status !== status) {
      this.status = status;
      for (const listener of this.statusListeners) {
        listener(status);
      }
    }
  }

  private handleMessage(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== "object") {
      return;
    }

    const frame = parsed as Partial<ServerFrame>;

    if (frame.kind === "res" && typeof frame.id === "string") {
      const pending = this.pendingRequests.get(frame.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(frame.id);
        if (frame.ok === true) {
          pending.resolve(frame.result ?? { type: "ack" });
        } else if (frame.ok === false && frame.error) {
          pending.reject(new RequestError(frame.error.code, frame.error.message || frame.error.code));
        } else {
          pending.reject(new Error("Malformed response frame"));
        }
      }
      return;
    }

    if (frame.kind === "ev" && frame.event && typeof frame.event.type === "string") {
      if (this.eventListeners.size === 0) {
        if (this.backlog.length < MAX_BACKLOG) this.backlog.push(frame.event);
        return;
      }
      for (const listener of this.eventListeners) {
        listener(frame.event);
      }
    }
  }

  private handleSocketClose(): void {
    this.clearConnectTimer();
    this.dropSocket();

    // Reject all in-flight requests
    for (const [id, req] of this.pendingRequests.entries()) {
      clearTimeout(req.timer);
      req.reject(new Error("Connection lost"));
      this.pendingRequests.delete(id);
    }

    if (this.explicitlyClosed) {
      this.setStatus("disconnected");
      return;
    }

    this.setStatus("reconnecting");

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }

    // Jitter of ±20%
    const jitter = Math.random() * 0.4 - 0.2;
    const resuming = Date.now() - this.resumedAt < RESUME_WINDOW_MS;
    const baseDelay = resuming ? Math.min(this.currentDelay, RESUME_RETRY_MS) : this.currentDelay;
    const scheduledDelay = Math.max(0, Math.round(baseDelay * (1 + jitter)));

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!resuming) this.currentDelay = Math.min(this.currentDelay * this.factor, this.maxDelay);
      this.connect();
    }, scheduledDelay);
  }
}
