import { vi } from "vitest";
import { armKnowledgeGraphKeyRefresh } from "@/lib/knowledge-graph-key-refresh";
import * as indexing from "@/lib/knowledge-graph-indexing";
import * as indexer from "@/lib/knowledge-graph-indexer-key";

vi.mock("server-only", () => ({}));
vi.mock("../../../docker/graphiti/extraction-providers.json", () => ({ default: ["first", "second"] }));
const surface = vi.hoisted(() => vi.fn());
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: surface, getLlmProviderSurfacePackageName: (id: string) => id,
}));
const connected = new Set<string>();
vi.mock("@/lib/static-bundle-lifecycle", async (original) => ({
  ...(await original<object>()),
  readInstalledConnector: async (id: string) => [id], declaredConnectionKeys: (id: string) => [id + "-key"],
}));
vi.mock("@/lib/nango-system", async (original) => ({
  ...(await original<object>()),
  requireNangoSystem: () => ({
    listSavedNangoConnections: (key: string) => connected.has(key.replace("-key", "")) ? [{}] : [],
  }),
}));
const rows = new Map<string, string>();
const write = vi.fn((id: string, value: unknown) => rows.set(id, JSON.stringify(value)));
vi.mock("@/lib/database-metadata", () => ({
  readRawMetadataStringInternal: (id: string) => rows.get(id) ?? null,
  writeMetadataValueIfAbsentInternal: (id: string, value: unknown) => {
    if (!rows.has(id)) write(id, value);
  },
  compareAndSwapMetadataValueInternal: (id: string, value: string, expected: string) => {
    if (rows.get(id) !== expected) return false;
    write(id, JSON.parse(value));
    return true;
  },
  writeMetadataValueInternal: (id: string, value: unknown) => write(id, value),
}));

const handoff = "knowledge_graph_indexer_key";
const committed = "connector_config:llm_default_provider";
const selection = "connector_config:setup_provider_selection";
const key = "fixture-value";
const row = () => JSON.parse(rows.get(handoff)!);
const answers = (value: string | null) => ({ getConfiguredAPIKey: async () => value });

// An imported name cannot be exported again from a file that mocks modules.
const resolve = () => indexing.resolveKnowledgeGraphProviderKey();
const refresh = (startup?: boolean) => indexer.refreshKnowledgeGraphIndexerKey(startup);
const raise = () => indexer.raiseKnowledgeGraphIndexerKey();

export { resolve, refresh, raise, surface, connected, rows, write, handoff, committed, selection, key, row, answers };

export function resetIndexer() {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ac".repeat(32));
  Reflect.deleteProperty(globalThis, Symbol.for("cinatra.knowledge-graph-key-refresh"));
  rows.clear();
  connected.clear();
  write.mockClear();
  surface.mockReset().mockReturnValue(answers(key));
}

export async function storedKey() {
  vi.useFakeTimers();
  resetIndexer();
  rows.set(committed, '"first"');
  await armKnowledgeGraphKeyRefresh(refresh, raise)();
}
