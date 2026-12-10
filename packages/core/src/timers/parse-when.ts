/**
 * Parsing for timer inputs.
 *
 * Accepted forms:
 *  - relative durations: "90s", "10m", "2h", "1d", "1h30m", "1d2h30m"
 *  - ISO 8601 with an explicit offset: "2026-10-30T12:00:00+08:00", "...Z"
 *  - local wall-clock: "2026-10-30 12:00", interpreted in `tz` (system zone
 *    when omitted)
 *  - time of day: "09:00", the next time the clock shows it (today or tomorrow)
 *
 * Results must land between 10 seconds and 30 days from `now`. Error strings
 * are Chinese because they are fed back to the model verbatim.
 */

export const MIN_DELAY_MS = 10_000;
export const MAX_DELAY_MS = 30 * 24 * 60 * 60 * 1000;

export type ParseWhenResult =
  | { ok: true; at: number }
  | { ok: false; error: string };

export type ParseDurationResult =
  | { ok: true; ms: number }
  | { ok: false; error: string };

const UNIT_MS = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
} as const;

type DurationUnit = keyof typeof UNIT_MS;

const DURATION_EXAMPLES = "90s、10m、2h、1d、1h30m";

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/i;
const ISO_LIKE_RE = /^\d{4}-\d{2}-\d{2}T/i;
const LOCAL_RE =
  /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const CLOCK_RE = /^(\d{1,2}):(\d{2})$/;

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/**
 * Time of day of a local wall-clock input ("2026-10-30 09:00"), or undefined
 * for relative/ISO forms. Weekday repeats need a stable local clock time.
 */
export function localClockOf(input: string): { hour: number; minute: number } | undefined {
  const text = input.trim();
  const clock = CLOCK_RE.exec(text);
  const match = LOCAL_RE.exec(text);
  if (clock === null && match === null) return undefined;
  const hour = Number(clock !== null ? clock[1] : match?.[4]);
  const minute = Number(clock !== null ? clock[2] : match?.[5]);
  if (hour > 23 || minute > 59) return undefined;
  return { hour, minute };
}

export function parseDuration(input: string): ParseDurationResult {
  const text = input.trim();
  if (text === "") {
    return { ok: false, error: "时间不能为空" };
  }

  const token = /(\d+)\s*([smhd])/iy;
  let index = 0;
  let total = 0;
  let matched = false;

  while (index < text.length) {
    token.lastIndex = index;
    const match = token.exec(text);
    if (match === null) {
      return invalidDuration(text);
    }
    const amount = Number(match[1]);
    const unit = (match[2] ?? "").toLowerCase() as DurationUnit;
    const increment = amount * UNIT_MS[unit];
    if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(total + increment)) {
      return { ok: false, error: "时长过大" };
    }
    total += increment;
    matched = true;
    index = token.lastIndex;
    while (index < text.length && /\s/.test(text.charAt(index))) {
      index += 1;
    }
  }

  if (!matched) {
    return invalidDuration(text);
  }
  return { ok: true, ms: total };
}

export function parseWhen(
  input: string,
  now: number,
  tz?: string,
): ParseWhenResult {
  const text = input.trim();
  if (text === "") {
    return { ok: false, error: "时间不能为空" };
  }

  const duration = parseDuration(text);
  if (duration.ok) {
    return checkBounds(now + duration.ms, now);
  }

  const iso = ISO_RE.exec(text);
  if (iso !== null) {
    return parseIso(text, iso, now);
  }

  if (ISO_LIKE_RE.test(text)) {
    return {
      ok: false,
      error: "ISO 时间必须带时区偏移（例如 +08:00 或 Z）",
    };
  }

  const local = LOCAL_RE.exec(text);
  if (local !== null) {
    return parseLocal(text, local, tz, now);
  }

  const clock = CLOCK_RE.exec(text);
  if (clock !== null) {
    return parseClock(text, Number(clock[1]), Number(clock[2]), tz, now);
  }

  return {
    ok: false,
    error: `无法识别的时间格式："${text}"。支持相对时长（${DURATION_EXAMPLES}）、09:00（下一个 9 点）、ISO 时间（如 2026-10-30T12:00:00+08:00）或 2026-10-30 12:00`,
  };
}

/** "09:00": today if that is still ahead, otherwise tomorrow. */
function parseClock(
  text: string,
  hour: number,
  minute: number,
  tz: string | undefined,
  now: number,
): ParseWhenResult {
  if (hour > 23 || minute > 59) {
    return { ok: false, error: `无效的时间："${text}"` };
  }
  if (tz !== undefined && !isValidTimeZone(tz)) {
    return { ok: false, error: `未知时区："${tz}"` };
  }
  const today = wallClockAt(tz, now);
  for (let offset = 0; offset < 3; offset += 1) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const at = zonedWallClockToEpoch(
      {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        hour,
        minute,
        second: 0,
      },
      tz,
    );
    if (at !== undefined && at - now >= MIN_DELAY_MS) return { ok: true, at };
  }
  return { ok: false, error: `无效的时间："${text}"` };
}

function invalidDuration(text: string): ParseDurationResult {
  return {
    ok: false,
    error: `无法识别的时长格式："${text}"。支持 ${DURATION_EXAMPLES} 这类写法`,
  };
}

function checkBounds(at: number, now: number): ParseWhenResult {
  const delay = at - now;
  if (delay < MIN_DELAY_MS) {
    const current = wallClockAt(undefined, now);
    const pad = (value: number): string => String(value).padStart(2, "0");
    return {
      ok: false,
      error: `定时时间必须至少在 10 秒之后（现在是 ${String(current.year)}-${pad(current.month)}-${pad(current.day)} ${pad(current.hour)}:${pad(current.minute)}）`,
    };
  }
  if (delay > MAX_DELAY_MS) {
    return { ok: false, error: "定时时间不能超过 30 天" };
  }
  return { ok: true, at };
}

function parseIso(
  text: string,
  match: RegExpExecArray,
  now: number,
): ParseWhenResult {
  const secondsText = match[6];
  const fractionText = match[7];
  const wall: WallClock = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: secondsText === undefined ? 0 : Number(secondsText),
  };
  const millis = fractionText === undefined ? 0 : Number(fractionText.padEnd(3, "0"));

  if (!isValidWallClock(wall)) {
    return { ok: false, error: `无效的日期时间："${text}"` };
  }

  const offsetText = match[8] ?? "Z";
  let offsetMs = 0;
  if (offsetText.toUpperCase() !== "Z") {
    const sign = offsetText.startsWith("-") ? -1 : 1;
    const digits = offsetText.slice(1).replace(":", "");
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMinutes = Number(digits.slice(2, 4));
    if (offsetHours > 23 || offsetMinutes > 59) {
      return { ok: false, error: `无效的时区偏移："${offsetText}"` };
    }
    offsetMs = sign * (offsetHours * 60 + offsetMinutes) * 60_000;
  }

  const at =
    Date.UTC(
      wall.year,
      wall.month - 1,
      wall.day,
      wall.hour,
      wall.minute,
      wall.second,
      millis,
    ) - offsetMs;
  return checkBounds(at, now);
}

function parseLocal(
  text: string,
  match: RegExpExecArray,
  tz: string | undefined,
  now: number,
): ParseWhenResult {
  const secondsText = match[6];
  const wall: WallClock = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: secondsText === undefined ? 0 : Number(secondsText),
  };

  if (!isValidWallClock(wall)) {
    return { ok: false, error: `无效的日期时间："${text}"` };
  }
  if (tz !== undefined && !isValidTimeZone(tz)) {
    return { ok: false, error: `未知时区："${tz}"` };
  }

  const at = zonedWallClockToEpoch(wall, tz);
  if (at === undefined) {
    return {
      ok: false,
      error: `该时间在时区 "${tz ?? "本地时区"}" 中不存在（夏令时切换）`,
    };
  }
  return checkBounds(at, now);
}

function isValidWallClock(wall: WallClock): boolean {
  if (
    wall.month < 1 ||
    wall.month > 12 ||
    wall.day < 1 ||
    wall.day > 31 ||
    wall.hour < 0 ||
    wall.hour > 23 ||
    wall.minute < 0 ||
    wall.minute > 59 ||
    wall.second < 0 ||
    wall.second > 59
  ) {
    return false;
  }
  const date = new Date(
    Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second),
  );
  return (
    date.getUTCFullYear() === wall.year &&
    date.getUTCMonth() === wall.month - 1 &&
    date.getUTCDate() === wall.day &&
    date.getUTCHours() === wall.hour &&
    date.getUTCMinutes() === wall.minute &&
    date.getUTCSeconds() === wall.second
  );
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(tz: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(tz);
  if (cached !== undefined) {
    return cached;
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    calendar: "gregory",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  formatterCache.set(tz, formatter);
  return formatter;
}

function isValidTimeZone(tz: string): boolean {
  try {
    zoneFormatter(tz);
    return true;
  } catch {
    return false;
  }
}

function wallClockAt(tz: string | undefined, epoch: number): WallClock {
  if (tz === undefined) {
    const date = new Date(epoch);
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      second: date.getSeconds(),
    };
  }

  const fields = new Map<string, number>();
  for (const part of zoneFormatter(tz).formatToParts(new Date(epoch))) {
    if (part.type !== "literal") {
      fields.set(part.type, Number(part.value));
    }
  }
  return {
    year: fields.get("year") ?? 0,
    month: fields.get("month") ?? 0,
    day: fields.get("day") ?? 0,
    hour: fields.get("hour") ?? 0,
    minute: fields.get("minute") ?? 0,
    second: fields.get("second") ?? 0,
  };
}

function zoneOffsetMs(tz: string | undefined, epoch: number): number {
  if (tz === undefined) {
    return -new Date(epoch).getTimezoneOffset() * 60_000;
  }
  const wall = wallClockAt(tz, epoch);
  const asUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
  );
  return asUtc - Math.floor(epoch / 1000) * 1000;
}

function zonedWallClockToEpoch(
  wall: WallClock,
  tz: string | undefined,
): number | undefined {
  const asUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
  );
  // Two passes settle the offset across DST transitions.
  let epoch = asUtc - zoneOffsetMs(tz, asUtc);
  epoch = asUtc - zoneOffsetMs(tz, epoch);

  const back = wallClockAt(tz, epoch);
  if (
    back.year !== wall.year ||
    back.month !== wall.month ||
    back.day !== wall.day ||
    back.hour !== wall.hour ||
    back.minute !== wall.minute ||
    back.second !== wall.second
  ) {
    return undefined;
  }
  return epoch;
}
