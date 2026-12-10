export function readAndroidNavigatePath(event: Event): string | null {
  const path = (event as CustomEvent<unknown>).detail;
  return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") ? path : null;
}

export function sendAndroidNotification(
  bridge: { notify: (json: string) => void },
  payload: { title: string; body: string; conversationPath: string; tag: string },
): void {
  bridge.notify(JSON.stringify(payload));
}
