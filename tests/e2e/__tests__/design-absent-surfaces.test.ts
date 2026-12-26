// The memory behind the design suite's mount guard (cinatra#6974): when a
// surface is looked for, when it is skipped without a page load, and that a
// harness which did not render is never read as an absent surface. No browser:
// the looks are doubles.

import { errors } from "@playwright/test";
import { describe, expect, it } from "vitest";

import type { SurfaceLooks } from "../config/design-absent-surfaces";

type Rule = typeof import("../config/design-absent-surfaces");

/** The rule, loaded inside a test: where the module does not exist yet, the
 *  file still loads and each test fails by an assertion that names it. */
async function rule(): Promise<Rule> {
  let loaded: Rule | null = null;
  let reason = "";
  try {
    loaded = await import("../config/design-absent-surfaces");
  } catch (error) {
    reason = ` (${String(error)})`;
  }
  expect(loaded, `tests/e2e/config/design-absent-surfaces.ts loads${reason}`).not.toBeNull();
  return loaded!;
}

const PAGE = JSON.stringify(["neutral", "/harness"]);

/** An awaited surface that nothing records as drawn, unless the test says so. */
const awaited = (id: string, over: { page?: string; drawn?: boolean } = {}) => ({
  page: PAGE,
  id,
  drawn: false,
  ...over,
});

/** A memory with nothing in it. */
async function fresh() {
  return (await rule()).createSurfaceMemory();
}

/** What Playwright rejects with when the page goes away under a look. */
const closed = () => new Error("locator.waitFor: Target page, context or browser has been closed");

/**
 * Looks over a fake harness. `on` names the surfaces of the n-th page load
 * (from 1); `rendered` says whether the harness itself rendered on it. `calls`
 * records every look.
 */
function harness(on: (load: number) => string[], rendered: (load: number) => boolean = () => true, id = "chat-thread") {
  let load = 1;
  const calls: string[] = [];
  const looks: SurfaceLooks = {
    reload: async () => {
      load += 1;
      calls.push("reload");
    },
    anchor: async () => {
      calls.push("anchor");
      if (!rendered(load)) throw new Error("the harness did not render");
    },
    surface: async () => {
      calls.push("surface");
      if (!on(load).includes(id)) throw new errors.TimeoutError("locator.waitFor: Timeout 5000ms exceeded.");
    },
    shown: async () => {
      calls.push("shown");
      return on(load);
    },
  };
  return { looks, calls };
}

const TWO_MISSES = ["anchor", "surface", "shown", "reload", "anchor", "surface", "shown"];

describe("the design suite's absent-surface memory", () => {
  it("looks for an undrawn surface on two fresh loads, then skips others it did not show at once", async () => {
    const memory = await fresh();
    const first = harness(() => ["status-pills"]);
    expect(memory.isAbsent(awaited("chat-thread"))).toBe(false);
    await expect(memory.lookFor(awaited("chat-thread"), first.looks)).resolves.toBe(false);
    expect(first.calls).toEqual(TWO_MISSES);

    for (const id of ["chat-thread", "chat-composer"]) {
      const later = harness(() => [id], undefined, id);
      expect(memory.isAbsent(awaited(id))).toBe(true);
      await expect(memory.lookFor(awaited(id), later.looks)).resolves.toBe(false);
      expect(later.calls).toEqual([]);
    }
  });

  it("fails on a drawn surface that both loads miss, before and after the list exists", async () => {
    const memory = await fresh();
    const drawn = awaited("chat-thread", { drawn: true });
    const missing = harness(() => ["status-pills"]);
    await expect(memory.lookFor(drawn, missing.looks)).rejects.toThrow("records this surface as drawn");
    expect(missing.calls).toEqual(TWO_MISSES);

    await memory.lookFor(awaited("chat-composer"), harness(() => ["status-pills"], undefined, "chat-composer").looks);
    expect(memory.isAbsent(drawn)).toBe(false);
    const again = harness(() => ["status-pills"]);
    await expect(memory.lookFor(drawn, again.looks)).rejects.toThrow("records this surface as drawn");
    expect(again.calls).toEqual(TWO_MISSES);
  });

  it("runs a surface that appears only on the second load", async () => {
    const memory = await fresh();
    for (const drawn of [false, true]) {
      const late = harness((load) => (load >= 2 ? ["chat-thread"] : []));
      await expect(memory.lookFor(awaited("chat-thread", { drawn }), late.looks)).resolves.toBe(true);
    }
  });

  it("still looks for a surface that the two loads of the list showed", async () => {
    const memory = await fresh();
    await memory.lookFor(awaited("chat-composer"), harness(() => ["chat-thread"], undefined, "chat-composer").looks);
    const listed = harness(() => ["chat-thread"]);
    expect(memory.isAbsent(awaited("chat-thread"))).toBe(false);
    await expect(memory.lookFor(awaited("chat-thread"), listed.looks)).resolves.toBe(true);
  });

  it("never skips a surface that was once found present", async () => {
    const memory = await fresh();
    await expect(memory.lookFor(awaited("chat-thread"), harness(() => ["chat-thread"]).looks)).resolves.toBe(true);
    await memory.lookFor(awaited("chat-composer"), harness(() => [], undefined, "chat-composer").looks);
    expect(memory.isAbsent(awaited("chat-thread"))).toBe(false);
  });

  it.each([1, 2])("fails when the harness did not render on look %i, and keeps no list", async (broken) => {
    const memory = await fresh();
    const blank = harness(
      () => [],
      (load) => load !== broken,
    );
    await expect(memory.lookFor(awaited("chat-thread"), blank.looks)).rejects.toThrow("the harness did not render");
    expect(memory.isAbsent(awaited("chat-composer"))).toBe(false);
  });

  it.each([
    ["the first look", "surface", 1],
    ["the second look", "surface", 2],
    ["the first list", "shown", 1],
    ["the second list", "shown", 2],
    ["the second load", "reload", 1],
  ] as const)("fails when the page closes at %s, and keeps no list", async (_at, step, broken) => {
    const memory = await fresh();
    const { looks, calls } = harness(() => []);
    const real = looks[step];
    let seen = 0;
    looks[step] = (async () => {
      seen += 1;
      if (seen === broken) throw closed();
      return real();
    }) as never;
    await expect(memory.lookFor(awaited("chat-thread"), looks)).rejects.toThrow("has been closed");
    expect(calls.length).toBeLessThan(TWO_MISSES.length);
    expect(memory.isAbsent(awaited("chat-thread"))).toBe(false);
    expect(memory.isAbsent(awaited("chat-composer"))).toBe(false);
  });

  it("keeps one list per pack and route", async () => {
    const { pageKey } = await rule();
    const memory = await fresh();
    await memory.lookFor(awaited("chat-thread"), harness(() => []).looks);
    for (const page of [pageKey("retro", "/harness"), pageKey("neutral", "/harness/upload")]) {
      expect(memory.isAbsent(awaited("chat-thread", { page }))).toBe(false);
    }
    expect(memory.isAbsent(awaited("chat-thread", { page: pageKey("neutral", "/harness") }))).toBe(true);
  });

  it("reads the drawn surfaces from the testid contract", async () => {
    const { drawnSurfaces } = await rule();
    const drawn = drawnSurfaces({ surfaces: { "status-pills": {} } });
    expect([drawn.has("status-pills"), drawn.has("chat-thread")]).toEqual([true, false]);
  });

  it("counts a mount written in the harness source as drawn", async () => {
    const { drawnSurfaces } = await rule();
    const source = [
      '<div data-surface-id="chat-thread" />',
      '<div data-surface-id={"chat-composer"} />',
      "<div data-surface-id={fixture.surface} />",
    ].join("\n");
    const drawn = drawnSurfaces({ surfaces: {} }, [source]);
    expect([...drawn].sort()).toEqual(["chat-composer", "chat-thread"]);
  });

  it("prints the surface and its reason on a skipped test, as before", async () => {
    const { surfaceSkipReason } = await rule();
    expect(surfaceSkipReason("chat-thread", "not on the default branch yet")).toBe(
      "chat-thread: not on the default branch yet",
    );
  });
});
