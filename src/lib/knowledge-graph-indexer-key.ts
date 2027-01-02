import "server-only";

import { buildKnownDefaultCapableProviders, buildKnownWizardEligibleProviders } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import { withFreshConnectorConfig } from "@/lib/connector-config-fresh-scope";
import { readRawMetadataStringInternal } from "@/lib/database-metadata";
import { getLlmProviderSurfaceOwner } from "@/lib/llm-provider-surfaces";

// The key of the selected provider, read through its connector (cinatra#5114).

type IndexerKeyAnswer =
  | { state: "configured"; provider: string; key: string }
  | { state: "absent"; provider: string | null };

/** The committed default, else the selection of the setup, else null. Throws on a damaged one. */
function selectedProvider(): string | null {
  // Each row names a provider of its own set: the setup offers fewer than can be the default.
  const rows = [
    ["llm_default_provider", buildKnownDefaultCapableProviders],
    ["setup_provider_selection", buildKnownWizardEligibleProviders],
  ] as const;
  for (const [name, allowed] of rows) {
    const raw = readRawMetadataStringInternal(`connector_config:${name}`);
    if (raw === null) continue;
    const value: unknown = JSON.parse(raw);
    const known: readonly string[] = allowed();
    if (typeof value !== "string" || !known.includes(value)) throw new Error();
    return value;
  }
  return null;
}

// A connector can answer null for a key it could not read. The saved record of the connection
// tells the difference: a disconnect removes it, and a registration without one is no connection.
// Throws when the connection keys are not known or the records cannot be read.
async function isConnected(packageName: string): Promise<boolean> {
  const { declaredConnectionKeys, readInstalledConnector } = await import("@/lib/static-bundle-lifecycle");
  const declared = (await readInstalledConnector(packageName)).map(declaredConnectionKeys);
  if (!declared.length || declared.some((keys) => !keys.length)) throw new Error();
  const { readStoredConnectionRecords } = await import("@/lib/connection-use-gate");
  const stored = (await readStoredConnectionRecords()) ?? {};
  const records = declared.flat().map((key) => (Object.hasOwn(stored, key) ? stored[key] : []));
  if (!records.every(Array.isArray)) throw new Error();
  return records.some((list) => list.length > 0);
}

/** Only the selected provider is asked. Throws when its state cannot be established. */
export async function readIndexerKey(): Promise<IndexerKeyAnswer> {
  try {
    const provider = selectedProvider();
    if (!provider) return { state: "absent", provider };
    const owner = getLlmProviderSurfaceOwner(provider);
    if (!owner) throw new Error();
    // The property is read in the scope too: behind a getter, reading it can already read the settings.
    const key: unknown = await withFreshConnectorConfig(() => {
      const reader = owner.surface.getConfiguredAPIKey;
      if (typeof reader !== "function") throw new Error();
      return Reflect.apply(reader, owner.surface, []);
    });
    if (typeof key === "string" && key.trim()) return { state: "configured", provider, key };
    if (key !== null && typeof key !== "string") throw new Error();
    if (await isConnected(owner.packageName)) throw new Error();
    // A saved key that cannot be decrypted answers null too; the connector still says that one is stored.
    const stored = await withFreshConnectorConfig(() => {
      const reader = owner.surface.readStoredSettings;
      return typeof reader === "function" ? Reflect.apply(reader, owner.surface, []) : undefined;
    });
    if (stored?.keyStored) throw new Error();
    return { state: "absent", provider };
  } catch {
    // The cause stays out: an error of a connector or of the database can repeat what it read.
    throw new Error("The indexer key could not be read.");
  }
}
