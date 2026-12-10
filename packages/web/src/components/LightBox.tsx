import React, { useCallback, useEffect, useRef, useState } from "react";
import type { Attachment } from "@pibot/protocol";
import { Check, ChevronLeft, ChevronRight, Download, FolderDown, ImagePlus, Link2, X } from "lucide-react";
import { useInertSiblings } from "../hooks/useInertSiblings.js";
import { IconButton } from "../ui/index.js";
import { thumbnailUrl } from "../utils/thumbnail.js";
import { zipFiles } from "../utils/zip.js";
import { copyText } from "../utils/clipboard.js";
import "../styles/file-viewer.css";

/** A reply's pictures pack into one ZIP; a whole library of originals is too much for a phone to hold. */
const MAX_PACKED = 20;

export interface LightBoxProps {
  url: string | null;
  urls?: string[] | undefined;
  attachments?: Attachment[] | undefined;
  onClose: () => void;
  onUseAsReference?: ((attachment: Attachment) => void) | undefined;
}

/** Image offset (px, from its resting centre) and scale; scale 1 is the picture at rest. */
interface View {
  x: number;
  y: number;
  scale: number;
}

const REST: View = { x: 0, y: 0, scale: 1 };
const REST_SHIFT = { x: 0, y: 0 };
const MAX_SCALE = 5;
const DOUBLE_TAP_SCALE = 2.5;
const DOUBLE_TAP_MS = 300;
/** Past an edge or a zoom limit the picture still follows, at this share of the finger's travel (PhotoSwipe's 0.35). */
const EDGE_FRICTION = 0.35;
/** A released picture glides on as if its speed decayed by iOS's 0.995 a millisecond: speed (px/ms) times this. */
const GLIDE_MS = 0.995 / (1 - 0.995);
/** How long a released picture takes to come to rest; chat.css's .is-settling transition matches it. */
const SETTLE_MS = 300;
/** Black between a picture and the next one sliding in, px. */
const PAGE_GAP = 16;
/** A swipe flips to the next picture once it, carried on by its speed, would cover this share of the screen. */
const PAGE_SHARE = 0.25;
/** A vertical swipe closes once it would cover this share of the screen (PhotoSwipe's 0.4 of a third). */
const CLOSE_SHARE = 0.4 / 3;
/** One notch of a mouse wheel zooms by this much. */
const WHEEL_STEP = 1.25;
/** A trackpad's scroll zooms one notch over this distance, px. */
const WHEEL_NOTCH_PX = 50;
/** Wheel events this far apart are separate notches; a trackpad streams them every frame. */
const WHEEL_PAUSE_MS = 50;

function urlFileName(url: string): string {
  if (url.startsWith("data:") || url.startsWith("blob:")) return "";
  const tail = url.split("?")[0]?.split("/").pop() ?? "";
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

/** Beyond [min, max] the value moves at EDGE_FRICTION of the pace, so a limit is felt rather than hit. */
function resist(value: number, min: number, max: number): number {
  return value < min ? min - (min - value) * EDGE_FRICTION : value > max ? max + (value - max) * EDGE_FRICTION : value;
}

/**
 * Keeps a zoomed picture covering its own resting box, so it can never be dragged away;
 * `stretch` lets a finger pull it past the edge a little, for the picture to spring back on release.
 */
function clampView(view: View, width: number, height: number, stretch: boolean): View {
  const scale = stretch ? view.scale : Math.min(MAX_SCALE, Math.max(1, view.scale));
  const maxX = Math.max(0, ((scale - 1) * width) / 2);
  const maxY = Math.max(0, ((scale - 1) * height) / 2);
  const bound = stretch ? resist : (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
  return { scale, x: bound(view.x, -maxX, maxX), y: bound(view.y, -maxY, maxY) };
}

/** Zooms to `scale` about `point`, given relative to the picture's resting centre: the spot under the fingers stays under them. */
function zoomTo(view: View, scale: number, point: { x: number; y: number }): View {
  const ratio = scale / view.scale;
  return { scale, x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio };
}

function zoomAbout(view: View, factor: number, point: { x: number; y: number }): View {
  return zoomTo(view, Math.min(MAX_SCALE, Math.max(1, view.scale * factor)), point);
}

export const LightBox: React.FC<LightBoxProps> = ({ url, urls, attachments, onClose, onUseAsReference }) => {
  const [currentUrl, setCurrentUrl] = useState<string | null>(url);
  const [view, setView] = useState<View>(REST);
  // a released picture animates to rest; under a finger it follows without delay
  const [settling, setSettling] = useState(false);
  // a swipe at rest: x slides the row of pictures to flip one, y pulls the picture to close it
  const [shift, setShift] = useState(REST_SHIFT);
  const viewRef = useRef<View>(REST);
  const overlayRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const isOpen = currentUrl !== null;

  // The page behind is inert while the picture is up; focus moves in and goes back where it was.
  useInertSiblings(overlayRef, isOpen);
  useEffect(() => {
    if (!isOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    overlayRef.current?.querySelector<HTMLElement>(".lightbox-close button")?.focus({ preventScroll: true });
    return () => {
      if (opener?.isConnected === true) opener.focus({ preventScroll: true });
    };
  }, [isOpen]);

  const applyView = useCallback((next: View, stretch = false) => {
    const img = imgRef.current;
    const clamped = img === null ? next : clampView(next, img.offsetWidth, img.offsetHeight, stretch);
    viewRef.current = clamped;
    setView(clamped);
  }, []);

  useEffect(() => {
    setCurrentUrl(url);
  }, [url]);

  // every picture opens at rest: a new one, or the same one after closing
  useEffect(() => {
    viewRef.current = REST;
    setView(REST);
    setSettling(false);
    setShift(REST_SHIFT);
  }, [currentUrl]);

  const allUrls = urls && urls.length > 0 ? urls : url ? [url] : [];
  const currentIndex = currentUrl ? allUrls.indexOf(currentUrl) : -1;
  const activeIdx = currentIndex !== -1 ? currentIndex : 0;
  const total = allUrls.length;
  // the pictures either side, waiting off screen for a swipe to slide them in
  const neighbours = total > 1 ? [-1, 1].map((step) => ({ step, url: allUrls[(activeIdx + step + total) % total]! })) : [];

  // The small copy chat already loaded shows at once; the original takes its place when it arrives.
  // The neighbours' originals load too, so the picture a swipe brings in is already sharp.
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(() => new Set());
  const shown = (pictureUrl: string) => (loaded.has(pictureUrl) ? pictureUrl : thumbnailUrl(pictureUrl));
  const preload = [currentUrl, ...neighbours.map((neighbour) => neighbour.url)].join("\n");
  useEffect(() => {
    if (preload === "") return;
    const originals = [...new Set(preload.split("\n"))].map((pictureUrl) => {
      const original = new Image();
      original.onload = () => setLoaded((done) => (done.has(pictureUrl) ? done : new Set(done).add(pictureUrl)));
      original.src = pictureUrl;
      return original;
    });
    return () => {
      for (const original of originals) original.onload = null;
    };
  }, [preload]);
  const currentAttachment = attachments?.find((attachment) => attachment.url === currentUrl);
  const storedName = currentUrl === null ? "" : urlFileName(currentUrl);
  const downloadName = currentAttachment?.name || storedName || "image";
  // the name the bot or owner gave a picture; a stored random id says nothing
  const title = currentAttachment?.name && currentAttachment.name !== storedName ? currentAttachment.name : undefined;

  // The tick belongs to the picture it was copied from; paging on brings the label back.
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const copyLink = (pictureUrl: string) => {
    void copyText(new URL(pictureUrl, window.location.href).href).then((ok) => {
      if (!ok) return;
      setCopiedUrl(pictureUrl);
      setTimeout(() => setCopiedUrl((copied) => (copied === pictureUrl ? null : copied)), 1500);
    });
  };

  const [packing, setPacking] = useState<"idle" | "busy" | "failed">("idle");
  const nameOf = (pictureUrl: string) => attachments?.find((item) => item.url === pictureUrl)?.name || urlFileName(pictureUrl) || "image";
  const downloadAll = async () => {
    setPacking("busy");
    try {
      const files = await Promise.all(
        allUrls.map(async (pictureUrl) => {
          const response = await fetch(pictureUrl);
          if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
          return { name: nameOf(pictureUrl), bytes: new Uint8Array(await response.arrayBuffer()) };
        })
      );
      // "林夏-春装-1.png" names the set "林夏-春装"; stored ids say nothing, so those are just 图片
      const first = allUrls[0] ?? "";
      const setName = nameOf(first) === urlFileName(first) ? "图片" : nameOf(first).replace(/(-\d+)?\.[^.]*$/, "");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(zipFiles(files));
      link.download = `${setName}.zip`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      setPacking("idle");
    } catch {
      setPacking("failed");
    }
  };

  const goToPrev = useCallback(() => {
    if (allUrls.length <= 1) return;
    const nextIdx = activeIdx > 0 ? activeIdx - 1 : allUrls.length - 1;
    setCurrentUrl(allUrls[nextIdx]!);
  }, [allUrls, activeIdx]);

  const goToNext = useCallback(() => {
    if (allUrls.length <= 1) return;
    const nextIdx = activeIdx < allUrls.length - 1 ? activeIdx + 1 : 0;
    setCurrentUrl(allUrls[nextIdx]!);
  }, [allUrls, activeIdx]);

  useEffect(() => {
    if (!currentUrl) return;
    // Capture phase: the keys are the picture's, not the drawer's or the settings page's behind it.
    const handleKeyDown = (e: KeyboardEvent) => {
      const action = e.key === "Escape" ? onClose : e.key === "ArrowLeft" ? goToPrev : e.key === "ArrowRight" ? goToNext : undefined;
      if (action === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      action();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [currentUrl, onClose, goToPrev, goToNext]);

  // Gestures are handled natively: React's touch listeners are passive, so they cannot stop the
  // browser from zooming or scrolling the chat behind the preview. Inside the overlay every touch
  // belongs to the picture (CSS touch-action: none as well; iOS also needs its gesture events stopped).
  //   two fingers: zoom about their midpoint, and pan with it
  //   one finger, zoomed: drag the picture, which glides on when let go
  //   either, past an edge or a zoom limit: the picture gives a little, and springs back on release
  //   one finger, at rest: the row of pictures follows a sideways swipe, which flips to the previous or next
  //     picture once far or fast enough; the picture follows an up or down one, which closes the preview
  //   double tap: zoom in on the spot, or back to rest
  const goToPrevRef = useRef(goToPrev);
  const goToNextRef = useRef(goToNext);
  const onCloseRef = useRef(onClose);
  const totalRef = useRef(total);
  goToPrevRef.current = goToPrev;
  goToNextRef.current = goToNext;
  onCloseRef.current = onClose;
  totalRef.current = total;
  useEffect(() => {
    const overlay = overlayRef.current;
    if (overlay === null || currentUrl === null) return;
    // the picture's resting centre on screen, so points can be given relative to it: the centre of its
    // stage, which the picture alone lays out. Measuring the picture itself was off while it eased to a
    // new zoom, and wheel notches come faster than that.
    const centre = () => {
      const rect = imgRef.current?.parentElement?.getBoundingClientRect();
      return rect === undefined ? { x: 0, y: 0 } : { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    };
    const onPicture = (target: EventTarget | null) => target instanceof Node && imgRef.current?.contains(target) === true;
    let pinch: { distance: number; mid: { x: number; y: number }; view: View } | null = null;
    let drag: { x: number; y: number; view: View } | null = null;
    let swipe: { x: number; y: number; axis: "x" | "y" | null } | null = null;
    // a flip under way: the row slides over, then the next picture takes the middle
    let paging: { timer: number; land: () => void } | null = null;
    const land = () => {
      if (paging === null) return;
      window.clearTimeout(paging.timer);
      const { land: finish } = paging;
      paging = null;
      finish();
    };
    // a gesture that ever used two fingers or panned a zoomed picture is never a swipe or a tap
    let manipulated = false;
    let lastTap: { at: number; x: number; y: number } | null = null;
    // the last pinch's midpoint, which an overshot zoom springs back about
    let focus = { x: 0, y: 0 };
    // where one finger was lately, for its speed when it lets go
    let trail: { at: number; x: number; y: number }[] = [];
    const follow = (x: number, y: number) => {
      const at = Date.now();
      trail = [...trail.filter((point) => at - point.at < 100), { at, x, y }];
    };
    // px/ms over the last tenth of a second; a finger that stopped before lifting has none
    const speed = () => {
      const recent = trail.filter((point) => Date.now() - point.at < 100);
      const first = recent[0];
      const last = recent.at(-1);
      if (first === undefined || last === undefined || last.at - first.at < 10) return { x: 0, y: 0 };
      return { x: (last.x - first.x) / (last.at - first.at), y: (last.y - first.y) / (last.at - first.at) };
    };
    // back inside the limits, carried on by the finger's speed
    const settle = (velocity: { x: number; y: number }) => {
      const current = viewRef.current;
      const fitted = zoomTo(current, Math.min(MAX_SCALE, Math.max(1, current.scale)), focus);
      setSettling(true);
      applyView({ ...fitted, x: fitted.x + velocity.x * GLIDE_MS, y: fitted.y + velocity.y * GLIDE_MS });
    };

    const midpoint = (touches: TouchList) => {
      const a = touches[0]!;
      const b = touches[1]!;
      const c = centre();
      return { x: (a.clientX + b.clientX) / 2 - c.x, y: (a.clientY + b.clientY) / 2 - c.y };
    };
    const distance = (touches: TouchList) =>
      Math.hypot(touches[0]!.clientX - touches[1]!.clientX, touches[0]!.clientY - touches[1]!.clientY);

    const onTouchStart = (event: TouchEvent) => {
      // a finger down mid-flip finishes it at once, so quick swipes flip one after another
      land();
      setSettling(false);
      if (event.touches.length === 2) {
        manipulated = true;
        swipe = null;
        drag = null;
        pinch = { distance: distance(event.touches), mid: midpoint(event.touches), view: viewRef.current };
      } else if (event.touches.length === 1) {
        const t = event.touches[0]!;
        manipulated = false;
        trail = [];
        follow(t.clientX, t.clientY);
        swipe = { x: t.clientX, y: t.clientY, axis: null };
        drag = viewRef.current.scale > 1 ? { x: t.clientX, y: t.clientY, view: viewRef.current } : null;
      }
    };
    const onTouchMove = (event: TouchEvent) => {
      event.preventDefault();
      if (pinch !== null && event.touches.length === 2) {
        const mid = midpoint(event.touches);
        const scale = resist((pinch.view.scale * distance(event.touches)) / pinch.distance, 1, MAX_SCALE);
        const zoomed = zoomTo(pinch.view, scale, pinch.mid);
        focus = mid;
        applyView({ ...zoomed, x: zoomed.x + mid.x - pinch.mid.x, y: zoomed.y + mid.y - pinch.mid.y }, true);
      } else if (drag !== null && event.touches.length === 1) {
        const t = event.touches[0]!;
        follow(t.clientX, t.clientY);
        if (Math.hypot(t.clientX - drag.x, t.clientY - drag.y) > 8) manipulated = true;
        applyView({ ...drag.view, x: drag.view.x + t.clientX - drag.x, y: drag.view.y + t.clientY - drag.y }, true);
      } else if (swipe !== null && event.touches.length === 1) {
        const t = event.touches[0]!;
        follow(t.clientX, t.clientY);
        const dx = t.clientX - swipe.x;
        const dy = t.clientY - swipe.y;
        // the first clear move decides: sideways flips, up or down closes
        swipe.axis ??= Math.hypot(dx, dy) < 10 ? null : Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        // with no other picture to flip to, the one there is gives a little and comes back
        if (swipe.axis === "x") setShift({ x: totalRef.current > 1 ? dx : dx * EDGE_FRICTION, y: 0 });
        else if (swipe.axis === "y") setShift({ x: 0, y: dy });
      }
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length === 1) {
        // one finger lifted off a pinch: carry on as a drag with the other one
        const t = event.touches[0]!;
        pinch = null;
        trail = [];
        follow(t.clientX, t.clientY);
        drag = { x: t.clientX, y: t.clientY, view: viewRef.current };
        return;
      }
      if (event.touches.length > 0) return;
      const glide = drag !== null ? speed() : { x: 0, y: 0 };
      pinch = null;
      drag = null;
      const start = swipe;
      swipe = null;
      if (manipulated) {
        settle(glide);
        return;
      }
      const t = event.changedTouches[0];
      if (start === null || t === undefined) return;
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      if (Math.hypot(dx, dy) < 10) {
        const now = Date.now();
        if (lastTap !== null && now - lastTap.at < DOUBLE_TAP_MS && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < 30) {
          lastTap = null;
          // the tap's click would land on the backdrop and close the preview
          event.preventDefault();
          const c = centre();
          setSettling(true);
          applyView(viewRef.current.scale > 1 ? REST : zoomAbout(REST, DOUBLE_TAP_SCALE, { x: t.clientX - c.x, y: t.clientY - c.y }));
        } else {
          lastTap = { at: now, x: t.clientX, y: t.clientY };
        }
        return;
      }
      if (viewRef.current.scale > 1) return;
      setSettling(true);
      // where the swipe would end if the picture carried on at the finger's speed
      const fling = speed();
      const flung = (moved: number, velocity: number) => {
        const far = moved + velocity * GLIDE_MS;
        return event.type !== "touchcancel" && Math.sign(far) === Math.sign(moved) ? Math.abs(far) : 0;
      };
      if ((start.axis ?? (Math.abs(dx) > Math.abs(dy) ? "x" : "y")) === "y") {
        if (flung(dy, fling.y) > window.innerHeight * CLOSE_SHARE) onCloseRef.current();
        else setShift(REST_SHIFT);
        return;
      }
      if (totalRef.current < 2 || flung(dx, fling.x) < window.innerWidth * PAGE_SHARE) {
        setShift(REST_SHIFT);
        return;
      }
      const goTo = dx < 0 ? goToNextRef : goToPrevRef;
      setShift({ x: Math.sign(dx) * (window.innerWidth + PAGE_GAP), y: 0 });
      paging = {
        timer: window.setTimeout(land, SETTLE_MS),
        // in one render: the row jumps back unanimated as the picture slid in becomes the current one
        land: () => {
          setSettling(false);
          setShift(REST_SHIFT);
          goTo.current();
        },
      };
    };
    // Safari's own pinch events, which zoom the page unless stopped
    const stopGesture = (event: Event) => event.preventDefault();
    // The wheel zooms about the pointer, and never scrolls the chat behind. A trackpad pinch arrives as
    // ctrl+wheel and zooms by its own measure. A notch counts the same on every mouse, though a Mac reports
    // 4px and Windows 100: an event after a pause is one whole notch, and eases over. A trackpad's scroll
    // streams a few px a frame and zooms by the distance.
    let lastWheel = Number.NEGATIVE_INFINITY;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const c = centre();
      const point = { x: event.clientX - c.x, y: event.clientY - c.y };
      if (event.ctrlKey) {
        setSettling(false);
        applyView(zoomAbout(viewRef.current, Math.exp(-event.deltaY / 100), point));
        return;
      }
      const paused = event.timeStamp - lastWheel > WHEEL_PAUSE_MS;
      lastWheel = event.timeStamp;
      if (event.deltaY === 0) return;
      const notches = paused || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ? 1 : Math.min(1, Math.abs(event.deltaY) / WHEEL_NOTCH_PX);
      setSettling(paused);
      applyView(zoomAbout(viewRef.current, WHEEL_STEP ** (-Math.sign(event.deltaY) * notches), point));
    };
    const onDoubleClick = (event: MouseEvent) => {
      if (!onPicture(event.target)) return;
      const c = centre();
      setSettling(true);
      applyView(viewRef.current.scale > 1 ? REST : zoomAbout(REST, DOUBLE_TAP_SCALE, { x: event.clientX - c.x, y: event.clientY - c.y }));
    };
    // mouse drag of a zoomed picture
    let mouse: { x: number; y: number; view: View } | null = null;
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || viewRef.current.scale <= 1 || !onPicture(event.target)) return;
      event.preventDefault();
      setSettling(false);
      mouse = { x: event.clientX, y: event.clientY, view: viewRef.current };
    };
    const onPointerMove = (event: PointerEvent) => {
      if (mouse === null) return;
      applyView({ ...mouse.view, x: mouse.view.x + event.clientX - mouse.x, y: mouse.view.y + event.clientY - mouse.y });
    };
    const onPointerUp = () => {
      mouse = null;
    };

    const active = { passive: false } as const;
    overlay.addEventListener("touchstart", onTouchStart, active);
    overlay.addEventListener("touchmove", onTouchMove, active);
    overlay.addEventListener("touchend", onTouchEnd, active);
    overlay.addEventListener("touchcancel", onTouchEnd, active);
    overlay.addEventListener("gesturestart", stopGesture, active);
    overlay.addEventListener("gesturechange", stopGesture, active);
    overlay.addEventListener("wheel", onWheel, active);
    overlay.addEventListener("dblclick", onDoubleClick);
    overlay.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      if (paging !== null) window.clearTimeout(paging.timer);
      overlay.removeEventListener("touchstart", onTouchStart);
      overlay.removeEventListener("touchmove", onTouchMove);
      overlay.removeEventListener("touchend", onTouchEnd);
      overlay.removeEventListener("touchcancel", onTouchEnd);
      overlay.removeEventListener("gesturestart", stopGesture);
      overlay.removeEventListener("gesturechange", stopGesture);
      overlay.removeEventListener("wheel", onWheel);
      overlay.removeEventListener("dblclick", onDoubleClick);
      overlay.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [currentUrl, applyView]);

  if (!currentUrl) return null;

  return (
    <div
      ref={overlayRef}
      className={settling ? "lightbox-overlay is-settling" : "lightbox-overlay"}
      // pulling the picture away to close it lets the page behind show through
      style={
        shift.y === 0
          ? undefined
          : ({ "--lightbox-backdrop": Math.max(0, 1 - Math.abs(shift.y) / (window.innerHeight / 3)) } as React.CSSProperties)
      }
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="查看放大图片"
    >
      <header className="file-viewer-head lightbox-head" onClick={(e) => e.stopPropagation()}>
        <div className="file-viewer-identity">
          {(total > 1 || title !== undefined) && (
            <div className="file-viewer-title lightbox-counter" aria-live="polite">
              {[title, total > 1 ? `${activeIdx + 1} / ${total}` : undefined].filter(Boolean).join(" · ")}
            </div>
          )}
        </div>

        <div className="file-viewer-actions">
          <div className="lightbox-actions">
            <a className="file-viewer-action lightbox-action" href={currentUrl} download={downloadName}>
              <Download size={14} aria-hidden="true" />
              <span>下载原图</span>
            </a>
            <button type="button" className="file-viewer-action lightbox-action" onClick={() => copyLink(currentUrl)}>
              {copiedUrl === currentUrl ? <Check size={14} aria-hidden="true" /> : <Link2 size={14} aria-hidden="true" />}
              <span>{copiedUrl === currentUrl ? "已复制" : "复制链接"}</span>
            </button>
            {total > 1 && total <= MAX_PACKED && (
              <button type="button" className="file-viewer-action lightbox-action" disabled={packing === "busy"} onClick={() => void downloadAll()}>
                <FolderDown size={14} aria-hidden="true" />
                <span>{packing === "busy" ? "打包中…" : packing === "failed" ? "打包失败，重试" : `全部下载（${total} 张）`}</span>
              </button>
            )}
            {onUseAsReference !== undefined && currentAttachment !== undefined && (
              <button
                type="button"
                className="file-viewer-action lightbox-action"
                onClick={() => onUseAsReference(currentAttachment)}
              >
                <ImagePlus size={14} aria-hidden="true" />
                <span>用作参考</span>
              </button>
            )}
          </div>

          <div className="file-viewer-close lightbox-close">
            <IconButton
              icon={X}
              label="关闭预览"
              size="sm"
              variant="ghost"
              onClick={onClose}
            />
          </div>
        </div>
      </header>

      <div
        className="lightbox-content"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
          else e.stopPropagation();
        }}
      >
        <div className="lightbox-stage">
          {total > 1 && (
            <button
              type="button"
              className="lightbox-nav lightbox-nav-prev"
              onClick={goToPrev}
              title="上一张 (←)"
              aria-label="上一张图片"
            >
              <ChevronLeft size={24} aria-hidden="true" />
            </button>
          )}
          <img
            ref={imgRef}
            src={shown(currentUrl)}
            alt={`图片预览 ${total > 1 ? activeIdx + 1 : ""}`}
            decoding="async"
            draggable={false}
            className={view.scale > 1 ? "is-zoomed" : undefined}
            style={
              view.scale === 1 && shift.x === 0 && shift.y === 0
                ? undefined
                : { transform: `translate(${view.x + shift.x}px, ${view.y + shift.y}px) scale(${view.scale})` }
            }
          />
          {neighbours.map((neighbour) => (
            <img
              key={neighbour.step}
              className="lightbox-neighbour"
              src={shown(neighbour.url)}
              alt=""
              aria-hidden="true"
              decoding="async"
              draggable={false}
              style={{ transform: `translate(calc(-50% + ${neighbour.step * 100}vw + ${neighbour.step * PAGE_GAP + shift.x}px), -50%)` }}
            />
          ))}
          {total > 1 && (
            <button
              type="button"
              className="lightbox-nav lightbox-nav-next"
              onClick={goToNext}
              title="下一张 (→)"
              aria-label="下一张图片"
            >
              <ChevronRight size={24} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
