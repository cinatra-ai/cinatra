// Test helper (cinatra#5115) — records LLM provider declarations in the store of
// ACTIVATED declarations (`llm-provider-policy.ts`) the way the host does when a
// provider connector activates, and clears them afterwards.
//
// Package names and blocks come from the generated map
// `GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS` at run time (no pack is named
// here), or from made-up blocks built with `madeUpLlmProviderDeclaration`.
import { readFileSync } from "node:fs";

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

/**
 * The generated map's entries whose package is a REQUIRED extension
 * (`cinatra-required-extensions.lock.json`). Required extensions are present in
 * every installation, the required-only CI universe included, so a test that
 * reads these reads the same entries in every run. An optional provider
 * connector's declaration is not here: its proofs belong in its own repository
 * (cinatra#4853).
 */
export async function requiredGeneratedLlmProviderDeclarationEntries(): Promise<LlmProviderDeclarationEntry[]> {
  const lock = JSON.parse(
    readFileSync(new URL("../../../../../cinatra-required-extensions.lock.json", import.meta.url), "utf8"),
  ) as { packages: Array<{ packageName: string }> };
  const required = new Set(lock.packages.map((p) => p.packageName));
  return (await generatedLlmProviderDeclarationEntries()).filter((e) => required.has(e.packageName));
}

/**
 * Three made-up declarations, one per provider id, under made-up package names
 * (test data; no read of the extensions folder or the generated map). Facts:
 * function_tools on all three; native_mcp on openai and anthropic; media_input
 * on gemini only; openai and anthropic defaultCapable, only openai
 * wizardEligible.
 */
export function madeUpLlmProviderCatalog(): LlmProviderDeclarationEntry[] {
  return [
    {
      packageName: "@example-org/made-up-anthropic-llm-connector",
      declaration: madeUpLlmProviderDeclaration("anthropic", {
        native_mcp: "native",
        models: ["made-up-anthropic-model", "made-up-anthropic-model-lite"],
        defaultCapable: true,
      }),
    },
    {
      packageName: "@example-org/made-up-gemini-llm-connector",
      declaration: madeUpLlmProviderDeclaration("gemini", {
        media_input: true,
        models: ["made-up-gemini-model"],
      }),
    },
    {
      packageName: "@example-org/made-up-openai-llm-connector",
      declaration: madeUpLlmProviderDeclaration("openai", {
        native_mcp: "native",
        models: ["made-up-openai-model", "made-up-openai-model-mini"],
        defaultCapable: true,
        wizardEligible: true,
      }),
    },
  ];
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
