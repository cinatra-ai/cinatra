// cinatra#4920: when an install batch fails, the packages whose rollback
// (compensation) failed reach the caller on EVERY failure road, as one
// `rollbackIncomplete` list on the error. The two errors the batch rethrows
// raw keep their own code and type.
import { describe, expect, it, vi } from "vitest";

import {
  installExtensionWithDependencies,
  BatchMemberInstallError,
  type InstallBatchSagaDeps,
} from "@/lib/extension-install-batch";
import type { InstallBatch } from "@/lib/extension-install-batch-ops";
import type { DependencyInstallPlan, PlannedMember } from "@/lib/extension-dependency-plan";
import type { Actor } from "@cinatra-ai/extension-types";

const actor: Actor = { actorType: "human", source: "ui", userId: "u1", orgId: null };
const ROOT = "@example-org/root";
const DEP_A = "@example-org/dep-a";
const DEP_B = "@example-org/dep-b";

function member(packageName: string): PlannedMember {
  return {
    packageName,
    version: "1.0.0",
    typeId: "connector",
    edges: [],
    alreadyInstalled: false,
    rowOwnership: { ownerLevel: "platform", ownerId: null, organizationId: null },
    action: "install",
  };
}

/**
 * dep-a and dep-b install and each create a row; `failing` throws `failure`;
 * the rollback of every package in `rollbackFails` throws.
 */
function harness(opts: {
  plan: string[];
  failing: string;
  failure: () => unknown;
  rollbackFails: string[];
}) {
  const rows = new Map<string, string[]>();
  let batch: InstallBatch | undefined;
  const deps = {
    isGatekeptInstallEnabled: () => false,
    getActiveGrantContext: () => null,
    authorizeRoot: vi.fn(),
    refreshGrant: vi.fn(),
    withGrantContext: async (_ctx: unknown, fn: () => Promise<unknown>) => fn(),
    withGlobalLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
    withSagaOwnedFanout: async (_root: string, fn: () => Promise<unknown>) => fn(),
    withPackageInstallLock: async (_name: string, fn: () => Promise<unknown>) => fn(),
    triggerAgentRuntimeReload: vi.fn(async () => ({ ok: true })),
    agentRuntimeNotLoaded: async () => null,
    notifyRuntimeWarnings: vi.fn(async () => undefined),
    plan: async (): Promise<DependencyInstallPlan> => ({
      ordered: opts.plan.map(member),
      root: { packageName: ROOT, version: "1.0.0" },
      source: "manifest-walk",
      memberKinds: new Map(),
    }),
    installMember: vi.fn(async (m: { packageName: string }) => {
      if (m.packageName === opts.failing) throw opts.failure();
      rows.set(m.packageName, [`row-${m.packageName}`]);
    }),
    updateMemberPackage: vi.fn(async () => undefined),
    installMemberSideBySide: vi.fn(async () => undefined),
    uninstallSideBySideMember: vi.fn(async () => undefined),
    uninstallMemberRowScoped: vi.fn(async (m: { packageName: string }) => {
      if (opts.rollbackFails.includes(m.packageName)) {
        throw new Error(`could not remove ${m.packageName}`);
      }
      rows.delete(m.packageName);
    }),
    isMemberProtected: async () => false,
    listScopedRowIds: async (packageName: string) => [...(rows.get(packageName) ?? [])],
    readInstallOp: async () => null,
    readInstallOpForVersion: async () => null,
    readLiveRowVersion: async () => ({ present: false }),
    ledger: {
      begin: async (input: Omit<InstallBatch, "phase" | "createdAt" | "updatedAt">) => {
        batch = { ...input, phase: "planning", createdAt: "", updatedAt: "" } as InstallBatch;
        return batch;
      },
      setPhase: async () => batch!,
      updateMember: async () => batch!,
      listActive: async () => [],
    },
    now: () => Date.now(),
  } as unknown as InstallBatchSagaDeps;
  return { deps };
}

async function failureOf(deps: InstallBatchSagaDeps): Promise<unknown> {
  return installExtensionWithDependencies({ packageName: ROOT, version: "1.0.0", actor }, deps).then(
    () => {
      throw new Error("the install was expected to fail");
    },
    (err: unknown) => err,
  );
}

function rebuildError(): Error {
  return Object.assign(new Error(`${ROOT} requires a host rebuild`), { code: "REQUIRES_REBUILD" });
}

function contractError(): Error {
  return Object.assign(new Error(`Agent package "${DEP_B}" fails the metadata contract`), {
    code: "AGENT_PACKAGE_CONTRACT_VIOLATION",
    packageName: DEP_B,
    missingFields: ["cinatra.riskLevel"],
  });
}

describe("cinatra#4920: a failed install names the packages whose rollback failed", () => {
  it("REQUIRES_REBUILD: the raw error keeps its code and names the package whose rollback failed", async () => {
    const { deps } = harness({
      plan: [DEP_A, DEP_B, ROOT],
      failing: ROOT,
      failure: rebuildError,
      rollbackFails: [DEP_A],
    });
    const err = await failureOf(deps);
    expect((err as { code?: string }).code).toBe("REQUIRES_REBUILD");
    expect(err).not.toBeInstanceOf(BatchMemberInstallError);
    expect((err as { rollbackIncomplete?: string[] }).rollbackIncomplete).toEqual([DEP_A]);
  });

  it("AGENT_PACKAGE_CONTRACT_VIOLATION: the raw error keeps its fields and names the package whose rollback failed", async () => {
    const { deps } = harness({
      plan: [DEP_A, DEP_B, ROOT],
      failing: DEP_B,
      failure: contractError,
      rollbackFails: [DEP_A],
    });
    const err = await failureOf(deps);
    expect((err as { code?: string }).code).toBe("AGENT_PACKAGE_CONTRACT_VIOLATION");
    expect(err).not.toBeInstanceOf(BatchMemberInstallError);
    expect((err as { packageName?: string }).packageName).toBe(DEP_B);
    expect((err as { missingFields?: string[] }).missingFields).toEqual(["cinatra.riskLevel"]);
    expect((err as { rollbackIncomplete?: string[] }).rollbackIncomplete).toEqual([DEP_A]);
  });

  it("a member whose own rollback the dispatcher reports as incomplete is named with the batch's own failures", async () => {
    const { deps } = harness({
      plan: [DEP_A, DEP_B, ROOT],
      failing: ROOT,
      failure: () =>
        new Error(
          `install of ${ROOT} FAILED and the durable rollback is INCOMPLETE — manual recovery required.`,
        ),
      rollbackFails: [DEP_B],
    });
    const err = await failureOf(deps);
    expect(err).toBeInstanceOf(BatchMemberInstallError);
    expect((err as BatchMemberInstallError).compensationFailures).toEqual([DEP_B, ROOT]);
    expect((err as { rollbackIncomplete?: string[] }).rollbackIncomplete).toEqual([DEP_B, ROOT]);
    expect((err as Error).message).toContain(`ROLLBACK INCOMPLETE for ${DEP_B}, ${ROOT}`);
  });

  it("a lone root (no batch) whose dispatcher says manual recovery is required is named", async () => {
    const { deps } = harness({
      plan: [ROOT],
      failing: ROOT,
      failure: () =>
        new Error(
          `update of ${ROOT} FAILED and the durable rollback is INCOMPLETE — manual recovery required.`,
        ),
      rollbackFails: [],
    });
    const err = await failureOf(deps);
    expect(err).not.toBeInstanceOf(BatchMemberInstallError);
    expect((err as Error).message).toContain("manual recovery required");
    expect((err as { rollbackIncomplete?: string[] }).rollbackIncomplete).toEqual([ROOT]);
  });

  it("a lone root whose placeholder row could not be removed (RECOVERY REQUIRED) keeps its code and is named", async () => {
    const { deps } = harness({
      plan: [ROOT],
      failing: ROOT,
      failure: () =>
        Object.assign(
          new Error(
            "the install did not commit, but its placeholder install row 'row-1' could not be " +
              "removed (db down). RECOVERY REQUIRED: that row is live for a package that has nothing behind it.",
          ),
          { code: "CANONICAL_ROW_COMPENSATION_FAILED" },
        ),
      rollbackFails: [],
    });
    const err = await failureOf(deps);
    expect((err as { code?: string }).code).toBe("CANONICAL_ROW_COMPENSATION_FAILED");
    expect((err as { rollbackIncomplete?: string[] }).rollbackIncomplete).toEqual([ROOT]);
  });

  // red-first-pin: a lone root whose failure needs no recovery carries no list
  it("a lone root whose failure needs no recovery carries no list", async () => {
    const { deps } = harness({
      plan: [ROOT],
      failing: ROOT,
      failure: () => new Error(`materialize refused ${ROOT}`),
      rollbackFails: [],
    });
    const err = await failureOf(deps);
    expect((err as Error).message).toBe(`materialize refused ${ROOT}`);
    expect("rollbackIncomplete" in (err as object)).toBe(false);
  });

  // red-first-pin: a raw error whose rollback finished carries no list
  it("a raw error whose rollback finished carries no list", async () => {
    const { deps } = harness({
      plan: [DEP_A, ROOT],
      failing: ROOT,
      failure: rebuildError,
      rollbackFails: [],
    });
    const err = await failureOf(deps);
    expect((err as { code?: string }).code).toBe("REQUIRES_REBUILD");
    expect("rollbackIncomplete" in (err as object)).toBe(false);
  });
});
