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

/** A memory with nothing in it, and the key of one awaited surface. */
async function fresh() {
  const { createSurfaceMemory, surfaceKey } = await rule();
  return {
    memory: createSurfaceMemory(),
    surfaceKey,
    KEY: surfaceKey("neutral", "/harness", "chat-thread"),
  };
}

/** What Playwright rejects with when the page goes away under a look. */
const closed = () => new Error("locator.waitFor: Target page, context or browser has been closed");

/**
 * Looks over a fake harness. `drawn` says whether the surface is on the n-th
 * page load (from 1); `rendered` says the same for the harness itself. `calls`
 * records every look.
 */
function harness(drawn: (load: number) => boolean, rendered: (load: number) => boolean = () => true) {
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
      if (!drawn(load)) throw new errors.TimeoutError("locator.waitFor: Timeout 5000ms exceeded.");
    },
  };
  return { looks, calls };
}

const TWO_LOOKS = ["anchor", "surface", "reload", "anchor", "surface"];

describe("the design suite's absent-surface memory", () => {
  it("looks twice, on two fresh loads, then skips without a look or a load", async () => {
    const { memory, KEY } = await fresh();
    const first = harness(() => false);
    expect(memory.isAbsent(KEY)).toBe(false);
    await expect(memory.lookFor(KEY, first.looks)).resolves.toBe(false);
    expect(first.calls).toEqual(TWO_LOOKS);
    expect(memory.isAbsent(KEY)).toBe(true);

    const later = harness(() => true);
    await expect(memory.lookFor(KEY, later.looks)).resolves.toBe(false);
    expect(later.calls).toEqual([]);
  });

  it("runs every test of a surface that appears only on the second look, and never caches it", async () => {
    const { memory, KEY } = await fresh();
    for (let nth = 0; nth < 4; nth += 1) {
      const late = harness((load) => load >= 2);
      await expect(memory.lookFor(KEY, late.looks)).resolves.toBe(true);
      expect(late.calls).toEqual(TWO_LOOKS);
      expect(memory.isAbsent(KEY)).toBe(false);
    }
  });

  it("never caches as absent a surface that was once found present", async () => {
    const { memory, KEY } = await fresh();
    await expect(memory.lookFor(KEY, harness(() => true).looks)).resolves.toBe(true);
    await expect(memory.lookFor(KEY, harness(() => false).looks)).resolves.toBe(false);
    expect(memory.isAbsent(KEY)).toBe(false);
  });

  it.each([1, 2])("fails when the harness did not render on look %i, and remembers nothing", async (broken) => {
    const { memory, KEY } = await fresh();
    const blank = harness(
      () => false,
      (load) => load !== broken,
    );
    await expect(memory.lookFor(KEY, blank.looks)).rejects.toThrow("the harness did not render");
    expect(memory.isAbsent(KEY)).toBe(false);
  });

  it.each([1, 2])(
    "fails when the page closes during look %i, records nothing and looks again",
    async (broken) => {
      const { memory, KEY } = await fresh();
      const { looks, calls } = harness(() => false);
      const timesOut = looks.surface;
      looks.surface = async () => {
        if (calls.filter((call) => call === "anchor").length === broken) throw closed();
        await timesOut();
      };
      await expect(memory.lookFor(KEY, looks)).rejects.toThrow("has been closed");
      expect(memory.isAbsent(KEY)).toBe(false);

      const next = harness(() => false);
      await expect(memory.lookFor(KEY, next.looks)).resolves.toBe(false);
      expect(next.calls).toEqual(TWO_LOOKS);
    },
  );

  it("fails when the second load itself fails, and records nothing", async () => {
    const { memory, KEY } = await fresh();
    const { looks } = harness(() => false);
    looks.reload = async () => {
      throw closed();
    };
    await expect(memory.lookFor(KEY, looks)).rejects.toThrow("has been closed");
    expect(memory.isAbsent(KEY)).toBe(false);
  });

  it("keeps two surfaces, two packs and two routes apart", async () => {
    const { memory, surfaceKey, KEY } = await fresh();
    await memory.lookFor(KEY, harness(() => false).looks);
    for (const other of [
      surfaceKey("neutral", "/harness", "chat-composer"),
      surfaceKey("retro", "/harness", "chat-thread"),
      surfaceKey("neutral", "/harness/upload", "chat-thread"),
    ]) {
      expect(memory.isAbsent(other)).toBe(false);
      await expect(memory.lookFor(other, harness(() => true).looks)).resolves.toBe(true);
    }
    expect(memory.isAbsent(KEY)).toBe(true);
  });

  it("prints the surface and its reason on a skipped test, as before", async () => {
    const { surfaceSkipReason } = await rule();
    expect(surfaceSkipReason("chat-thread", "not on the default branch yet")).toBe(
      "chat-thread: not on the default branch yet",
    );
  });
});
