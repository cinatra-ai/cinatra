import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { encryptSecret } from "@/lib/instance-secrets";
import {
  describeKnowledgeGraphIndexing as describeState,
  readKnowledgeGraphProviderKeyState,
  resolveKnowledgeGraphProviderKey as resolve,
} from "@/lib/knowledge-graph-indexing";

vi.mock("server-only", () => ({}));
const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/database-metadata", () => ({ readRawMetadataStringInternal: read }));

const key = "sk-fake-stored-2582";
// Each reading is a minute after the last one, so none comes from the cache.
let clock = 0;
const probe = (now = (clock += 60_000)) => readKnowledgeGraphProviderKeyState({ now });
beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ab".repeat(32));
  read.mockReset().mockReturnValue(null);
});
afterEach(() => { vi.unstubAllEnvs(); });

it("opens only the handoff and caches only the state for a minute", () => {
  const apiKey = encryptSecret(key, "knowledge_graph_indexer_key:demo");
  read.mockReturnValue(JSON.stringify({ provider: "demo", state: "configured", apiKey }));
  expect(resolve()).toMatchObject({ provider: "demo", key, storedReadFailed: false });
  expect(read.mock.calls).toEqual([["knowledge_graph_indexer_key"]]);
  const state = probe();
  expect(state).toMatchObject({ providerKey: "configured", provider: "demo" });
  expect(describeState(state)).toContain("demo");
  expect(JSON.stringify([state, describeState(state), resolve().reason])).not.toContain(key);
  read.mockReturnValue(null);
  expect(probe(clock + 59_999)).toBe(state);
  expect(probe().providerKey).toBe("unknown");
});

it("gives first start instructions when there is no handoff", () => {
  expect(resolve()).toMatchObject({ key: null, storedReadFailed: false });
  expect(resolve().reason).toMatch(/start.*npm run kg:refresh/i);
  expect(probe()).toMatchObject({ providerKey: "unknown", provider: null });
});

it.each(["absent", "unsupported", "unreadable"])("reports %s without guessing another provider", (state) => {
  read.mockReturnValue(JSON.stringify({ provider: "demo", state }));
  expect(resolve()).toMatchObject({ key: null, storedReadFailed: state === "unreadable" });
  expect(probe()).toMatchObject({ providerKey: state === "unreadable" ? "unknown" : "absent", provider: "demo" });
  expect(describeState(probe())).toContain("demo");
  if (state === "unsupported") expect(probe().reason).toContain("unsupported");
});

it("hides unsafe provider names and read errors", () => {
  read.mockReturnValue(JSON.stringify({ provider: "bad\n" + key, state: "unsupported" }));
  expect(JSON.stringify([resolve(), probe(), describeState(probe())])).not.toContain(key);
  read.mockImplementation(() => { throw new Error(key); });
  expect(resolve()).toMatchObject({ key: null, storedReadFailed: true });
  const state = probe();
  expect(state.providerKey).toBe("unknown");
  expect(JSON.stringify([resolve(), state, describeState(state)])).not.toContain(key);
});

it("does not open a seal for the probe, but refuses a moved seal for compose", () => {
  const apiKey = encryptSecret(key, "knowledge_graph_indexer_key:other");
  read.mockReturnValue(JSON.stringify({ state: "configured", provider: "demo", apiKey }));
  expect(probe().providerKey).toBe("configured");
  expect(resolve()).toMatchObject({ key: null, storedReadFailed: true });
});
