import React, { useEffect, useRef, useState } from "react";
import type RFB from "@novnc/novnc";
import { API_BASE, BROWSER_SCREEN_VNC_PATH, subagentScreenPath } from "@pibot/protocol";
import type { HandoverItem, SubagentItem } from "../types.js";
import { Button, cx } from "../ui/index.js";
import { loadNoVnc, vncUrl } from "../utils/vnc.js";
import { useCardResponse } from "../hooks/useCardResponse.js";

/** Below this the side pane has no room to grow beside the chat: a stream enlarges on the screen page. */
const NARROW_QUERY = "(max-width: 1180px)";

interface Still {
  src: string;
  runId: string | undefined;
}

/** The last picture per bot, in page memory only: a refresh drops it. */
const lastFrames = new Map<string, Still>();

export interface ScreenStripProps {
  botId: string;
  /** The helper whose screen to show (useSubagentActivity): the newest one working on a screen. */
  run?: SubagentItem | undefined;
  /** The open browser hand-over for this bot: the browser's screen streams while it waits on the owner. */
  handover: HandoverItem | undefined;
  /** Opens the browser screen page (/browser): where input happens, and where a narrow window enlarges a stream to. */
  onOpenBrowser: () => void;
  onTakeBrowser?: (() => Promise<void>) | undefined;
  /** Tests pass a stand-in; the strip loads noVNC on demand otherwise. */
  loadRfb?: () => Promise<typeof RFB>;
}

/**
 * A helper's screen beside the conversation (a side pane on desktop, above the conversation on a phone), always
 * view-only (`?view=1`: the server bridges no input) until the owner takes the browser with 我来.
 * It is not a process feed in the chat but a "working on a screen" state: it shows only while a browser
 * or desktop helper works or waits on the owner, and goes once that ends: the reply carries the helper's last screen. A screen with a live
 * stream (HelperScreenView.stream) streams, pausing while the tab is hidden; any other shows the frame
 * the helper took after its last step.
 */
export const ScreenStrip: React.FC<ScreenStripProps> = ({ botId, run, handover, onOpenBrowser, onTakeBrowser, loadRfb = loadNoVnc }) => {
  const take = useCardResponse(handover?.handoverId);
  const screen = run?.screen;
  // The server offers a hand-over only on the browser's stream.
  const stream = screen?.stream ?? (handover !== undefined ? BROWSER_SCREEN_VNC_PATH : undefined);
  const frame = run !== undefined && screen?.frame !== undefined ? `${API_BASE}${subagentScreenPath(run.id, screen.frame)}` : undefined;
  const [last, setLast] = useState(() => lastFrames.get(botId));
  const [expanded, setExpanded] = useState(false);
  const [hidden, setHidden] = useState(() => typeof document !== "undefined" && document.hidden);
  const [state, setState] = useState<"connecting" | "connected" | "closed" | "failed">("connecting");
  const [attempt, setAttempt] = useState(0);
  const holder = useRef<HTMLDivElement>(null);
  const streaming = stream !== undefined && !hidden;
  const working = run !== undefined || handover !== undefined;
  const name = screen?.name ?? "浏览器";
  // Only the working helper's own pictures: an earlier run's would show another page or computer.
  const still = frame ?? (working && last?.runId === run?.id ? last?.src : undefined);

  const keep = (src: string): void => {
    const next = { src, runId: run?.id };
    lastFrames.set(botId, next);
    setLast(next);
  };

  useEffect(() => {
    if (frame !== undefined) keep(frame);
  }, [frame]);

  useEffect(() => {
    const onVisibility = (): void => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (!streaming || stream === undefined || holder.current === null) return;
    let alive = true;
    let client: RFB | null = null;
    let connected = false;
    let disconnected = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    setState("connecting");
    void loadRfb().then((Rfb) => {
      if (!alive || holder.current === null) return;
      client = new Rfb(holder.current, `${vncUrl(stream)}?view=1`, { shared: true });
      client.scaleViewport = true;
      client.viewOnly = true;
      client.focusOnClick = false;
      client.background = "transparent";
      client.addEventListener("connect", () => {
        if (!alive) return;
        connected = true;
        setState("connected");
      });
      client.addEventListener("disconnect", () => {
        connected = false;
        disconnected = true;
        if (!alive) return;
        setState("closed");
        retry = setTimeout(() => setAttempt((n) => n + 1), 1500);
      });
    }).catch(() => {
      if (alive) setState("failed");
    });
    return () => {
      alive = false;
      if (retry !== undefined) clearTimeout(retry);
      // Pausing leaves the last frame up instead of an empty box.
      if (client !== null && connected) {
        const shot = client.toDataURL("image/jpeg");
        if (shot !== "data:,") keep(shot);
      }
      if (client !== null && !disconnected) client.disconnect();
    };
  }, [streaming, stream, attempt, botId, loadRfb]);

  if (stream === undefined && still === undefined) return null;
  // The server names the page (付款页, 登录页); the strip never guesses one.
  const tag = run?.notice;
  const status =
    handover !== undefined ? `等你操作：${handover.instruction}`
    : run?.step === undefined ? `开始操作${name}`
    : `第 ${String(run.steps)} 步：${run.step}`;
  const enlarge = (): void => {
    if (stream !== undefined && window.matchMedia?.(NARROW_QUERY).matches === true) onOpenBrowser();
    else setExpanded((value) => !value);
  };
  return (
    <section className={cx("screen-strip", expanded && "is-expanded")} aria-label={`${name}画面`}>
      <header className="screen-strip-bar">
        <span className={cx("screen-strip-dot", streaming && "is-live")} aria-hidden="true" />
        <div className="screen-strip-heading">
          <p className="screen-strip-title">{name}</p>
          <p className="screen-strip-status" role="status">
            {status}
          </p>
        </div>
        {tag !== undefined && <span className="screen-strip-tag">{tag}</span>}
        {stream !== undefined && handover === undefined && onTakeBrowser !== undefined && (
          <Button variant="secondary" size="sm" disabled={take.pending} onClick={() => void take.run(async () => {
            await onTakeBrowser();
            onOpenBrowser();
          })}>我来</Button>
        )}
        {take.error && <p role="alert">{take.error}</p>}
        <Button variant="secondary" size="sm" onClick={enlarge}>{expanded ? "缩小" : "放大"}</Button>
      </header>
      <div className="screen-strip-view">
        <div className="screen-strip-live" ref={holder} hidden={!streaming} />
        {!streaming && still !== undefined && <img className="screen-strip-still" src={still} alt={`${name}画面`} />}
        {streaming && state !== "connected" && (
          <p className="browser-screen-note" role="status">
            {state === "failed" ? (
              <>画面连接失败 <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>重试</Button></>
            ) : state === "connecting" ? "正在连接…" : "连接断开，正在重连…"}
          </p>
        )}
      </div>
    </section>
  );
};
