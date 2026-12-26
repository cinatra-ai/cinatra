import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveKnowledgeGraphProviderKey as resolve } from "@/lib/knowledge-graph-indexing";

vi.mock("server-only", () => ({}));
vi.mock("../../../docker/graphiti/extraction-providers.json", () => ({ default: ["first", "second"] }));
const surface = vi.hoisted(() => vi.fn());
vi.mock("@/lib/llm-provider-surfaces", () => ({ getLlmProviderSurface: surface }));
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

const { refreshKnowledgeGraphIndexerKey: refresh } =
  await import("@/lib/knowledge-graph-indexer-key").catch(() => ({}) as never);

const handoff = "knowledge_graph_indexer_key";
const committed = "connector_config:llm_default_provider";
const selection = "connector_config:setup_provider_selection";
const key = "sk-fake-stored-2582";
const row = () => JSON.parse(rows.get(handoff)!);
const answers = (value: string | null) => ({ getConfiguredAPIKey: async () => value });

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ac".repeat(32));
  rows.clear();
  write.mockClear();
  surface.mockReset().mockReturnValue(answers(key));
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("has a writer for the row", () => {
  expect(refresh).toBeTypeOf("function");
});

it("uses the wizard until commit, seals by provider and skips unchanged writes", async () => {
  rows.set(selection, '"second"');
  await expect(refresh()).resolves.toBeUndefined();
  expect(surface.mock.calls).toEqual([["second"], ["second"]]);
  expect(rows.get(handoff)).not.toContain(key);
  expect(resolve()).toMatchObject({ key, provider: "second" });
  await refresh();
  expect(write).toHaveBeenCalledTimes(1);
  rows.set(committed, '"first"');
  await refresh();
  expect(resolve()).toMatchObject({ key, provider: "first" });
  rows.set(handoff, JSON.stringify({ ...row(), provider: "second" }));
  expect(resolve()).toMatchObject({ key: null, storedReadFailed: true });
});

it.each([null, "   "])("clears a disconnected binding without trying another key (%s)", async (value) => {
  rows.set(committed, '"second"');
  await refresh();
  surface.mockClear().mockReturnValue(answers(value));
  await refresh();
  expect(surface.mock.calls).toEqual([["second"], ["second"]]);
  expect(row()).toEqual({ provider: "second", state: "absent" });
});

it("removes a key for an unsupported selection without asking any connector", async () => {
  await refresh();
  rows.set(selection, '"third"');
  surface.mockClear();
  await refresh();
  await refresh();
  expect(surface).not.toHaveBeenCalled();
  expect(row()).toEqual({ provider: "third", state: "unsupported" });
  expect(write).toHaveBeenCalledTimes(2);
});

it.each([null, {}, { getConfiguredAPIKey: () => { throw new Error(key); } }])(
  "preserves only the same provider on failure %#", async (missing) => {
    const logs = (["warn", "log", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    rows.set(committed, '"first"');
    await refresh();
    surface.mockReturnValue(missing);
    await refresh();
    expect(write).toHaveBeenCalledTimes(1);
    expect(logs[0]).toHaveBeenCalledWith(expect.stringContaining("previous key remains stored"));
    rows.set(committed, '"second"');
    await refresh();
    expect(row()).toEqual({ provider: "second", state: "unreadable" });
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(key);
  },
);

it("does nothing when either binding cannot be read", async () => {
  await refresh();
  for (const id of [selection, committed]) {
    rows.set(id, "{");
    await refresh();
    rows.delete(id);
  }
  expect(write).toHaveBeenCalledTimes(1);
  expect(resolve().key).toBe(key);
});

it("tries unbound providers in order and distinguishes missing keys from failed reads", async () => {
  await refresh();
  expect(surface.mock.calls).toEqual([["first"], ["first"]]);
  surface.mockClear().mockReturnValueOnce(null);
  await refresh();
  expect(surface.mock.calls).toEqual([["first"]]);
  expect(resolve()).toMatchObject({ provider: "first", key });
  surface.mockClear().mockImplementation((id) => answers(id === "first" ? null : key));
  await refresh();
  expect(surface.mock.calls).toEqual([["first"], ["second"], ["first"], ["second"]]);
  expect(resolve()).toMatchObject({ provider: "second", key });
  surface.mockReturnValue(answers(null));
  await refresh();
  expect(row()).toEqual({ state: "absent", provider: null });
  surface.mockImplementation((id) => id === "first" ? {} : answers(null));
  await refresh();
  expect(row()).toEqual({ state: "unreadable", provider: null });
});

it("writes a rotation and repairs a seal that no longer opens", async () => {
  await refresh();
  const rotated = "sk-fake-rotated-2582";
  surface.mockReturnValue(answers(rotated));
  await refresh();
  expect(resolve().key).toBe(rotated);
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "bc".repeat(32));
  expect(resolve().storedReadFailed).toBe(true);
  await refresh();
  expect(resolve().key).toBe(rotated);
  expect(write).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(write.mock.calls)).not.toContain(rotated);
});

it("discards a late answer if the binding changed", async () => {
  const gate = Promise.withResolvers<string>();
  surface.mockReturnValue({ getConfiguredAPIKey: () => gate.promise });
  const pending = refresh();
  rows.set(committed, '"second"');
  gate.resolve(key);
  await pending;
  expect(write).toHaveBeenCalledOnce();
  expect(row().provider).toBe("second");
});

it("removes the previous provider when a new key cannot be sealed", async () => {
  await refresh();
  rows.set(committed, '"second"');
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "");
  await refresh();
  expect(row()).toEqual({ provider: "second", state: "unreadable" });
});

it("counts a connector that never answers as unreadable", async () => {
  vi.useFakeTimers();
  try {
    rows.set(committed, '"first"');
    surface.mockReturnValue({ getConfiguredAPIKey: () => new Promise(() => {}) });
    const pending = refresh();
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;
    expect(row()).toEqual({ provider: "first", state: "unreadable" });
  } finally {
    vi.useRealTimers();
  }
});

it.each(["missing", "absent", "configured"])("a late key cannot undo a disconnect from %s", async (initial) => {
  rows.set(committed, '"first"');
  if (initial !== "missing") {
    surface.mockReturnValue(answers(initial === "absent" ? null : key));
    await refresh();
  }
  const gate = Promise.withResolvers<string>();
  surface.mockReturnValueOnce({ getConfiguredAPIKey: () => gate.promise }).mockReturnValue(answers(null));
  const pending = refresh();
  await refresh();
  write.mockClear();
  gate.resolve("rotation");
  await pending;
  expect(row()).toEqual({ provider: "first", state: "absent" });
  if (initial !== "absent") expect(write).not.toHaveBeenCalled();
});

it("a late disconnect cannot undo a reconnect", async () => {
  rows.set(committed, '"first"');
  await refresh();
  const gate = Promise.withResolvers<null>();
  surface.mockReturnValueOnce({ getConfiguredAPIKey: () => gate.promise }).mockReturnValue(answers("rotation"));
  const pending = refresh();
  await refresh();
  gate.resolve(null);
  await pending;
  expect(resolve().key === "rotation").toBe(true);
});

it("rechecks the connector after losing a comparison", async () => {
  rows.set(committed, '"first"');
  await refresh();
  const gate = Promise.withResolvers<string>();
  surface.mockReturnValueOnce({ getConfiguredAPIKey: () => gate.promise }).mockReturnValue(answers("rotation"));
  const pending = refresh();
  await refresh();
  surface.mockReturnValue(answers(null));
  gate.resolve("rotation");
  await pending;
  expect(row()).toEqual({ provider: "first", state: "absent" });
});
