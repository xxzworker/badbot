import type { LibraryItem } from "@pibot/protocol";

export type LibraryFilter = "all" | "media" | "links";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function dayStart(epochMs: number): number {
  const date = new Date(epochMs);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function monthDay(epochMs: number, now: number): string {
  const date = new Date(epochMs);
  const md = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === new Date(now).getFullYear() ? md : `${date.getFullYear()}年${md}`;
}

/** Phone-style age: 刚刚 / 27 分钟 / 1 小时 / 3 天, then the date. */
export function libraryAge(epochMs: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - epochMs);
  if (diff < MINUTE) return "刚刚";
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)} 天`;
  return monthDay(epochMs, now);
}

/** 今天 / 昨天 / 11月2日 in the browser's own time zone. */
export function libraryDayLabel(epochMs: number, now: number = Date.now()): string {
  const days = Math.round((dayStart(now) - dayStart(epochMs)) / DAY);
  if (days <= 0) return "今天";
  if (days === 1) return "昨天";
  return monthDay(epochMs, now);
}

export interface LibraryDayGroup {
  key: number;
  label: string;
  items: LibraryItem[];
}

/** Items are newest first; keep that order inside each day. */
export function groupLibraryByDay(items: readonly LibraryItem[], now: number = Date.now()): LibraryDayGroup[] {
  const groups: LibraryDayGroup[] = [];
  for (const item of items) {
    const key = dayStart(item.createdAt);
    const last = groups.at(-1);
    if (last !== undefined && last.key === key) last.items.push(item);
    else groups.push({ key, label: libraryDayLabel(item.createdAt, now), items: [item] });
  }
  return groups;
}

export function libraryTitle(item: LibraryItem): string {
  if (item.kind === "link") return item.url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  if (item.name !== undefined && item.name !== "") return item.name;
  const tail = item.url.split("?")[0]?.split("/").pop() ?? "";
  try {
    return decodeURIComponent(tail) || "附件";
  } catch {
    return tail || "附件";
  }
}
