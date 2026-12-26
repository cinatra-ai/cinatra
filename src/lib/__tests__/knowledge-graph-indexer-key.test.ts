import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveKnowledgeGraphProviderKey as resolve } from "@/lib/knowledge-graph-indexing";

import { refreshKnowledgeGraphIndexerKey as refresh, raiseKnowledgeGraphIndexerKey as raise } from "@/lib/knowledge-graph-indexer-key";
import {
  armKnowledgeGraphKeyRefresh as arm,
  requestKnowledgeGraphKeyRefresh as request,
  withProviderChange,
} from "@/lib/knowledge-graph-key-refresh";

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

const handoff = "knowledge_graph_indexer_key";
const committed = "connector_config:llm_default_provider";
const selection = "connector_config:setup_provider_selection";
const key = "sk-fake-stored-2582";
const row = () => JSON.parse(rows.get(handoff)!);
const answers = (value: string | null) => ({ getConfiguredAPIKey: async () => value });

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ac".repeat(32));
  Reflect.deleteProperty(globalThis, Symbol.for("cinatra.knowledge-graph-key-refresh"));
  rows.clear();
  write.mockClear();
  surface.mockReset().mockReturnValue(answers(key));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("uses the wizard until commit, seals by provider and skips unchanged writes", async () => {
  rows.set(selection, '"second"');
  await expect(refresh()).resolves.toBeUndefined();
  expect(surface.mock.calls).toEqual([["second"]]);
  expect(rows.get(handoff)).not.toContain(key);
  expect(resolve()).toMatchObject({ key, provider: "second" });
  await refresh();
  expect(write).toHaveBeenCalledTimes(2);
  rows.set(committed, '"first"');
  await refresh();
  expect(resolve()).toMatchObject({ key, provider: "first" });
  rows.delete(committed);
  rows.set(handoff, JSON.stringify({ ...row(), provider: "second" }));
  expect(resolve()).toMatchObject({ key: null, storedReadFailed: true });
});

it.each([null, "   "])("clears a disconnected binding without trying another key (%s)", async (value) => {
  rows.set(committed, '"second"');
  await refresh();
  surface.mockClear().mockReturnValue(answers(value));
  await refresh();
  expect(surface.mock.calls).toEqual([["second"]]);
  expect(row()).toMatchObject({ provider: "second", state: "absent" });
});

it("removes a key for an unsupported selection without asking any connector", async () => {
  await refresh();
  rows.set(selection, '"third"');
  surface.mockClear();
  await refresh();
  await refresh();
  expect(surface).not.toHaveBeenCalled();
  expect(row()).toMatchObject({ provider: "third", state: "unsupported" });
  expect(write).toHaveBeenCalledTimes(3);
});

it.each([null, {}, { getConfiguredAPIKey: () => { throw new Error(key); } }])(
  "preserves only the same provider on failure %#", async (missing) => {
    const logs = (["warn", "log", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    rows.set(committed, '"first"');
    await refresh();
    surface.mockReturnValue(missing);
    await refresh();
    expect(write).toHaveBeenCalledTimes(2);
    expect(logs[0]).toHaveBeenCalledWith(expect.stringContaining("previous key remains stored"));
    rows.set(committed, '"second"');
    await refresh();
    expect(row()).toMatchObject({ provider: "second", state: "unreadable" });
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(key);
  },
);

it("does nothing when either binding cannot be read", async () => {
  await refresh();
  for (const id of [selection, committed]) {
    rows.set(id, "{");
    await refresh();
    expect(resolve()).toMatchObject({ key: null, storedReadFailed: true });
    rows.delete(id);
  }
  expect(write).toHaveBeenCalledTimes(2);
  expect(resolve().key).toBe(key);
});

it("tries unbound providers in order and distinguishes missing keys from failed reads", async () => {
  await refresh();
  expect(surface.mock.calls).toEqual([["first"]]);
  surface.mockClear().mockReturnValueOnce(null);
  await refresh();
  expect(surface.mock.calls).toEqual([["first"]]);
  expect(resolve()).toMatchObject({ provider: "first", key });
  surface.mockClear().mockImplementation((id) => answers(id === "first" ? null : key));
  await refresh();
  expect(surface.mock.calls).toEqual([["first"], ["second"]]);
  expect(resolve()).toMatchObject({ provider: "second", key });
  surface.mockReturnValue(answers(null));
  await refresh();
  expect(row()).toMatchObject({ state: "absent", provider: null });
  surface.mockImplementation((id) => id === "first" ? {} : answers(null));
  await refresh();
  expect(row()).toMatchObject({ state: "unreadable", provider: null });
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
  expect(write).toHaveBeenCalledTimes(4);
  expect(JSON.stringify(write.mock.calls)).not.toContain(rotated);
});

function delayRead() {
  const gate = Promise.withResolvers<string | null>();
  surface.mockReturnValueOnce({ getConfiguredAPIKey: () => gate.promise });
  return gate;
}

it.each(["missing", "absent", "pending", "configured"])("a late key cannot undo a disconnect from %s", async (initial) => {
  rows.set(committed, '"first"');
  if (initial === "pending") raise();
  if (initial === "absent" || initial === "configured") {
    surface.mockReturnValue(answers(initial === "absent" ? null : key));
    await refresh();
  }
  const gate = delayRead();
  const late = refresh();
  const generation = row().generation;
  raise();
  expect(row().generation).not.toBe(generation);
  expect(resolve()).toMatchObject({ pending: true, key: null });
  surface.mockReturnValue(answers(null));
  await refresh(false);
  expect(row().state).toBe("absent");
  expect(resolve().key).toBeNull();
  write.mockClear();
  gate.resolve("rotation");
  await late;
  expect(row()).toMatchObject({ provider: "first", state: "absent" });
  expect(resolve().key).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

const changes = [
  { change: "disconnect", provider: "first", value: null },
  { change: "switch", provider: "second", value: "other" },
  { change: "replace", provider: "first", value: "replacement" },
];
const cases = changes.flatMap((change) => ["before", "during", "after"].flatMap((order) =>
  ["none", "connector", "timeout", "seal"].filter((step) => change.value || step !== "seal")
    .map((step) => ({ ...change, order, step }))));

it.each(cases)("$change $order a read, failure: $step", async ({ order, provider, value, step }) => {
  vi.useFakeTimers();
  rows.set(committed, '"first"');
  await refresh();
  expect(resolve().key).toBe(key);
  const start = arm(refresh, raise);
  const gate = delayRead();
  const earlier = order === "before" ? undefined : start();
  if (earlier) expect(resolve().key).toBe(key);
  if (order === "after") {
    gate.resolve("earlier");
    await earlier;
    expect(resolve().key).toBe("earlier");
  }
  const current = order === "before" ? gate : delayRead();
  rows.set(committed, JSON.stringify(provider));
  request();
  const generation = row().generation;
  expect(resolve()).toMatchObject({ key: null, pending: true, provider });
  if (order === "during") {
    gate.resolve("earlier");
    await vi.advanceTimersByTimeAsync(0);
    expect(resolve()).toMatchObject({ key: null, pending: true, provider });
  }
  if (step === "seal") vi.stubEnv("CINATRA_ENCRYPTION_KEY", "");
  if (step === "connector") current.reject(new Error(key));
  else if (step !== "timeout") current.resolve(value);
  await vi.advanceTimersByTimeAsync(10_000);
  await earlier;
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ac".repeat(32));
  expect(row()).toMatchObject({ generation, state: step !== "none" ? "unreadable" : value ? "configured" : "absent" });
  expect(resolve()).toMatchObject({ key: step === "none" ? value : null, provider, storedReadFailed: false });
});

it("raises twice during one read and reads only the last choice", async () => {
  const gate = delayRead();
  const boot = arm(refresh, raise)();
  for (const id of ["second", "first"]) {
    const generation = row().generation;
    rows.set(committed, JSON.stringify(id));
    request();
    expect(row().generation).not.toBe(generation);
    expect(resolve()).toMatchObject({ key: null, provider: id, pending: true });
  }
  gate.resolve("old");
  await boot;
  expect(surface).toHaveBeenCalledTimes(2);
  expect(resolve().key).toBe(key);
});

it.each(["disconnect", "connector", "timeout", "seal"])("loses the swap to another process after %s", async (step) => {
  vi.useFakeTimers();
  rows.set(committed, '"first"');
  vi.resetModules();
  const other = await import("@/lib/knowledge-graph-indexer-key");
  const gate = delayRead();
  const late = refresh();
  other.raiseKnowledgeGraphIndexerKey();
  expect(resolve().key).toBeNull();
  await other.refreshKnowledgeGraphIndexerKey(false);
  expect(resolve().key).toBe(key);
  if (step === "seal") vi.stubEnv("CINATRA_ENCRYPTION_KEY", "");
  if (step === "connector") gate.reject(new Error(key));
  else if (step !== "timeout") gate.resolve(step === "seal" ? "stale" : null);
  await vi.advanceTimersByTimeAsync(10_000);
  await late;
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ac".repeat(32));
  expect(surface).toHaveBeenCalledTimes(2);
  expect(resolve().key).toBe(key);
});

it("does not overwrite a winner in the same generation", async () => {
  const gate = delayRead();
  const late = refresh();
  await refresh();
  expect(resolve().key).toBe(key);
  gate.resolve("late");
  await late;
  expect(resolve().key).toBe(key);
  expect(surface).toHaveBeenCalledTimes(2);
});

it("refuses a changed choice before its announcement and rereads it", async () => {
  await refresh();
  const generation = row().generation;
  const gate = delayRead();
  const late = refresh();
  rows.set(committed, '"second"');
  expect(resolve()).toMatchObject({ key: null, storedReadFailed: false, reason: expect.stringContaining("changed") });
  surface.mockReturnValue(answers("other"));
  gate.resolve(key);
  await late;
  expect(row().generation).not.toBe(generation);
  expect(resolve()).toMatchObject({ provider: "second", key: "other" });
});

it("keeps the same key on a startup timeout", async () => {
  vi.useFakeTimers();
  await refresh();
  delayRead();
  const boot = arm(refresh, raise)();
  await vi.advanceTimersByTimeAsync(10_000);
  await boot;
  expect(resolve().key).toBe(key);
});

it("makes up an early request before reading", async () => {
  await refresh();
  request();
  surface.mockReturnValue(null);
  const start = arm(refresh, raise);
  expect(resolve()).toMatchObject({ key: null, pending: true });
  await start();
  expect(resolve().key).toBeNull();
  expect(row().state).toBe("unreadable");
});

it("retries a failed raise before reading and logs no details", async () => {
  rows.set(committed, '"first"');
  await refresh();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  arm(refresh, raise);
  surface.mockReturnValue(null);
  write.mockImplementationOnce(() => { throw new Error(key); });
  request();
  expect(resolve()).toMatchObject({ key: null, pending: true });
  await vi.waitFor(() => expect(row().state).toBe("unreadable"));
  expect(resolve().key).toBeNull();
  expect(warn.mock.calls).toEqual([["[graphiti] Could not clear the indexer key."]]);
});

it("clears before a slow change and again on failure", async () => {
  await refresh();
  const earlier = delayRead();
  const boot = arm(refresh, raise)();
  request();
  const gate = Promise.withResolvers<void>();
  const change = withProviderChange(() => gate.promise);
  const generation = row().generation;
  expect(resolve()).toMatchObject({ key: null, pending: true });
  earlier.resolve("stale");
  await boot;
  expect(resolve()).toMatchObject({ key: null, pending: true });
  surface.mockReturnValue(answers(null));
  gate.reject(new Error("failed"));
  await expect(change).rejects.toThrow("failed");
  expect(row().generation).not.toBe(generation);
  expect(resolve().key).toBeNull();
});
