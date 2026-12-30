// The force-delete of runs gives the log of every run it deletes the expiry of an ended run.
import { afterEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const expired = vi.hoisted(() => [] as string[]);
const failing = vi.hoisted(() => new Set<string>());
vi.mock("@cinatra-ai/a2a", () => ({
  expireRunStream: async (runId: string) => {
    if (failing.has(runId)) throw new Error("made-up event log failure");
    expired.push(runId);
  },
}));
/** More runs than the list of reported ids holds. */
const ids = vi.hoisted(() => Array.from({ length: 5_101 }, (_, i) => "run-" + i));
vi.mock("../db", () => {
  const answer = (rows: unknown[]) => {
    const step: Record<string, unknown> = {};
    for (const name of ["from", "where", "orderBy", "limit"]) step[name] = () => step;
    step.returning = async () => ids.map((id) => ({ id }));
    step.then = (done: (value: unknown) => unknown) => Promise.resolve(rows).then(done);
    return step;
  };
  const tx = {
    select: () => answer([]),
    delete: () => answer(Object.assign([], { rowCount: 0 })),
    execute: async () => ({ rows: [], rowCount: 0 }),
  };
  return { db: { transaction: async (run: (t: typeof tx) => unknown) => run(tx) } };
});

import { removeReferencingRunRows } from "../store-force-delete-runs";

afterEach(() => {
  expired.length = 0;
  failing.clear();
});

it("sets the expiry on the log of every deleted run, also beyond the reported bound", async () => {
  expect((await removeReferencingRunRows("tpl-made-up")).agent_runs).toBe(ids.length);
  await vi.waitFor(() => expect(expired).toHaveLength(ids.length));
  expect([...expired].sort()).toEqual([...ids].sort());
});

it("goes on and tells of it where the expiry cannot be set", async () => {
  const told = vi.spyOn(console, "error").mockImplementation(() => {});
  failing.add("run-0");
  await removeReferencingRunRows("tpl-made-up");
  await vi.waitFor(() => expect(expired).toHaveLength(ids.length - 1));
  expect([...expired].sort()).toEqual(ids.filter((id) => id !== "run-0").sort());
  expect(told).toHaveBeenCalledTimes(1);
  told.mockRestore();
});
