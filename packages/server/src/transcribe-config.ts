import type { TranscribeProviderConfig } from "@pibot/core";
import type { SettingsRepoLike } from "./contracts.js";
import { isRecord } from "./errors.js";
import type { FileSecretsStore } from "./secrets.js";

/** The "transcribe" endpoint slot, shared by browser dictation and Telegram voice. */
export function transcribeEndpoint(settings: SettingsRepoLike, secrets: FileSecretsStore): TranscribeProviderConfig | undefined {
  const raw = settings.get("provider:transcribe");
  if (!isRecord(raw) || typeof raw["baseUrl"] !== "string" || raw["baseUrl"].trim() === "") return undefined;
  const apiKey = secrets.getApiKey("transcribe");
  const model = raw["model"];
  return {
    baseUrl: raw["baseUrl"],
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(typeof model === "string" && model !== "" ? { model } : {}),
  };
}
