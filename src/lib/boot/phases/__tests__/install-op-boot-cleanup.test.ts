import { beforeEach, expect, it, vi } from "vitest";
import { extensionActivationPhases } from "@/lib/boot/phases/extension-activation";

const deps = vi.hoisted(() => ({
  listUnfinalizedInstallOps: vi.fn(),
  compensateOrphanInstallOp: vi.fn(),
  collectActiveBatchMemberKeys: vi.fn(),
}));
vi.mock("@/lib/extension-install-ops", () => deps);
vi.mock("@/lib/extension-install-batch", () => ({
  collectActiveBatchMemberKeys: deps.collectActiveBatchMemberKeys,
  sweepStaleInstallBatches: async () => ({ swept: 0 }),
  gcOrphanedSideBySideCapsules: async () => ({ cleared: 0 }),
}));

const turn = vi.hoisted(() => ({ taken: 0, held: false, onTaken: () => {} }));
vi.mock("@cinatra-ai/agents/materialize-agent-package", () => ({
  withBootExtensionLock: async (run: () => Promise<unknown>) => {
    turn.taken += 1;
    turn.onTaken();
    turn.held = true;
    try { return await run(); } finally { turn.held = false; }
  },
}));

const cleanup = () => extensionActivationPhases([]).find((phase) => phase.name === "install-op-boot-cleanup")!.run();
beforeEach(() => { turn.taken = 0; turn.onTaken = () => {}; });

const op = {
  installOpId: "op-1", packageName: "@acme/tool", orgId: null, phase: "granted", updatedAt: new Date(0),
};

it.each([
  { found: "the same entry", now: [{ ...op, updatedAt: new Date(0) }], batches: [], undone: 1 },
  { found: "no open entry", now: [], batches: [], undone: 0 },
  { found: "the entry in another phase", now: [{ ...op, phase: "materialized" }], batches: [], undone: 0 },
  { found: "the entry with a later time", now: [{ ...op, updatedAt: new Date(1) }], batches: [], undone: 0 },
  { found: "a batch that owns the package", now: [op], batches: ["@acme/tool::(global)"], undone: 0 },
])("undoes $undone installations when it reads again and finds $found", async ({ now, batches, undone }) => {
  // Another server changes both until this start gets the lock.
  let state: { ops: unknown[]; batches: string[] } = { ops: [op], batches: [] };
  turn.onTaken = () => { state = { ops: now, batches }; };
  const heldAtRead = { ops: [] as boolean[], batches: [] as boolean[] };
  const heldAtUndo: boolean[] = [];
  deps.compensateOrphanInstallOp.mockReset().mockImplementation(async () => { heldAtUndo.push(turn.held); });
  deps.listUnfinalizedInstallOps.mockReset().mockImplementation(async () => {
    heldAtRead.ops.push(turn.held);
    return state.ops;
  });
  deps.collectActiveBatchMemberKeys.mockReset().mockImplementation(async () => {
    heldAtRead.batches.push(turn.held);
    return new Set(state.batches);
  });
  await cleanup();
  expect(deps.compensateOrphanInstallOp).toHaveBeenCalledTimes(undone);
  expect(heldAtUndo).toEqual(Array(undone).fill(true));
  // Once before the lock and once under it. A package that a batch owns needs no second look at the entries.
  expect(heldAtRead).toEqual({ ops: batches.length ? [false] : [false, true], batches: [false, true] });
});

it("does not wait for the lock when nothing is left over", async () => {
  deps.listUnfinalizedInstallOps.mockReset().mockResolvedValue([]);
  deps.collectActiveBatchMemberKeys.mockReset().mockResolvedValue(new Set());
  await cleanup();
  expect(turn.taken).toBe(0);
});
