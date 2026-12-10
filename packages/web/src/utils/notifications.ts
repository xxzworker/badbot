import { isSilentReply, type ChatMessage, type Preferences } from "@pibot/protocol";

export interface ProactiveNotificationInput {
  /** owner preferences; null/undefined before the profile loads */
  preferences: Preferences | null | undefined;
  /** the bot that spoke on its own */
  botId: string;
  /** document.hidden: no notification while the owner is looking at the page */
  hidden: boolean;
  permission: NotificationPermission | "unsupported";
}

/**
 * One browser notification per proactive bot message (wakeup/job): the tab must be hidden,
 * notifications allowed and on, and this bot not muted in preferences.mutedBots.
 */
export function shouldNotifyProactive(input: ProactiveNotificationInput): boolean {
  const preferences = input.preferences;
  if (preferences === null || preferences === undefined) return false;
  if (!preferences.notifyOnProactive) return false;
  if (preferences.mutedBots.includes(input.botId)) return false;
  return input.hidden && input.permission === "granted";
}

/**
 * Desktop app, like Telegram Desktop: every visible bot message while the window is hidden or
 * behind another app, unless that bot is muted. The browser keeps only the proactive notification
 * above.
 */
export function shouldNotifyDesktop(input: {
  message: ChatMessage;
  preferences: Preferences | null | undefined;
  hidden: boolean;
}): boolean {
  const { message } = input;
  if (!input.hidden || message.role !== "assistant") return false;
  if (input.preferences?.mutedBots.includes(message.botId) === true) return false;
  if ((message.attachments?.length ?? 0) > 0) return true;
  return message.text.trim() !== "" && !isSilentReply(message.text);
}
