// cinatra#7965: the looks at the messages that wait use few connections to the database. That
// a silent one leaves the others to the pages is asked with a real Postgres in
// `src/lib/__tests__/waiting-messages-7965.integration.test.ts`.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { amongFewReads } = (await import("@/lib/assistant-runtime/few-reads")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/few-reads");

/** Reads that end when the test says so, in the order in which they began. */
const begun: { name: string; end: () => void; fail: () => void }[] = [];
const names = () => begun.map(({ name }) => name);
function read(name: string): Promise<string> {
  expect(amongFewReads, "the reads of the looks are counted").toBeTypeOf("function");
  return amongFewReads(() => new Promise((resolve, reject) => {
    begun.push({ name, end: () => resolve(name), fail: () => reject(new Error(`${name} failed`)) });
  }));
}

beforeEach(() => {
  vi.useFakeTimers();
  begun.length = 0;
});
afterEach(() => vi.useRealTimers());

it("does two reads at a time, and the next one in its turn when one ends or fails", async () => {
  const all = ["a", "b", "c", "d"].map(read);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(names()).toEqual(["a", "b"]);
  begun[1]!.end();
  expect(await all[1]).toBe("b");
  expect(names()).toEqual(["a", "b", "c"]);
  begun[0]!.fail();
  await expect(all[0]).rejects.toThrow("a failed");
  expect(names()).toEqual(["a", "b", "c", "d"]);
  // Who had to wait and got a place keeps it, however long the read is.
  await vi.advanceTimersByTimeAsync(60_000);
  for (const { end } of begun.slice(2)) end();
  expect(await Promise.all(all.slice(2))).toEqual(["c", "d"]);
});

it("counts them together when the module is loaded twice", async () => {
  const first = ["a", "b"].map(read);
  vi.resetModules();
  const again = await import("@/lib/assistant-runtime/few-reads");
  const third = again.amongFewReads(async () => "c");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(names()).toEqual(["a", "b"]);
  expect(await Promise.race([third, Promise.resolve("waits")])).toBe("waits");
  for (const { end } of begun) end();
  expect(await Promise.all([...first, third])).toEqual(["a", "b", "c"]);
});

it("gives up after 4 seconds when both hang, and goes on when one comes back", async () => {
  const hanging = ["h-1", "h-2"].map(read);
  for (let round = 0; round < 3; round += 1) {
    const told = expect(read("late")).rejects.toThrow("2 earlier reads have not come back from the database");
    await vi.advanceTimersByTimeAsync(4_000);
    await told;
  }
  expect(names()).toEqual(["h-1", "h-2"]);
  begun[0]!.end();
  await hanging[0];
  const next = read("next");
  expect(names()).toEqual(["h-1", "h-2", "next"]);
  for (const { end } of begun) end();
  expect(await Promise.all([...hanging, next])).toEqual(["h-1", "h-2", "next"]);
});
