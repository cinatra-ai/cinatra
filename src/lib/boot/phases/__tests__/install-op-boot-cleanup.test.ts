import { expect, it, vi } from "vitest";
import { extensionActivationPhases } from "@/lib/boot/phases/extension-activation";

const state = vi.hoisted(() => ({ batches: [] as string[], duringSweep: [] as string[] }));
const compensateOrphanInstallOp = vi.hoisted(() => vi.fn());
vi.mock("@/lib/extension-install-ops", () => ({
  listUnfinalizedInstallOps: async () => [{ installOpId: "op-1", packageName: "@acme/tool", orgId: null, phase: "granted" }],
  compensateOrphanInstallOp,
}));
vi.mock("@/lib/extension-install-batch", () => ({
  collectActiveBatchMemberKeys: async () => new Set(state.batches),
  sweepStaleInstallBatches: async () => { state.batches = state.duringSweep; return { swept: 0 }; },
  gcOrphanedSideBySideCapsules: async () => ({ cleared: 0 }),
}));

// The clean-up of batches can wait minutes for its turn.
it.each([
  { batch: "none", before: [], after: [], undone: 1 },
  { batch: "one that began during the wait", before: [], after: ["@acme/tool::(global)"], undone: 0 },
  { batch: "one that ended during the wait", before: ["@acme/tool::(global)"], after: [], undone: 0 },
])("undoes $undone unfinished steps when their batch is $batch", async ({ before, after, undone }) => {
  Object.assign(state, { batches: before, duringSweep: after });
  compensateOrphanInstallOp.mockClear();
  await extensionActivationPhases([]).find((phase) => phase.name === "install-op-boot-cleanup")!.run();
  expect(compensateOrphanInstallOp).toHaveBeenCalledTimes(undone);
});
