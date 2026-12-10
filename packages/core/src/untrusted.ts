/**
 * One fence for outside content (webhooks, web pages, search hits, MCP results). The system
 * prompt says what is inside is data; the fence only has to be impossible to close early.
 */

const FENCE_MARKER = /<(?=\s*\/?\s*untrusted_data)/gi;
const FENCE_OPEN = /^<untrusted_data source="[^"\n]*">\n/;
const FENCE_CLOSE = /\n<\/untrusted_data>$/;

function cleanSource(source: string): string {
  return source.replace(/[^\w:.@/-]+/g, "_").slice(0, 60) || "external";
}

export function fenceUntrusted(source: string, body: string): string {
  // A lookalike bracket keeps the text readable but can never open or close the real fence.
  const safe = body.replace(FENCE_MARKER, "‹");
  return `<untrusted_data source="${cleanSource(source)}">\n${safe}\n</untrusted_data>`;
}

/** Display text without the fence tags; anything else passes through unchanged. */
export function stripUntrustedFence(text: string): string {
  if (!FENCE_OPEN.test(text) || !FENCE_CLOSE.test(text)) return text;
  return text.replace(FENCE_OPEN, "").replace(FENCE_CLOSE, "");
}
