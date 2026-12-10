/**
 * Telegram-aligned peer gradient palette and initial extraction.
 * Modeled after Telegram Web K (tweb) peer avatar styles.
 */

export interface PeerGradient {
  top: string;
  bottom: string;
}

export const TELEGRAM_PEER_GRADIENTS: readonly PeerGradient[] = [
  { top: "#ff885e", bottom: "#ff516a" }, // Red / Coral
  { top: "#ffcd6a", bottom: "#ffa85c" }, // Orange / Amber
  { top: "#a67cff", bottom: "#6f42c1" }, // Violet / Purple
  { top: "#a0de7e", bottom: "#54cb68" }, // Green / Emerald
  { top: "#53edd6", bottom: "#28c9b7" }, // Cyan / Teal
  { top: "#ff8aac", bottom: "#e17076" }, // Pink / Rose
  { top: "#6c92ff", bottom: "#3390ec" }, // Blue / Telegram Blue
] as const;

export function getPeerGradient(name: string): PeerGradient {
  const sum = name.split("").reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  return TELEGRAM_PEER_GRADIENTS[Math.abs(sum) % TELEGRAM_PEER_GRADIENTS.length]!;
}

export function getPeerInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "群";
  const first = trimmed.charAt(0);
  return first.toUpperCase();
}
