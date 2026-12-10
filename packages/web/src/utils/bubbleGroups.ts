export type BubbleGroup = "single" | "first" | "middle" | "last";
export type MessageDelivery = "sending" | "queued" | "delivered" | "failed";

/**
 * Which corners of a bubble run one row takes. The caller already knows whether the same sender
 * keeps talking before and after, with a time divider counting as a break: a run never spans a
 * divider pill, so the row after it starts a fresh bubble with its own tail corner.
 */
export function bubbleGroupOf(sameAsPrev: boolean, sameAsNext: boolean): BubbleGroup {
  if (sameAsPrev && sameAsNext) return "middle";
  if (sameAsPrev) return "last";
  if (sameAsNext) return "first";
  return "single";
}

/**
 * Whether a user message in a same-sender run should omit its meta row (time, status, actions).
 * Only the last message in a run carries the row; failed/sending messages keep their own row, and
 * a queued message only defers when the next message in the same run is also queued so consecutive
 * queued messages show a single 排队中 status line.
 */
export function shouldHideUserMeta(
  sameAsNext: boolean,
  delivery: MessageDelivery | undefined,
  nextDelivery: MessageDelivery | undefined,
): boolean {
  if (!sameAsNext) return false;
  if (delivery === "failed" || delivery === "sending") return false;
  if (delivery === "queued") return nextDelivery === "queued";
  return true;
}
