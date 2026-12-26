import { afterEach, expect, it, vi } from "vitest";

const metadata = new Map<string, unknown>();
const keys = new Map<string, () => Promise<string | null>>();
const saved = new Set<string>();
vi.mock("../../../docker/graphiti/extraction-providers.json", () => ({ default: ["first", "second"] }));
vi.mock("@/lib/database-metadata", () => ({
  readMetadataValueInternal: (name: string) => metadata.get(name) ?? null,
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: (id: string) => keys.has(id) ? { getConfiguredAPIKey: keys.get(id) } : null,
  getLlmProviderSurfacePackageName: (id: string) => id,
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({
  readInstalledConnector: async (id: string) => [id],
  declaredConnectionKeys: (id: string) => [id],
}));
vi.mock("@/lib/nango-system", () => ({
  requireNangoSystem: () => ({ listSavedNangoConnections: (id: string) => saved.has(id) ? [{}] : [] }),
}));

const { readIndexerKey } = await import("../knowledge-graph-indexer-key").catch(() => ({}) as never);
const readState = async () => (await import("../knowledge-graph-indexing")).readKnowledgeGraphProviderKeyState();
const key = "pretend connector password";
const selection = "connector_config:setup_provider_selection";
const committed = "connector_config:llm_default_provider";

afterEach(() => {
  keys.clear();
  metadata.clear();
  saved.clear();
  vi.useRealTimers();
});

it("honors setup until a default is committed", async () => {
  keys.set("first", async () => key);
  keys.set("second", async () => null);
  metadata.set(selection, "second");
  expect(await readIndexerKey()).toEqual({ state: "absent", provider: "second" });
  metadata.set(committed, "other");
  expect(await readIndexerKey()).toEqual({ state: "unsupported", provider: "other" });
  metadata.set(committed, "first");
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

it("reports a silent connector after ten seconds", async () => {
  vi.useFakeTimers();
  metadata.set(committed, "first");
  keys.set("first", () => new Promise(() => {}));
  const result = readIndexerKey();
  await vi.advanceTimersByTimeAsync(10000);
  expect(await result).toEqual({ state: "unreadable", provider: "first" });
});

it("shares only presence for one minute", async () => {
  vi.useFakeTimers();
  metadata.set(committed, "first");
  keys.set("first", async () => {
    keys.set("first", async () => null);
    return key;
  });
  const results = await Promise.all([readState(), readState()]);
  expect(results[0]).toMatchObject({ providerKey: "configured", provider: "first" });
  expect(results[1]).toEqual(results[0]);
  expect(JSON.stringify(results)).not.toContain(key);
  vi.advanceTimersByTime(59999);
  expect(await readState()).toEqual(results[0]);
  vi.advanceTimersByTime(1);
  expect((await readState()).providerKey).toBe("absent");
});
