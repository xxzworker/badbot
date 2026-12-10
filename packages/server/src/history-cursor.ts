import type { HistoryBefore } from "@pibot/protocol";
import { isRecord } from "./errors.js";

export function historyBefore(value: unknown): HistoryBefore | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!isRecord(value)) return undefined;
  const createdAt = value["createdAt"];
  const id = value["id"];
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt) || typeof id !== "string" || id === "") return undefined;
  return { createdAt, id };
}
