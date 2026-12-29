import {
  LLM_PROVIDER_ABI_VERSION,
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
} from "@cinatra-ai/agents/llm-provider-policy";
import { LLM_PROVIDER_SURFACE_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { afterEach, expect, it, vi } from "vitest";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";

const metadata = new Map<string, string>();
/** The stored list of saved connections, by connection key. */
let stored: unknown;
let records = [["first"]];
vi.mock("@cinatra-ai/sdk-extensions/llm-provider-contract", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  buildKnownDefaultCapableProviders: () => ["first", "second", "other"],
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({
  readInstalledConnector: async () => records,
  declaredConnectionKeys: (keys: string[]) => keys,
}));
// The stored list is read by core's own reader, from the settings row that the test holds.
vi.mock("@/lib/database-metadata", () => ({
  readRawMetadataStringInternal: (name: string) => metadata.get(name) ?? null,
  readConnectorConfigurationForPreflight: async (name: string) => name === "nango_connections" ? { connections: stored } : undefined,
}));

// red-first-expect: Cannot find module '/src/lib/knowledge-graph-indexer-key'
const readIndexerKey = async () => (await import("../knowledge-graph-indexer-key")).readIndexerKey(["first", "second"]);
// The whole message: nothing of the cause is in it.
const failed = /^The indexer key could not be read\.$/;
const key = "pretend connector password";
const selection = "connector_config:setup_provider_selection";
const committed = "connector_config:llm_default_provider";
const read = vi.fn(async (): Promise<string | null> => key);

const declaring = new Set<string>();
/** The package registers the surface of the provider, whose key is read by this function. */
function registers(name: string, provider: string, read: () => Promise<string | null>) {
  registerCapabilityProvider(LLM_PROVIDER_SURFACE_CAPABILITY, {
    packageName: name, impl: { providerId: provider, getConfiguredAPIKey: read },
  });
}
function declares(name: string, provider: string) {
  declaring.add(name);
  recordActivatedLlmProviderDeclaration(name, {
    abiVersion: LLM_PROVIDER_ABI_VERSION, provider, defaultCapable: true, wizardEligible: true,
    capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
    models: { default: "model", allowed: ["model"] },
  });
}
/** The one owner of the provider: it registers the surface and declares the provider. */
function connector(provider: string, read: () => Promise<string | null>) {
  registers(`${provider} package`, provider, read);
  declares(`${provider} package`, provider);
}

afterEach(() => {
  __resetCapabilityRegistry();
  for (const name of declaring) clearActivatedLlmProviderDeclarationForPackage(name);
  declaring.clear();
  metadata.clear();
  stored = undefined;
  records = [["first"]];
  read.mockClear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("honors setup until a default is committed", async () => {
  connector("first", async () => key);
  connector("second", async () => null);
  metadata.set(selection, JSON.stringify("second"));
  expect(await readIndexerKey()).toEqual({ state: "absent", provider: "second" });
  metadata.set(committed, JSON.stringify("other"));
  expect(await readIndexerKey()).toEqual({ state: "unsupported", provider: "other" });
  metadata.set(committed, JSON.stringify("first"));
  expect(await readIndexerKey()).toEqual({ state: "configured", provider: "first", key });
});

it("uses the first available key and distinguishes missing connections from unreadable ones", async () => {
  connector("second", async () => null);
  await expect(readIndexerKey()).rejects.toThrow(failed);
  connector("first", async () => null);
  expect((await readIndexerKey()).state).toBe("absent");
  stored = { first: [{ connectionId: "one" }] };
  await expect(readIndexerKey()).rejects.toThrow(failed);
  // Without a saved record, only the error itself ends the search.
  stored = undefined;
  connector("first", async () => { throw Error(key); });
  await expect(readIndexerKey()).rejects.toThrow(failed);
  connector("second", async () => key);
  await expect(readIndexerKey()).rejects.toThrow(failed);
  stored = { first: [{ connectionId: "one" }] };
  connector("first", async () => null);
  await expect(readIndexerKey()).rejects.toThrow(failed);
  // The saved record is gone, as after a disconnect. A registration that is left does not count.
  stored = { first: [] };
  expect((await readIndexerKey()).provider).toBe("second");
  connector("first", async () => key);
  expect((await readIndexerKey()).provider).toBe("first");
});

it.each<[string, () => void]>([
  ["two packages register it", () => { registers("another package", "first", read); declares("first package", "first"); registers("first package", "first", read); }],
  ["the owner registers it before another package", () => { connector("first", read); registers("another package", "first", read); }],
  ["another package registers it than declares it", () => { registers("another package", "first", read); declares("first package", "first"); }],
  ["two packages declare it", () => { connector("first", read); declares("another package", "first"); }],
  ["no package declares it", () => registers("first package", "first", read)],
])("reads no key of a provider without one owner: %s", async (_, arrange) => {
  connector("second", async () => key);
  arrange();
  await expect(readIndexerKey()).rejects.toThrow(failed);
  metadata.set(committed, JSON.stringify("first"));
  await expect(readIndexerKey()).rejects.toThrow(failed);
  expect(read).not.toHaveBeenCalled();
});

it.each<[string, string[][]]>([
  ["no install record", []],
  ["a record without keys", [[]]],
  ["one of two records without keys", [["first"], []]],
])("does not take a connection it cannot establish for a missing one: %s", async (_, rows) => {
  connector("first", async () => null);
  connector("second", async () => key);
  expect((await readIndexerKey()).provider).toBe("second");
  records = rows;
  await expect(readIndexerKey()).rejects.toThrow(failed);
});

it("asks for the connection under every key the connector declares", async () => {
  connector("first", async () => null);
  connector("second", async () => key);
  records = [["first", "also first"]];
  expect((await readIndexerKey()).provider).toBe("second");
  stored = { first: [], "also first": [{ connectionId: "one" }] };
  await expect(readIndexerKey()).rejects.toThrow(failed);
});

it.each([
  ["the list", "damaged"], ["the list", []], ["the list", null],
  ["the records of a key", { first: "damaged" }], ["the records of a key", { first: null }], ["the records of a key", { first: {} }],
])("ends the search when %s cannot be read: %j", async (_, value) => {
  connector("first", async () => null);
  connector("second", async () => key);
  expect((await readIndexerKey()).provider).toBe("second");
  stored = value;
  await expect(readIndexerKey()).rejects.toThrow(failed);
});

it("reports a silent connector after ten seconds", async () => {
  await readIndexerKey().catch(() => {});
  vi.useFakeTimers();
  metadata.set(committed, JSON.stringify("first"));
  connector("first", () => new Promise(() => {}));
  let ended = false;
  const result = expect(readIndexerKey().finally(() => { ended = true; })).rejects.toThrow(failed);
  await vi.advanceTimersByTimeAsync(9999);
  expect(ended).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(ended).toBe(true);
  await result;
});

/** A clock that only `block` moves, without a timer, as for a connector that blocks the process. */
function clock() {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return { block: (time: number) => { now += time; } };
}

it.each([
  ["at once", async () => key],
  ["with a refusal", async (): Promise<string | null> => { throw Error(key); }],
  ["without a key", async () => null],
])("reports a connector that blocks for ten seconds and then answers %s", async (_, answer) => {
  const { block } = clock();
  connector("second", async () => key);
  connector("first", () => { block(10_000); return answer(); });
  await expect(readIndexerKey()).rejects.toThrow(failed);
  metadata.set(committed, JSON.stringify("first"));
  await expect(readIndexerKey()).rejects.toThrow(failed);
});

it("takes the key of a connector that blocks for less than ten seconds", async () => {
  const { block } = clock();
  connector("first", async () => { block(9_999); return key; });
  expect(await readIndexerKey()).toEqual({ state: "configured", provider: "first", key });
});

it.each([committed, selection])("asks no connector with a damaged %s", async name => {
  connector("first", read);
  connector("second", read);
  for (const raw of ["{", "null", '""', '"unknown"', "false", "42", "[]", "{}"]) {
    metadata.set(name, raw);
    await expect(readIndexerKey(), raw).rejects.toThrow(failed);
  }
  expect(read).not.toHaveBeenCalled();
});
