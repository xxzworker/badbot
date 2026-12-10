/**
 * Provider brand marks for the models settings page, single-colour (currentColor) so both UI styles
 * tint them like text. Path data lives in providerMarks.svg (MIT, Copyright (c) 2023 LobeHub; see NOTICE).
 */
import marksUrl from "./providerMarks.svg?url";

/** pibot provider id -> lobe-icons name; providers without a mark show their initial. */
const PROVIDER_MARKS: Record<string, string> = {
  deepseek: "deepseek",
  "moonshotai-cn": "kimi",
  moonshotai: "kimi",
  "kimi-coding": "kimi",
  zai: "zhipu",
  "zai-coding-cn": "zhipu",
  "minimax-cn": "minimax",
  minimax: "minimax",
  xiaomi: "xiaomimimo",
  "xiaomi-token-plan-cn": "xiaomimimo",
  "xiaomi-token-plan-ams": "xiaomimimo",
  "xiaomi-token-plan-sgp": "xiaomimimo",
  openai: "openai",
  anthropic: "claude",
  google: "gemini",
  xai: "xai",
  openrouter: "openrouter",
  "opencode-go": "opencode",
  opencode: "opencode",
  "vercel-ai-gateway": "vercel",
  "github-copilot": "githubcopilot",
  groq: "groq",
  mistral: "mistral",
  cerebras: "cerebras",
  nvidia: "nvidia",
  together: "together",
  fireworks: "fireworks",
  baseten: "baseten",
  huggingface: "huggingface",
  meta: "meta",
  "ant-ling": "ling",
  "qwen-token-plan-cn": "qwen",
};

export function providerMarkHref(providerId: string): string | undefined {
  const name = PROVIDER_MARKS[providerId];
  return name === undefined ? undefined : `${marksUrl}#${name}`;
}
