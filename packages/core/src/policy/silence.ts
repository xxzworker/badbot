import { isSilentReply, SILENT_REPLY_MARKER } from "@pibot/protocol";
import type { Lane, SilenceVerdict } from "./types.js";

export const SILENT_MARKER = SILENT_REPLY_MARKER;

const SILENT_PREFIX = "[silent]";

/** "NO_REPLY", "no reply", also wrapped in markdown or followed by a full stop. */
function isMarkerLine(line: string): boolean {
  return isSilentReply(line);
}

export function classifyReply(text: string, lane: Lane): SilenceVerdict {
  const trimmed = text.trim();
  if (trimmed === "") {
    return "empty";
  }

  if (lane === "interactive") {
    return isMarkerLine(trimmed) ? "silent" : "deliver";
  }

  if (isMarkerLine(trimmed)) {
    return "silent";
  }
  if (trimmed.toLowerCase().startsWith(SILENT_PREFIX)) {
    return "silent";
  }

  const lines = trimmed.split(/\r?\n/);
  const first = lines[0] ?? "";
  const last = lines[lines.length - 1] ?? "";
  return isMarkerLine(first) || isMarkerLine(last) ? "silent" : "deliver";
}
