import "server-only";

import providers from "../../docker/graphiti/extraction-providers.json";
import { readMetadataValueInternal } from "@/lib/database-metadata";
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
// the difference: a disconnect removes it.
async function hasSavedConnection(provider: string): Promise<boolean> {
  const packageName = getLlmProviderSurfacePackageName(provider);
  if (!packageName) return false;
  const { declaredConnectionKeys, readInstalledConnector } = await import("@/lib/static-bundle-lifecycle");
  const keys = (await readInstalledConnector(packageName)).flatMap(declaredConnectionKeys);
  if (!keys.length) return false;
  const { requireNangoSystem } = await import("@/lib/nango-system");
  const gateway = requireNangoSystem();
  return keys.some((key) => gateway.listSavedNangoConnections(key, { scope: "app" }).length > 0);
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
      const value = readMetadataValueInternal<unknown>(`connector_config:${name}`, null);
      if (value == null || value === "") continue;
      if (typeof value !== "string" || !providers.includes(value)) {
        const provider = typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,31}$/.test(value) ? value : null;
        return { state: "unsupported", provider };
      }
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
