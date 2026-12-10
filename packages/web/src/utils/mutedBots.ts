/** Returns the preference value for one bot's notification toggle. */
export function mutedBotsForNotification(
  mutedBots: readonly string[],
  botId: string,
  notificationsOn: boolean,
): string[] {
  return notificationsOn ? mutedBots.filter((id) => id !== botId) : [...mutedBots, botId];
}
