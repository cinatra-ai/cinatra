import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  resetIndexer, resolve, refresh, raise, surface, connected, rows, write, handoff, committed, selection, key, row, answers,
} from "./indexer-key-fixture";
import {
  armKnowledgeGraphKeyRefresh as arm,
  requestKnowledgeGraphKeyRefresh as request,
  withProviderChange,
} from "@/lib/knowledge-graph-key-refresh";

beforeEach(resetIndexer);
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
  vi.useFakeTimers();
  await arm(refresh, raise)();
  expect(resolve().key).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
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
    expect(resolve().key).toBe(key);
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
  await vi.advanceTimersByTimeAsync(step === "timeout" ? 10_000 : 0);
  await earlier;
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ac".repeat(32));
  if (step === "seal") expect(vi.getTimerCount()).toBe(0);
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
  surface.mockReturnValue(answers("rotation"));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(resolve().key).toBe("rotation");
  expect(vi.getTimerCount()).toBe(0);
});

it("makes up an early request before reading", async () => {
  vi.useFakeTimers();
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
  vi.useFakeTimers();
  rows.set(committed, '"first"');
  await refresh();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  arm(refresh, raise);
  surface.mockReturnValue(null);
  write.mockImplementationOnce(() => { throw new Error(key); });
  request();
  expect(resolve()).toMatchObject({ key: null, pending: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(row().state).toBe("unreadable");
  expect(resolve().key).toBeNull();
  expect(JSON.stringify(warn.mock.calls)).not.toContain(key);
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

it("recovers after a hanging read without accepting its late answer", async () => {
  vi.useFakeTimers();
  rows.set(committed, '"first"');
  await arm(refresh, raise)();
  const gate = delayRead();
  request();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(resolve()).toMatchObject({ key: null, reason: expect.stringContaining("no readable key") });
  await vi.advanceTimersByTimeAsync(5_000);
  gate.resolve("stale");
  await vi.advanceTimersByTimeAsync(0);
  expect(resolve().key).toBe(key);
  expect(vi.getTimerCount()).toBe(0);
});

it("repeats a failed clear before reading the replacement", async () => {
  vi.useFakeTimers();
  await arm(refresh, raise)();
  surface.mockReturnValue(answers("replacement"));
  const fail = () => { throw new Error(); };
  write.mockImplementationOnce(fail).mockImplementationOnce(fail).mockImplementationOnce(fail);
  request();
  await vi.advanceTimersByTimeAsync(14_999);
  expect(resolve().key).toBe(key);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(resolve().key).toBe("replacement");
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["look", "start"])("treats no key as unreadable while the connection is saved, at a %s", async (event) => {
  vi.useFakeTimers();
  rows.set(committed, '"first"');
  connected.add("first");
  const start = arm(refresh, raise);
  await start();
  surface.mockReturnValue(answers(null));
  if (event === "look") await withProviderChange(async () => {});
  else await start();
  await vi.advanceTimersByTimeAsync(0);
  // Nothing changed at a start, so the earlier key stays.
  expect(resolve().key).toBe(event === "look" ? null : key);
  surface.mockReturnValue(answers(key));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(resolve().key).toBe(key);
  expect(vi.getTimerCount()).toBe(0);

  connected.clear();
  surface.mockReturnValue(answers(null));
  request();
  await vi.advanceTimersByTimeAsync(0);
  expect(row().state).toBe("absent");
  expect(vi.getTimerCount()).toBe(0);
});

it("repeats a refresh whose result could not be stored", async () => {
  vi.useFakeTimers();
  await arm(refresh, raise)();
  surface.mockReturnValue(answers("replacement"));
  write.mockImplementationOnce((id, value) => rows.set(id, JSON.stringify(value)))
    .mockImplementationOnce(() => { throw new Error(); });
  request();
  await vi.advanceTimersByTimeAsync(0);
  expect(resolve()).toMatchObject({ key: null, pending: true });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(resolve().key).toBe("replacement");
  expect(vi.getTimerCount()).toBe(0);
});

it.each(changes)("cancels the waiting read on $change", async ({ provider, value }) => {
  vi.useFakeTimers();
  rows.set(committed, '"first"');
  await arm(refresh, raise)();
  surface.mockReturnValue(null);
  request();
  await vi.advanceTimersByTimeAsync(0);
  expect(resolve().key).toBeNull();
  expect(vi.getTimerCount()).toBe(1);
  rows.set(committed, JSON.stringify(provider));
  surface.mockReturnValue(answers(value));
  request();
  await vi.advanceTimersByTimeAsync(0);
  expect(resolve()).toMatchObject({ key: value, provider });
  expect(vi.getTimerCount()).toBe(0);
  surface.mockReturnValue(answers(key));
  await vi.advanceTimersByTimeAsync(300_000);
  expect(resolve()).toMatchObject({ key: value, provider });
});

it("backs off once per process and resets on announcement", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await arm(refresh, raise)();
  surface.mockReturnValue(null);
  for (let i = 0; i < 3; i++) {
    request();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(1);
  }
  expect(warn).toHaveBeenCalledTimes(3);
  const raw = rows.get(handoff);
  write.mockClear();
  warn.mockClear();
  for (const seconds of [10, 20, 40, 80, 160, 300, 300]) {
    expect(vi.getTimerCount()).toBe(1);
    const start = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - start).toBe(seconds * 1000);
    expect(resolve().key).toBeNull();
    expect(rows.get(handoff)).toBe(raw);
  }
  expect(write).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  request();
  await vi.advanceTimersByTimeAsync(0);
  surface.mockReturnValue(answers(key));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(resolve().key).toBe(key);
  expect(vi.getTimerCount()).toBe(0);
});

it("releases a thenable once and announces its late settlement", async () => {
  vi.useFakeTimers();
  await arm(refresh, raise)();
  const gate = Promise.withResolvers<void>();
  const change = withProviderChange(() => ({ then: gate.promise.then.bind(gate.promise) }));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(resolve()).toMatchObject({ key: null, pending: true });
  await vi.advanceTimersByTimeAsync(1);
  expect(resolve().key).toBe(key);
  const other = Promise.withResolvers<void>();
  const second = withProviderChange(() => other.promise);
  const generation = row().generation;
  surface.mockReturnValue(answers(null));
  gate.resolve();
  await change;
  expect(row().generation).not.toBe(generation);
  await vi.advanceTimersByTimeAsync(0);
  expect(resolve()).toMatchObject({ key: null, pending: true });
  other.resolve();
  await second;
  await vi.advanceTimersByTimeAsync(0);
  expect(resolve()).toMatchObject({ key: null, reason: expect.stringContaining("no extraction key") });
});
