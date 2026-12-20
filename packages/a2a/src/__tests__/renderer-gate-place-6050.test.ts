import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6050: the place of a run's gates. A gate named by its node keeps the
// place of its first visit, whatever task a later visit opens; a gate without
// one takes a place for each task, as before. The store stands in for Redis and
// outlives the loaded module, as Redis outlives a host process.

// red-first-expect: a later visit keeps the place of the first
// red-first-pin: a task already in the list keeps its place, with or without its node
// red-first-pin: without a node each new task takes the next place
// red-first-pin: a task asked for with its node and then without it keeps one place
// red-first-pin: a task first placed without its node gives its place to the node for the next visit

const store = vi.hoisted(() => ({ lists: new Map<string, string[]>(), values: new Map<string, string>(), expired: [] as Array<[string, number]> }));
vi.mock("ioredis", () => {
  class FakeRedis {
    async lrange(key: string) { return [...(store.lists.get(key) ?? [])]; }
    async rpush(key: string, value: string) { return store.lists.set(key, [...(store.lists.get(key) ?? []), value]).get(key)!.length; }
    async expire(key: string, seconds: number) { store.expired.push([key, seconds]); return 1; }
    async set(key: string, value: string) { store.values.set(key, value); return "OK"; }
    async get(key: string) { return store.values.get(key) ?? null; }
    async quit() { return "OK"; }
    on() { return this; }
  }
  return { Redis: FakeRedis, default: FakeRedis };
});

let log: typeof import("../event-log");
/** A newly loaded module: what a host process knows after a restart. */
async function restart(): Promise<void> {
  vi.resetModules();
  log = await import("../event-log");
}
const place = (task: string, node?: string, run = "run-1") => log.getOrAddWayflowRendererGateIndex(run, task, node);
const again = "a later visit keeps the place of the first";

beforeEach(async () => {
  store.lists.clear();
  store.values.clear();
  store.expired.length = 0;
  await restart();
});
afterAll(() => {
  vi.doUnmock("ioredis");
  vi.resetModules();
});

describe("cinatra#6050: the place of a gate that is visited again", () => {
  it("is the place of its first visit, and the next gate takes the next one", async () => {
    const seen = [await place("t1", "pick"), await place("t2", "pick"), await place("t3", "pick"), await place("t4"), await place("t5")];
    expect(seen, again).toEqual([0, 0, 0, 1, 2]);
  });

  it("holds after a restart of the host", async () => {
    await place("t0");
    await place("t1", "pick");
    await restart();
    const seen = [await place("t2", "pick"), await place("t3")];
    expect(seen, again).toEqual([1, 2]);
  });

  it("is kept for each run on its own", async () => {
    const seen = [
      await place("a1", "pick"), await place("b1", undefined, "run-2"), await place("b2", "pick", "run-2"),
      await place("a2", "pick"), await place("b3", "pick", "run-2"),
    ];
    expect(seen, again).toEqual([0, 0, 1, 0, 1]);
  });

  it("leads each visit's task to its run, and keeps the list for its full time from the last visit", async () => {
    await place("t1", "pick");
    store.expired.length = 0;
    expect(await place("t2", "pick"), again).toBe(0);
    expect(store.values.get("cinatra:wayflow:task-run:t2")).toBe("run-1");
    expect(store.expired).toContainEqual(["cinatra:wayflow:renderer-gates:run-1", 7 * 24 * 3600]);
  });

  it("a task already in the list keeps its place, with or without its node", async () => {
    // t2 was recorded by a host that did not know the node.
    const seen = [await place("t1"), await place("t2"), await place("t2", "pick"), await place("t2"), await place("t1")];
    expect(seen).toEqual([0, 1, 1, 1, 0]);
  });

  it("without a node each new task takes the next place", async () => {
    expect([await place("t1"), await place("t2"), await place("t3"), await place("t2")]).toEqual([0, 1, 2, 1]);
  });
});

describe("cinatra#6050: one task and one node are one place, whichever is known first", () => {
  it("a task asked for with its node and then without it keeps one place", async () => {
    // The first visit, and a later one: each is asked for with the node and then without it, as when
    // a host that checks the node's claim answers again after one that did not.
    const seen = [
      await place("t1", "pick"), await place("t1"),
      await place("t2", "pick"), await place("t2"),
      await place("t3"),
    ];
    expect(seen, "one place for each task").toEqual([0, 0, 0, 0, 1]);
  });

  it("holds after a restart between the two calls", async () => {
    await place("t1", "pick");
    await place("t2", "pick");
    await restart();
    const seen = [await place("t1"), await place("t2"), await place("t3", "pick"), await place("t4")];
    expect(seen, again).toEqual([0, 0, 0, 1]);
  });

  it("a task first placed without its node gives its place to the node for the next visit", async () => {
    const seen = [await place("t0"), await place("t1"), await place("t1", "pick"), await place("t2", "pick"), await place("t3")];
    expect(seen, again).toEqual([0, 1, 1, 1, 2]);
  });

  it("holds after a restart between the two calls, for a task first placed without its node", async () => {
    await place("t1");
    await restart();
    await place("t1", "pick");
    await restart();
    expect([await place("t2", "pick"), await place("t2"), await place("t3")]).toEqual([0, 0, 1]);
  });

  it("a task keeps its own place when another node already holds a different one", async () => {
    // t1 was placed without its node; t2 then opened the node's place; t1 comes again with the node.
    const seen = [await place("t1"), await place("t2", "pick"), await place("t1", "pick"), await place("t3", "pick")];
    expect(seen).toEqual([0, 1, 0, 1]);
  });
});
