import "server-only";

import { buildKnownDefaultCapableProviders } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import providers from "../../docker/graphiti/extraction-providers.json";
import { readRawMetadataStringInternal } from "@/lib/database-metadata";
import { getLlmProviderSurface, getLlmProviderSurfacePackageName } from "@/lib/llm-provider-surfaces";

type Answer =
  | { state: "configured"; provider: string; key: string }
  | { state: "absent" | "unsupported" | "unreadable"; provider: string | null };

async function answered<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("no answer")), 10_000);
  });
  try {
    return await Promise.race([answer, limit]);
  } finally {
    clearTimeout(timer);
  }
}

// A connector can answer null for a key it could not read. The saved connection tells
// the difference: a disconnect removes it. Throws when the connection keys are not known.
async function hasSavedConnection(provider: string): Promise<boolean> {
  const packageName = getLlmProviderSurfacePackageName(provider);
  if (!packageName) throw new Error();
  const { declaredConnectionKeys, readInstalledConnector } = await import("@/lib/static-bundle-lifecycle");
  const declared = (await readInstalledConnector(packageName)).map(declaredConnectionKeys);
  if (!declared.length || declared.some((keys) => !keys.length)) throw new Error();
  const { requireNangoSystem } = await import("@/lib/nango-system");
  const gateway = requireNangoSystem();
  return declared.flat().some((key) => gateway.listSavedNangoConnections(key).length > 0);
}

async function ask(provider: string) {
  const surface = getLlmProviderSurface(provider);
  if (!surface?.getConfiguredAPIKey) throw new Error();
  const key = await surface.getConfiguredAPIKey();
  if (key?.trim()) return key;
  if (await hasSavedConnection(provider)) throw new Error();
  return null;
}

export async function readIndexerKey(): Promise<Answer> {
  let selected: string | null = null;
  try {
    for (const name of ["llm_default_provider", "setup_provider_selection"]) {
      const raw = readRawMetadataStringInternal(`connector_config:${name}`);
      if (raw === null) continue;
      const value: unknown = JSON.parse(raw);
      const known: readonly string[] = buildKnownDefaultCapableProviders();
      if (typeof value !== "string" || !known.includes(value)) {
        return { state: "unreadable", provider: null };
      }
      if (!providers.includes(value)) return { state: "unsupported", provider: value };
      selected = value;
      break;
    }
  } catch {
    return { state: "unreadable", provider: null };
  }

  // Only "not connected" goes on to the next provider. A failed read ends the search, so it
  // never changes the vendor.
  for (const provider of selected ? [selected] : providers) {
    try {
      const key = await answered(ask(provider));
      if (key) return { state: "configured", provider, key };
    } catch {
      return { state: "unreadable", provider: selected };
    }
  }
  return { state: "absent", provider: selected };
}
