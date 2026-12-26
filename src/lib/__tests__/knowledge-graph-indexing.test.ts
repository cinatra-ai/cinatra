import { afterEach, expect, it, vi } from "vitest";

const metadata = new Map<string, string>();
const keys = new Map<string, () => Promise<string | null>>();
const saved = new Set<string>();
let packageName: string | null = "package";
let records = [["first"]];
vi.mock("../../../docker/graphiti/extraction-providers.json", () => ({ default: ["first", "second"] }));
vi.mock("@cinatra-ai/sdk-extensions/llm-provider-contract", () => ({
  buildKnownDefaultCapableProviders: () => ["first", "second", "other"],
}));
vi.mock("@/lib/database-metadata", () => ({
  readRawMetadataStringInternal: (name: string) => metadata.get(name) ?? null,
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: (id: string) => keys.has(id) ? { getConfiguredAPIKey: keys.get(id) } : null,
  getLlmProviderSurfacePackageName: () => packageName,
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({
  readInstalledConnector: async () => records,
  declaredConnectionKeys: (keys: string[]) => keys,
}));
vi.mock("@/lib/nango-system", () => ({
  requireNangoSystem: () => ({ listSavedNangoConnections: (id: string) => saved.has(id) ? [{}] : [] }),
}));

// red-first-expect: Cannot find module '/src/lib/knowledge-graph-indexer-key'
const readIndexerKey = async () => (await import("../knowledge-graph-indexer-key")).readIndexerKey();
const key = "pretend connector password";
const selection = "connector_config:setup_provider_selection";
const committed = "connector_config:llm_default_provider";

afterEach(() => {
  keys.clear();
  metadata.clear();
  saved.clear();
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
  expect((await readIndexerKey()).state).toBe("unreadable");
  keys.set("first", async () => null);
  expect((await readIndexerKey()).state).toBe("absent");
  saved.add("first");
  expect((await readIndexerKey()).state).toBe("unreadable");
  keys.set("first", async () => { throw Error(key); });
  expect((await readIndexerKey()).state).toBe("unreadable");
  keys.set("second", async () => key);
  expect(await readIndexerKey()).toEqual({ state: "unreadable", provider: null });
  keys.set("first", async () => null);
  expect(await readIndexerKey()).toEqual({ state: "unreadable", provider: null });
  saved.delete("first");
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
  expect(await readIndexerKey()).toEqual({ state: "unreadable", provider: null });
});

it("reports a silent connector after ten seconds", async () => {
  await readIndexerKey();
  vi.useFakeTimers();
  metadata.set(committed, JSON.stringify("first"));
  keys.set("first", () => new Promise(() => {}));
  const result = readIndexerKey();
  await vi.advanceTimersByTimeAsync(10000);
  expect(await result).toEqual({ state: "unreadable", provider: "first" });
});

it.each([committed, selection])("stops at a damaged %s", async name => {
  keys.set("first", async () => key);
  for (const raw of ["{", "null", '""', "false", "42", "[]", "{}"]) {
    metadata.set(name, raw);
    expect(await readIndexerKey()).toEqual({ state: "unreadable", provider: null });
  }
});
