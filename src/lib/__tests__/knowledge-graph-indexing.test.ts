import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateGraphitiEnv, NO_EGRESS_LLM_API_URL } from "../../../scripts/gen-graphiti-env.mjs";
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

function handoff(value: object) {
  const raw = JSON.stringify({ generation: crypto.randomUUID(), ...value });
  read.mockImplementation((id) => id === "knowledge_graph_indexer_key" ? raw : null);
}

it("reports pending without a key", () => {
  handoff({ provider: "demo", state: "pending" });
  expect(resolve()).toMatchObject({ key: null, pending: true, storedReadFailed: false });
  expect(probe()).toMatchObject({ providerKey: "unknown", reason: "the application is reading the key" });
});

it("opens only the handoff and caches only the state for a minute", () => {
  const apiKey = encryptSecret(key, "knowledge_graph_indexer_key:demo");
  handoff({ provider: "demo", state: "configured", apiKey });
  expect(resolve()).toMatchObject({ provider: "demo", key, storedReadFailed: false });
  expect(read).toHaveBeenCalledWith("knowledge_graph_indexer_key");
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
  handoff({ provider: "demo", state });
  expect(resolve()).toMatchObject({ key: null, storedReadFailed: false });
  expect(probe()).toMatchObject({ providerKey: state === "unreadable" ? "unknown" : "absent", provider: "demo" });
  expect(describeState(probe())).toContain("demo");
  if (state === "unsupported") expect(probe().reason).toContain("unsupported");
});

it("hides unsafe provider names and read errors", () => {
  handoff({ provider: "bad\n" + key, state: "unsupported" });
  expect(JSON.stringify([resolve(), probe(), describeState(probe())])).not.toContain(key);
  read.mockImplementation(() => { throw new Error(key); });
  expect(resolve()).toMatchObject({ key: null, storedReadFailed: true });
  const state = probe();
  expect(state.providerKey).toBe("unknown");
  expect(JSON.stringify([resolve(), state, describeState(state)])).not.toContain(key);
});

it("does not open a seal for the probe, but refuses a moved seal for compose", () => {
  const apiKey = encryptSecret(key, "knowledge_graph_indexer_key:other");
  handoff({ state: "configured", provider: "demo", apiKey });
  expect(probe().providerKey).toBe("configured");
  expect(resolve()).toMatchObject({ key: null, storedReadFailed: true });
});

async function applyRow() {
  const run = vi.fn((_command: string, _args: string[], _env: Record<string, string>) => 0);
  const warn = vi.fn();
  const result = await generateGraphitiEnv({
    resolveKey: async () => resolve(),
    command: ["docker", "compose", "up", "-d", "graphiti"],
    baseEnv: { NODE_ENV: "test", OPENAI_API_KEY: key },
    sweepDir: "",
    run, warn, log: vi.fn(),
  });
  return { status: result.status, run, warn };
}

it("starts locally when the newly selected provider supplied no readable key", async () => {
  handoff({ provider: "demo", state: "unreadable" });
  const { status, run, warn } = await applyRow();
  expect(status).toBe(0);
  expect(run).toHaveBeenCalledOnce();
  const env = run.mock.calls[0]![2];
  expect(env.LLM__PROVIDERS__OPENAI__API_URL).toBe(NO_EGRESS_LLM_API_URL);
  expect(Object.values(env).includes(key)).toBe(false);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/demo.*retry with npm run kg:refresh/i));
});

it.each(["row", "seal"])("fails without replacing the container on a broken %s", async (failure) => {
  if (failure === "row") read.mockImplementation(() => { throw new Error(key); });
  else handoff({ provider: "demo", state: "configured", apiKey: {} });
  const { status, run, warn } = await applyRow();
  expect(status).not.toBe(0);
  expect(run).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledOnce();
  expect(JSON.stringify(warn.mock.calls).includes(key)).toBe(false);
});
