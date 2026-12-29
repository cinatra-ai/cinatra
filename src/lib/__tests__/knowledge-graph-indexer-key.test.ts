import { afterEach, expect, it, vi } from "vitest";

const metadata = new Map<string, string>();
const keys = new Map<string, () => Promise<string | null>>();
/** The stored list of saved connections, by connection key. */
let stored: unknown;
let packageName: string | null = "package";
let records = [["first"]];
vi.mock("@cinatra-ai/sdk-extensions/llm-provider-contract", () => ({
  buildKnownDefaultCapableProviders: () => ["first", "second", "other"],
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: (id: string) => keys.has(id) ? { getConfiguredAPIKey: keys.get(id) } : null,
  getLlmProviderSurfacePackageName: () => packageName,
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

afterEach(() => {
  keys.clear();
  metadata.clear();
  stored = undefined;
  packageName = "package";
  records = [["first"]];
  vi.useRealTimers();
});

it("honors setup until a default is committed", async () => {
  keys.set("first", async () => key);
  keys.set("second", async () => null);
  metadata.set(selection, JSON.stringify("second"));
  expect(await readIndexerKey()).toEqual({ state: "absent", provider: "second" });
  metadata.set(committed, JSON.stringify("other"));
  expect(await readIndexerKey()).toEqual({ state: "unsupported", provider: "other" });
  metadata.set(committed, JSON.stringify("first"));
  expect(await readIndexerKey()).toEqual({ state: "configured", provider: "first", key });
});

it("uses the first available key and distinguishes missing connections from unreadable ones", async () => {
  keys.set("second", async () => null);
  await expect(readIndexerKey()).rejects.toThrow(failed);
  keys.set("first", async () => null);
  expect((await readIndexerKey()).state).toBe("absent");
  stored = { first: [{ connectionId: "one" }] };
  await expect(readIndexerKey()).rejects.toThrow(failed);
  keys.set("first", async () => { throw Error(key); });
  await expect(readIndexerKey()).rejects.toThrow(failed);
  keys.set("second", async () => key);
  await expect(readIndexerKey()).rejects.toThrow(failed);
  keys.set("first", async () => null);
  await expect(readIndexerKey()).rejects.toThrow(failed);
  // The saved record is gone, as after a disconnect. A registration that is left does not count.
  stored = { first: [] };
  expect((await readIndexerKey()).provider).toBe("second");
  keys.set("first", async () => key);
  expect((await readIndexerKey()).provider).toBe("first");
});

it.each<[string, string | null, string[][]]>([
  ["no package", null, [["first"]]],
  ["no install record", "package", []],
  ["a record without keys", "package", [[]]],
  ["one of two records without keys", "package", [["first"], []]],
])("does not take a connection it cannot establish for a missing one: %s", async (_, name, rows) => {
  keys.set("first", async () => null);
  keys.set("second", async () => key);
  expect((await readIndexerKey()).provider).toBe("second");
  packageName = name;
  records = rows;
  await expect(readIndexerKey()).rejects.toThrow(failed);
});

it("asks for the connection under every key the connector declares", async () => {
  keys.set("first", async () => null);
  keys.set("second", async () => key);
  records = [["first", "also first"]];
  expect((await readIndexerKey()).provider).toBe("second");
  stored = { first: [], "also first": [{ connectionId: "one" }] };
  await expect(readIndexerKey()).rejects.toThrow(failed);
});

it.each([
  ["the list", "damaged"], ["the list", []], ["the list", null],
  ["the records of a key", { first: "damaged" }], ["the records of a key", { first: null }], ["the records of a key", { first: {} }],
])("ends the search when %s cannot be read: %j", async (_, value) => {
  keys.set("first", async () => null);
  keys.set("second", async () => key);
  expect((await readIndexerKey()).provider).toBe("second");
  stored = value;
  await expect(readIndexerKey()).rejects.toThrow(failed);
});

it("reports a silent connector after ten seconds", async () => {
  await readIndexerKey().catch(() => {});
  vi.useFakeTimers();
  metadata.set(committed, JSON.stringify("first"));
  keys.set("first", () => new Promise(() => {}));
  let ended = false;
  const result = expect(readIndexerKey().finally(() => { ended = true; })).rejects.toThrow(failed);
  await vi.advanceTimersByTimeAsync(9999);
  expect(ended).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(ended).toBe(true);
  await result;
});

it.each([committed, selection])("stops at a damaged %s", async name => {
  keys.set("first", async () => key);
  for (const raw of ["{", "null", '""', "false", "42", "[]", "{}"]) {
    metadata.set(name, raw);
    await expect(readIndexerKey()).rejects.toThrow(failed);
  }
});
