import type { PlanItem } from "@pibot/protocol";

export type PlanApplyResult =
  | { ok: true; items: PlanItem[] }
  | { ok: false; error: string };

export type ApplyPlanOptions = {
  merge?: boolean;
  current?: PlanItem[];
};

const PLAN_STATUSES: readonly PlanItem["status"][] = [
  "pending",
  "in_progress",
  "completed",
  "cancelled",
];

export function parsePlanItems(raw: unknown, usedIds?: Iterable<string>): PlanItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const taken = new Set(usedIds);
  const pending: Array<{ text: string; status: PlanItem["status"]; rawId: unknown }> = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (record === undefined) return undefined;
    const text = record["text"];
    const status = record["status"];
    if (typeof text !== "string" || typeof status !== "string") return undefined;
    const normalized = normalizeStatus(status);
    if (normalized === undefined) return undefined;
    const rawId = record["id"];
    if (typeof rawId === "string" && rawId !== "") taken.add(rawId);
    pending.push({ text, status: normalized, rawId });
  }
  const items: PlanItem[] = [];
  for (const item of pending) {
    const id =
      typeof item.rawId === "string" && item.rawId !== ""
        ? item.rawId
        : nextFreeNumericId(taken);
    if (typeof item.rawId !== "string" || item.rawId === "") taken.add(id);
    items.push({ id, text: item.text, status: item.status });
  }
  return items;
}

export function applyPlanItems(raw: unknown, options?: ApplyPlanOptions): PlanApplyResult {
  const items = parsePlanItems(
    raw,
    (options?.current ?? []).map((item) => item.id),
  );
  if (items === undefined) {
    return { ok: false, error: "计划格式无效：items 必须是 { id, text, status } 数组" };
  }
  if (options?.merge === true) {
    if (items.length === 0) {
      return { ok: true, items: options.current !== undefined ? [...options.current] : [] };
    }
    return { ok: true, items: mergePlanItems(options.current ?? [], items) };
  }
  return { ok: true, items };
}

/**
 * Owner messages a plan may sit through untouched before it counts as abandoned. Models often
 * leave a finished plan unmarked, and nothing else would ever close it.
 */
export const PLAN_STALE_USER_TURNS = 3;

/** A plan with nothing left to do (every step completed or cancelled) is over. */
export function isPlanOpen(items: readonly PlanItem[]): boolean {
  return items.some((item) => item.status === "pending" || item.status === "in_progress");
}

export const PLAN_REMINDER_CUSTOM_TYPE = "plan_reminder";

/** Hidden note after a run that ended with steps still marked in progress; "" when none are. */
export function planInProgressReminder(items: readonly PlanItem[]): string {
  const doing = items.filter((item) => item.status === "in_progress").map((item) => `「${item.text}」`);
  if (doing.length === 0) return "";
  return `[状态，不是用户消息] 计划里${doing.join("")}还标着进行中。做完了用 update_plan 标 completed，不做了标 cancelled，还在做就不用改。`;
}

export function planReminderText(items: PlanItem[]): string {
  if (items.length === 0) return "";
  const lines = items.map((item) => {
    const mark =
      item.status === "completed"
        ? "✓"
        : item.status === "in_progress"
          ? "●"
          : item.status === "cancelled"
            ? "×"
            : "○";
    return `${mark} ${item.text}`;
  });
  return `【计划仍有效 — 上下文刚压缩过】\n${lines.join("\n")}`;
}

export function parsePlanArgs(args: unknown): unknown {
  const record = asRecord(args);
  return record?.["items"];
}

export function planMergeOf(args: unknown): boolean {
  return asRecord(args)?.["merge"] === true;
}

function nextFreeNumericId(taken: Set<string>): string {
  let n = 1;
  while (taken.has(String(n))) n += 1;
  return String(n);
}

function mergePlanItems(current: PlanItem[], incoming: PlanItem[]): PlanItem[] {
  const byId = new Map<string, PlanItem>();
  for (const item of current) byId.set(item.id, item);
  for (const item of incoming) byId.set(item.id, item);
  const seen = new Set<string>();
  const out: PlanItem[] = [];
  for (const item of current) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const next = byId.get(item.id);
    if (next !== undefined) out.push(next);
  }
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function normalizeStatus(value: string): PlanItem["status"] | undefined {
  if (value === "done") return "completed";
  return PLAN_STATUSES.find((status) => status === value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
