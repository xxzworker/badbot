import React, { useEffect, useRef, useState } from "react";
import { BROWSER_SCREEN_PATH, BROWSER_SCREEN_VNC_PATH, type BrowserScreenView } from "@pibot/protocol";
import type RFB from "@novnc/novnc";
import { api } from "../api/index.js";
import type { HandoverItem } from "../types.js";
import { Button, EmptyState } from "../ui/index.js";
import { useCardResponse } from "../hooks/useCardResponse.js";
import { loadNoVnc, vncUrl } from "../utils/vnc.js";

export interface BrowserScreenPageProps {
  /** The open hand-over, if a helper is waiting for the owner. */
  handover: HandoverItem | undefined;
  /** Advances for every live hand-over request/resolution and browser helper start/finish. */
  handoverRevision?: number;
  onRespond: (handoverId: string, decision: "returned" | "cancelled") => Promise<void>;
  onTake?: () => Promise<void>;
  onBack: () => void;
  /** Tests pass a stand-in; the page loads noVNC on demand otherwise. */
  loadRfb?: () => Promise<typeof RFB>;
}

/** X keysyms: Latin-1 is its own code, anything else 0x01000000 + the code point. */
export function keysymOf(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  return code < 0x100 ? code : 0x01000000 + code;
}

const KEY_RETURN = 0xff0d;
const KEY_BACKSPACE = 0xff08;

/**
 * The browser helper's screen. The owner always can watch; mouse and keyboard work only while a
 * hand-over is open (the server bridges input then, and the page asks for it then too).
 */
export const BrowserScreenPage: React.FC<BrowserScreenPageProps> = ({ handover, handoverRevision = 0, onRespond, onTake, onBack, loadRfb = loadNoVnc }) => {
  const [snapshot, setSnapshot] = useState<{
    view: BrowserScreenView;
    revision: number;
    liveMode: string;
    refresh: number;
  }>();
  const [state, setState] = useState<"connecting" | "connected" | "closed" | "failed">("connecting");
  const [refresh, setRefresh] = useState(0);
  const [reconnect, setReconnect] = useState(0);
  const [typed, setTyped] = useState("");
  const holder = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | null>(null);
  const liveMode = handover?.handoverId ?? "view";
  const view = snapshot?.view;
  // A live event invalidates the old snapshot immediately; its replacement is authoritative.
  const current = snapshot?.revision === handoverRevision && snapshot.liveMode === liveMode && snapshot.refresh === refresh;
  const activeHandover = current ? snapshot.view.handover : handover;
  const control = activeHandover !== undefined;
  const ownerHold = activeHandover !== undefined && activeHandover.botId === undefined;
  const mode = activeHandover !== undefined ? `control:${activeHandover.handoverId}` : "view";
  const response = useCardResponse(activeHandover?.handoverId);

  useEffect(() => {
    let alive = true;
    api
      .request<BrowserScreenView>(BROWSER_SCREEN_PATH)
      .then((next) => {
        if (alive) setSnapshot({ view: next, revision: handoverRevision, liveMode, refresh });
      })
      .catch(() => {
        if (alive) setSnapshot({ view: { available: false, reason: "读不到浏览器画面的状态" }, revision: handoverRevision, liveMode, refresh });
      });
    return () => {
      alive = false;
    };
  }, [liveMode, handoverRevision, refresh]);

  useEffect(() => {
    if (view?.available !== true || holder.current === null) return;
    let alive = true;
    let client: RFB | null = null;
    let disconnected = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    setState("connecting");
    void loadRfb().then((Rfb) => {
      if (!alive || holder.current === null) return;
      client = new Rfb(holder.current, vncUrl(BROWSER_SCREEN_VNC_PATH), { shared: true });
      client.scaleViewport = true;
      client.viewOnly = !control;
      client.background = "transparent";
      client.addEventListener("connect", () => {
        if (!alive) return;
        setState("connected");
      });
      client.addEventListener("disconnect", () => {
        disconnected = true;
        if (!alive) return;
        setState("closed");
        // Handing back closes the input bridge; come back as a watcher.
        retry = setTimeout(() => {
          setRefresh((n) => n + 1);
          setReconnect((n) => n + 1);
        }, 1500);
      });
      rfb.current = client;
    }).catch(() => {
      if (alive) setState("failed");
    });
    return () => {
      alive = false;
      if (retry !== undefined) clearTimeout(retry);
      if (client !== null && !disconnected) client.disconnect();
      rfb.current = null;
    };
  }, [view?.available, mode, control, reconnect, loadRfb]);

  const helperActive = view?.activity !== undefined || (activeHandover !== undefined && !ownerHold);
  // Nothing is running and nobody holds the mouse: the screen is black until a page opens.
  const idleHint = state === "connected" && !helperActive && !ownerHold;
  const statusText = ownerHold
    ? (helperActive ? "你在操作浏览器，交还后助手接着做" : "你在操作浏览器，用完点交还")
    : activeHandover !== undefined
      ? `要你做：${activeHandover.instruction}`
      : (helperActive ? "只能看：助手正在用浏览器" : "只能看：浏览器目前空闲");

  const sendKey = (keysym: number): void => {
    rfb.current?.sendKey(keysym, null);
  };
  const sendTyped = (): void => {
    for (const char of typed) sendKey(keysymOf(char));
    setTyped("");
  };

  return (
    <main className="browser-screen" aria-label="浏览器画面">
      <header className="browser-screen-bar">
        <Button variant="secondary" size="sm" disabled={response.pending} onClick={() => {
          if (ownerHold) void response.run(async () => {
            await onRespond(activeHandover.handoverId, "returned");
            onBack();
          });
          else onBack();
        }}>返回</Button>
        <p className="browser-screen-status" role="status">
          {statusText}
        </p>
        {view?.available === true && activeHandover === undefined && onTake !== undefined && (
          <Button variant="primary" size="sm" disabled={response.pending} onClick={() => void response.run(async () => {
            await onTake();
            setRefresh((n) => n + 1);
          })}>我来</Button>
        )}
        {activeHandover !== undefined && (
          <div className="browser-screen-actions" aria-busy={response.pending}>
            <Button variant="primary" size="sm" disabled={response.pending || response.accepted} onClick={() => void response.run(async () => { await onRespond(activeHandover.handoverId, "returned"); setRefresh((n) => n + 1); })}>{ownerHold ? "交还" : "弄好了，交还"}</Button>
            {!ownerHold && <Button variant="secondary" size="sm" disabled={response.pending || response.accepted} onClick={() => void response.run(() => onRespond(activeHandover.handoverId, "cancelled"))}>不弄了</Button>}
            {response.pending && <p role="status">正在提交…</p>}
            {response.error && <p role="alert">{response.error}</p>}
          </div>
        )}
      </header>
      {activeHandover === undefined && response.error && <p role="alert">{response.error}</p>}
      {view !== undefined && !view.available ? (
        <div className="chat-empty-wrapper">
          <div className="chat-empty-center">
            <EmptyState compact title="现在看不到浏览器画面" description={view.reason ?? ""} />
          </div>
        </div>
      ) : (
        <>
          <div className="browser-screen-view">
            <div className="browser-screen-canvas" ref={holder} />
            {idleHint && <p className="browser-screen-idle" role="status">浏览器还没有打开页面</p>}
          </div>
          {state !== "connected" && view !== undefined && (
            <p className="browser-screen-note" role="status">
              {state === "failed" ? (
                <>浏览器画面连接失败 <Button size="sm" onClick={() => setReconnect((n) => n + 1)}>重试</Button></>
              ) : state === "connecting" ? "正在连接…" : "连接断开，正在重连…"}
            </p>
          )}
          {control && (
            <div className="browser-screen-typing">
              <input
                className="secret-request-input"
                value={typed}
                autoComplete="off"
                placeholder="打字后点输入"
                aria-label="输入到网页"
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") sendTyped();
                }}
              />
              <Button variant="secondary" size="sm" disabled={typed === ""} onClick={sendTyped}>输入</Button>
              <Button variant="secondary" size="sm" onClick={() => sendKey(KEY_BACKSPACE)}>退格</Button>
              <Button variant="secondary" size="sm" onClick={() => sendKey(KEY_RETURN)}>回车</Button>
            </div>
          )}
        </>
      )}
    </main>
  );
};
