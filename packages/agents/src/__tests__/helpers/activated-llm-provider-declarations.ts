// Test helper (cinatra#5115) — records LLM provider declarations in the store of
// ACTIVATED declarations (`llm-provider-policy.ts`) the way the host does when a
// provider connector activates, and clears them afterwards.
//
// Package names and blocks come from the generated map
// `GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS` at run time (no pack is named
// here), or from made-up blocks built with `madeUpLlmProviderDeclaration`.
import {
  LlmProviderDeclarationSchema,
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
  type LlmProviderDeclaration,
} from "../../llm-provider-policy";

export type LlmProviderDeclarationEntry = {
  packageName: string;
  declaration: LlmProviderDeclaration;
};

/** The generated map's entries (parsed), sorted by package name. */
export async function generatedLlmProviderDeclarationEntries(): Promise<LlmProviderDeclarationEntry[]> {
  const generated = (await import("../../../../../src/lib/generated/extensions.server")) as {
    GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS?: Record<string, unknown>;
  };
  return Object.entries(generated.GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([packageName, block]) => ({ packageName, declaration: LlmProviderDeclarationSchema.parse(block) }));
}

/** Record `entries`; the returned function clears exactly those packages. */
export function recordLlmProviderDeclarations(entries: readonly LlmProviderDeclarationEntry[]): () => void {
  for (const { packageName, declaration } of entries) {
    recordActivatedLlmProviderDeclaration(packageName, declaration);
  }
  return () => {
    for (const { packageName } of entries) clearActivatedLlmProviderDeclarationForPackage(packageName);
  };
}

/**
 * Record the generated map's declarations (optionally only those whose provider
 * passes `keep`); the returned function clears them.
 */
export async function recordGeneratedLlmProviderDeclarations(
  keep: (provider: string) => boolean = () => true,
): Promise<() => void> {
  const entries = (await generatedLlmProviderDeclarationEntries()).filter((e) => keep(e.declaration.provider));
  return recordLlmProviderDeclarations(entries);
}

/** A made-up, schema-valid declaration for `provider`, with overrides. */
export function madeUpLlmProviderDeclaration(
  provider: LlmProviderDeclaration["provider"],
  overrides: {
    function_tools?: boolean;
    media_input?: boolean;
    native_mcp?: LlmProviderDeclaration["capabilities"]["native_mcp"]["status"];
    models?: string[];
    defaultCapable?: boolean;
    wizardEligible?: boolean;
  } = {},
): LlmProviderDeclaration {
  const models = overrides.models ?? [`${provider}-made-up-model`];
  return LlmProviderDeclarationSchema.parse({
    abiVersion: 2,
    provider,
    capabilities: {
      function_tools: overrides.function_tools ?? true,
      media_input: overrides.media_input ?? false,
      native_mcp: { status: overrides.native_mcp ?? "unsupported" },
    },
    models: { default: models[0], allowed: models },
    defaultCapable: overrides.defaultCapable ?? false,
    wizardEligible: overrides.wizardEligible ?? false,
  });
}
