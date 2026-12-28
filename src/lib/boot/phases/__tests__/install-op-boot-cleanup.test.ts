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

const turn = vi.hoisted(() => ({ taken: 0, held: false }));
vi.mock("@cinatra-ai/agents/materialize-agent-package", () => ({
  withBootExtensionLock: async (run: () => Promise<unknown>) => {
    turn.taken += 1;
    turn.held = true;
    try { return await run(); } finally { turn.held = false; }
  },
}));

const cleanup = () => extensionActivationPhases([]).find((phase) => phase.name === "install-op-boot-cleanup")!.run();
beforeEach(() => { turn.taken = 0; });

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
  const heldAtUndo: boolean[] = [];
  deps.compensateOrphanInstallOp.mockReset().mockImplementation(async () => { heldAtUndo.push(turn.held); });
  deps.listUnfinalizedInstallOps.mockReset().mockResolvedValue(now).mockResolvedValueOnce([op]);
  deps.collectActiveBatchMemberKeys.mockReset().mockResolvedValue(new Set(batches)).mockResolvedValueOnce(new Set());
  await cleanup();
  expect(deps.compensateOrphanInstallOp).toHaveBeenCalledTimes(undone);
  expect(heldAtUndo).toEqual(Array(undone).fill(true));
});

it("does not wait for the lock when nothing is left over", async () => {
  deps.listUnfinalizedInstallOps.mockReset().mockResolvedValue([]);
  deps.collectActiveBatchMemberKeys.mockReset().mockResolvedValue(new Set());
  await cleanup();
  expect(turn.taken).toBe(0);
});
