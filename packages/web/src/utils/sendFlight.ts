/*
 * What the owner sends flies out of the composer into its bubble, as Telegram does (tweb's
 * src/components/chat/sendFlights.ts, re-implemented here from the idea, much smaller):
 *
 * - as the composer is about to be cleared, a copy of its text is laid over the field, so nothing
 *   blinks while the message is being made (`liftFromComposer`);
 * - the bubble that comes for that text claims the copy (`landOwnMessage`). The bubble stays where the
 *   list puts it, unseen, and a copy of it flies there from where the text was typed: across fast and
 *   up slower (utils/motion.ts), in a wrapper that moves across and a part that moves up, so the way
 *   bends. The field's text gives way to the bubble's on the first third of the way;
 * - the list slides up to make room on the same curve (components/useStickToBottom.ts), so the copy
 *   aims at where the bubble stands once that slide is done. Then the copy goes and the bubble shows,
 *   on the same pixels.
 *
 * Only transform and opacity move, on the compositor. Nothing flies with reduced motion, when the list
 * is not at its end, or when the bubble is taller than the chat: the message just appears, and a copy
 * nobody claims fades where it stands.
 */
import { canMove, currentShiftY, EASING_X, EASING_Y, MOVE_MS } from "./motion.js";

/** How long a lifted text waits for its bubble before it fades. */
const CLAIM_MS = 1500;
/** The field's text is gone, and the bubble's there, this far into the way. */
const CROSSFADE_AT = 0.35;

interface Lift {
  text: string;
  /** Moves across; holds the copy of the field's text. */
  layer: HTMLElement;
  /** Moves up, inside the layer. */
  part: HTMLElement;
  /** Where the field's first line starts. */
  left: number;
  top: number;
  timer: ReturnType<typeof setTimeout>;
}

let lifted: Lift | null = null;

const FIELD_STYLES = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "color",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "textAlign",
] as const;

function layerAt(left: number, top: number): { layer: HTMLElement; part: HTMLElement } {
  const layer = document.createElement("div");
  layer.className = "send-flight";
  layer.setAttribute("aria-hidden", "true");
  Object.assign(layer.style, { left: `${left}px`, top: `${top}px` });
  const part = document.createElement("div");
  layer.append(part);
  document.body.append(layer);
  return { layer, part };
}

function fadeAway(layer: HTMLElement): void {
  if (typeof layer.animate !== "function") {
    layer.remove();
    return;
  }
  layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: "ease-out", fill: "forwards" }).onfinish = () =>
    layer.remove();
}

function release(): Lift | null {
  const lift = lifted;
  lifted = null;
  if (lift) clearTimeout(lift.timer);
  return lift;
}

/** Lays a copy of the field's text over it, for the bubble about to be made of it to claim. */
export function liftFromComposer(field: HTMLTextAreaElement, text: string): void {
  dropLift();
  // A field scrolled inside itself shows only part of what is sent: nothing to fly from.
  if (text === "" || !canMove() || field.scrollTop > 0 || field.scrollHeight > field.clientHeight + 1) return;
  const rect = field.getBoundingClientRect();
  const style = getComputedStyle(field);
  const { layer, part } = layerAt(rect.left, rect.top);
  const copy = document.createElement("div");
  for (const name of FIELD_STYLES) copy.style[name] = style[name];
  Object.assign(copy.style, {
    width: `${rect.width}px`,
    boxSizing: "border-box",
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
  });
  copy.textContent = field.value;
  part.append(copy);
  lifted = {
    text,
    layer,
    part,
    left: rect.left + parseFloat(style.paddingLeft),
    top: rect.top + parseFloat(style.paddingTop),
    timer: setTimeout(() => {
      if (lifted?.layer === layer) fadeAway(release()!.layer);
    }, CLAIM_MS),
  };
}

/** The send did not go: the field keeps its text, so its copy goes at once. */
export function dropLift(): void {
  release()?.layer.remove();
}

/**
 * Called as the owner's new bubble is laid out, before it is painted. If it is the lifted text, it is
 * hidden and its copy flies there on the next frame (once the list has started making room).
 */
export function landOwnMessage(row: HTMLElement, text: string): void {
  if (lifted === null || lifted.text !== text.trim()) return;
  const lift = release()!;
  const bubble = row.querySelector<HTMLElement>(".user-message-container") ?? row;
  bubble.style.visibility = "hidden";
  const show = () => {
    bubble.style.visibility = "";
  };
  requestAnimationFrame(() => {
    if (!fly(row, bubble, lift)) {
      show();
      fadeAway(lift.layer);
    }
  });
}

function fly(row: HTMLElement, bubble: HTMLElement, lift: Lift): boolean {
  const list = row.closest<HTMLElement>(".chat-messages-scroll");
  const content = row.closest<HTMLElement>(".messages-stream");
  if (!row.isConnected || list === null || content === null || !canMove()) return false;
  // Not at its end: the list glides there, and nothing would land where the copy aims.
  if (list.scrollHeight - list.scrollTop - list.clientHeight > 2) return false;
  // Where the bubble stands once the list's slide is done.
  const shift = currentShiftY(content);
  const at = row.getBoundingClientRect();
  const view = list.getBoundingClientRect();
  if (at.top - shift < view.top || at.bottom - shift > view.bottom + 1) return false;
  const textAt = (bubble.querySelector(".user-bubble-text") ?? bubble).getBoundingClientRect();
  const dx = lift.left - textAt.left;
  const dy = lift.top - (textAt.top - shift);

  const copy = row.cloneNode(true) as HTMLElement;
  copy.removeAttribute("id");
  copy.classList.remove("is-entering");
  const copiedBubble = copy.querySelector<HTMLElement>(".user-message-container") ?? copy;
  copiedBubble.style.visibility = "";
  const { layer, part } = layerAt(at.left, at.top - shift);
  layer.style.width = `${at.width}px`;
  part.append(copy);

  const timing = { duration: MOVE_MS, fill: "both" as const };
  layer.animate([{ transform: `translateX(${dx}px)` }, { transform: "none" }], { ...timing, easing: EASING_X });
  const last = part.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { ...timing, easing: EASING_Y });
  copy.animate([{ opacity: 0 }, { opacity: 1, offset: CROSSFADE_AT }, { opacity: 1 }], timing);
  // The field's text goes the same way, to the same place, fading as the bubble comes.
  lift.layer.animate([{ transform: "none" }, { transform: `translateX(${-dx}px)` }], { ...timing, easing: EASING_X });
  lift.part.animate([{ transform: "none" }, { transform: `translateY(${-dy}px)` }], { ...timing, easing: EASING_Y });
  lift.part.animate([{ opacity: 1 }, { opacity: 0, offset: CROSSFADE_AT }, { opacity: 0 }], timing);

  last.onfinish = () => {
    bubble.style.visibility = "";
    layer.remove();
    lift.layer.remove();
  };
  return true;
}
