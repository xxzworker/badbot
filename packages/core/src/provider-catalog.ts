/**
 * Chat provider catalogue, derived from pi rather than listed here.
 *
 * pi ships the data pibot would otherwise duplicate: every provider's id, display name and its
 * models (each model carries its own api, baseUrl, headers and context window). pibot only keeps
 * product decisions on top of it (labels, key pages, default models, grouping) in
 * `packages/server/src/providers.ts`, so a pi upgrade can add providers without pibot code changes.
 *
 * "Works from a single API key" is decided by pi too: `findEnvKeys()` resolves the provider's
 * API-key environment variables. It only answers once such a variable is set, so it is called with
 * an env that answers every name; what comes back is the provider's real variable list, or
 * undefined for providers that accept only OAuth or ambient cloud credentials.
 */
import type { KnownProvider } from "@earendil-works/pi-ai";
import { findEnvKeys } from "@earendil-works/pi-ai/compat";
import { builtinProviders, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelOption } from "@pibot/protocol";

export interface ChatProviderInfo {
  id: string;
  /** pi's own name, e.g. "DeepSeek" / "Moonshot AI"; pibot may show a Chinese label instead */
  name: string;
  /** API-key environment variables pi reads for this provider, first non-empty wins */
  envVars: readonly string[];
  /** chat models pi ships for the provider, in pi's order */
  models: readonly ModelOption[];
}

/** Answers every variable name, so findEnvKeys() reports names instead of values. */
const ANY_NAME_ENV = new Proxy(
  {},
  { get: (_target, key) => (typeof key === "string" ? "probe" : undefined) },
) as unknown as Record<string, string>;

function envVarsOf(providerId: string): readonly string[] {
  // pi types the provider id as its known set; pibot keeps ids as plain strings so a pi upgrade
  // needs no pibot change, and unknown ids simply find no key variables.
  return findEnvKeys(providerId as KnownProvider, ANY_NAME_ENV) ?? [];
}

function piNameOf(providerId: string): string {
  return builtinProviders().find((provider) => provider.id === providerId)?.name ?? providerId;
}

function toModelOption(providerId: string, model: ReturnType<typeof getBuiltinModels>[number]): ModelOption {
  return {
    id: `${providerId}/${model.id}`,
    name: model.name,
    provider: providerId,
    providerName: piNameOf(providerId),
    supportsImages: model.input.includes("image"),
    ...(model.reasoning ? { reasoning: true } : {}),
    ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
    ...(model.cost.input > 0 || model.cost.output > 0 ? { cost: { input: model.cost.input, output: model.cost.output } } : {}),
  };
}

let cached: ChatProviderInfo[] | undefined;

/**
 * Every provider pi ships chat models for, with the environment variables that configure it.
 * Providers without an API-key variable (OAuth or cloud credentials only) are included here; the
 * server decides which of them the settings page offers.
 */
export function chatProviderInfos(): readonly ChatProviderInfo[] {
  cached ??= builtinProviders()
    .map((provider) => ({
      id: provider.id,
      name: provider.name,
      envVars: envVarsOf(provider.id),
      models: getBuiltinModels(provider.id as KnownProvider).map((model) => toModelOption(provider.id, model)),
    }))
    .filter((provider) => provider.models.length > 0);
  return cached;
}

export function chatProviderInfo(providerId: string): ChatProviderInfo | undefined {
  return chatProviderInfos().find((provider) => provider.id === providerId);
}

/**
 * Providers whose runtime API key pibot hands to pi: everything pi ships, plus pibot's own
 * OpenAI-compatible "custom" slot (registered separately, not part of pi's catalogue).
 */
export function keyableProviderIds(): string[] {
  return [...chatProviderInfos().map((provider) => provider.id), "custom"];
}

/** Names of the environment variables that configure this provider, for docs and error copy. */
export function envVarNamesFor(providerId: string): readonly string[] {
  return envVarsOf(providerId);
}
