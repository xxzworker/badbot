import type { SettingsRepoLike } from "../contracts.js";
import { isRecord } from "../errors.js";
const TELEGRAM_SETTINGS_KEY = "telegram";
const FEISHU_SETTINGS_KEY = "feishu";

/** Channels that deliver a bot's replies to the owner's phone; both store `{ enabled, botId }`. */
const PHONE_CHANNEL_KEYS = [TELEGRAM_SETTINGS_KEY, FEISHU_SETTINGS_KEY] as const;

/** True when an enabled channel is bound to this bot, so its replies are read on a phone. */
export function channelRepliesToPhone(settings: SettingsRepoLike, botId: string): boolean {
  return PHONE_CHANNEL_KEYS.some((key) => {
    const stored = settings.get(key);
    return isRecord(stored) && stored["enabled"] === true && stored["botId"] === botId;
  });
}
