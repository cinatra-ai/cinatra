// cinatra#4920 (cut 3): the install batch takes no access target per member, so
// a package of a kind that needs one (connector, artifact, workflow) that the
// batch creates a row for is read with the workspace-wide fallback policy. With
// `accessTargets: "require"` the batch refuses such a plan before any work, for
// the root and for dependencies. An update creates no row: without a row for the
// actor its preflight refuses it. The real planner and row choice run here; only the registry read and the work steps are replaced.
import { describe, expect, it, vi } from "vitest";

import {
  installExtensionWithDependencies,
  type InstallBatchSagaDeps,
} from "@/lib/extension-install-batch";
import type { InstallBatch } from "@/lib/extension-install-batch-ops";
import {
  DependencyPlanError,
  planDependencyInstall,
  type DependencyPlanDeps,
  type MemberSummary,
} from "@/lib/extension-dependency-plan";
import type { Actor } from "@cinatra-ai/extension-types";
import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";
import { pickLifecycleTargetRow } from "@cinatra-ai/extensions/lifecycle-target-resolver";
import { isAutoInstallableEdge } from "@cinatra-ai/extensions/dependency-closure";
import { parseManifestDependencyEdges } from "@cinatra-ai/extensions/manifest-dependencies";

type Kind = NonNullable<MemberSummary["kind"]>;

const ACCESS_KINDS: Kind[] = ["connector", "artifact", "workflow"];
const ROOT = "@example-org/root";
const DEP = "@example-org/dep";
const actor: Actor = { actorType: "human", source: "ui", userId: "u1", orgId: null };
const request = { packageName: ROOT, version: "1.0.0", actor };

function harness(opts: {
  /** The kind each package's manifest declares. */
  root: Kind;
  dep?: Kind;
  /** Packages with a live org-NULL platform row (the planner's view and the batch's row reads). */
  live?: string[];
}) {
  const manifestKinds: Record<string, Kind> = {
    [ROOT]: opts.root,
    ...(opts.dep ? { [DEP]: opts.dep } : {}),
  };
  const live = new Set(opts.live ?? []);
  const planDeps: DependencyPlanDeps = {
    fetchSummary: async (packageName) => {
      const kind = manifestKinds[packageName]!;
      const dependencies =
        packageName === ROOT && opts.dep
          ? [
              {
                packageName: DEP,
                edgeType: "runtime",
                versionConstraint: { kind: "semver-range", range: "*" },
                requirement: "required",
              },
            ]
          : [];
      return {
        resolvedVersion: "1.0.0",
        kind,
        manifest: { name: packageName, version: "1.0.0", cinatra: { kind, dependencies } },
      };
    },
    parseEdges: (manifest, packageName) =>
      parseManifestDependencyEdges(manifest, { packageName }).edges,
    isAutoInstallableEdge,
    readInstalledRows: async () => liveRows(),
  };
  function liveRows(): InstalledExtension[] {
    return [...live].map(
        (packageName) =>
          ({
            id: `row-${packageName}`,
            packageName,
            kind: manifestKinds[packageName],
            status: "active",
            organizationId: null,
            ownerLevel: "platform",
            ownerId: null,
            version: "1.0.0",
            isDefault: true,
          }) as unknown as InstalledExtension,
      );
  }
  let batch: InstallBatch | undefined;
  /** Every step that would start, record or undo work. */
  const work = {
    withSagaOwnedFanout: vi.fn(async (_root: string, fn: () => Promise<unknown>) => fn()),
    installMember: vi.fn<InstallBatchSagaDeps["installMember"]>(async () => undefined),
    updateMemberPackage: vi.fn<InstallBatchSagaDeps["updateMemberPackage"]>(async () => undefined),
    installMemberSideBySide: vi.fn(async () => undefined),
    uninstallMemberRowScoped: vi.fn(async () => undefined),
    uninstallSideBySideMember: vi.fn(async () => undefined),
    withPackageInstallLock: vi.fn(async (_name: string, fn: () => Promise<unknown>) => fn()),
    triggerAgentRuntimeReload: vi.fn(async () => ({ ok: true })),
    notifyRuntimeWarnings: vi.fn(async () => undefined),
    ledgerBegin: vi.fn<InstallBatchSagaDeps["ledger"]["begin"]>(async (input) => {
      const begun: InstallBatch = { ...input, phase: "planning", createdAt: "", updatedAt: "" };
      batch = begun;
      return begun;
    }),
    ledgerSetPhase: vi.fn(async () => batch!),
    ledgerUpdateMember: vi.fn(async () => batch!),
  };
  const deps = {
    ...work,
    isGatekeptInstallEnabled: () => false,
    authorizeRoot: vi.fn(),
    refreshGrant: vi.fn(),
    withGrantContext: async (_ctx: unknown, fn: () => Promise<unknown>) => fn(),
    getActiveGrantContext: () => null,
    withGlobalLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
    plan: (input: Parameters<InstallBatchSagaDeps["plan"]>[0]) =>
      planDependencyInstall(input, planDeps),
    isMemberProtected: async () => false,
    listScopedRowIds: async () => [],
    readInstallOpForVersion: async () => null,
    agentRuntimeNotLoaded: async () => null,
    readLiveRowVersion: async (packageName: string) =>
      live.has(packageName) ? { present: true, version: "0.9.0" } : { present: false },
    preflightMember: async (ref: { packageName: string }, who: Actor, op: string) => {
      if (op !== "update") return null;
      const { packageName } = ref;
      const row = pickLifecycleTargetRow(liveRows().filter((r) => r.packageName === packageName), who, null, packageName);
      return { row, anchor: { ownerLevel: row.ownerLevel, ownerId: row.ownerId, organizationId: row.organizationId } };
    },
    readInstallOp: async () => null,
    ledger: {
      begin: work.ledgerBegin,
      setPhase: work.ledgerSetPhase,
      updateMember: work.ledgerUpdateMember,
      listActive: async () => [],
    },
    now: () => Date.now(),
  } as unknown as InstallBatchSagaDeps;
  return { deps, work };
}

async function refusal(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => "installed",
    (err: unknown) => err,
  );
}

function expectNothingStarted(work: ReturnType<typeof harness>["work"]): void {
  for (const [step, spy] of Object.entries(work)) {
    expect(spy, step).not.toHaveBeenCalled();
  }
}

function sentence(names: string): string {
  return (
    `${ROOT} cannot be installed here: this install takes no access target, and these ` +
    `packages need one: ${names}. Nothing was installed.`
  );
}

describe('accessTargets "require": a package that needs an access target is refused', () => {
  it.each(ACCESS_KINDS)("refuses a dependency of the kind %s, before any work", async (kind) => {
    const { deps, work } = harness({ root: "agent", dep: kind });
    const err = await refusal(
      installExtensionWithDependencies({ ...request, accessTargets: "require" }, deps),
    );
    expect(err).toBeInstanceOf(DependencyPlanError);
    expect(err).toMatchObject({
      code: "ACCESS_TARGET_REQUIRED",
      message: sentence(`${DEP} (${kind})`),
    });
    expectNothingStarted(work);
  });

  it.each(ACCESS_KINDS)("refuses a root of the kind %s, before any work", async (kind) => {
    const { deps, work } = harness({ root: kind });
    const err = await refusal(
      installExtensionWithDependencies({ ...request, accessTargets: "require" }, deps),
    );
    expect(err).toMatchObject({
      code: "ACCESS_TARGET_REQUIRED",
      message: sentence(`${ROOT} (${kind})`),
    });
    expectNothingStarted(work);
  });

  it("names the root and the dependency when both need a target", async () => {
    const { deps, work } = harness({ root: "workflow", dep: "connector" });
    const err = await refusal(
      installExtensionWithDependencies({ ...request, accessTargets: "require" }, deps),
    );
    expect(err).toMatchObject({
      code: "ACCESS_TARGET_REQUIRED",
      message: sentence(`${DEP} (connector), ${ROOT} (workflow)`),
    });
    expectNothingStarted(work);
  });

  it("refuses an update without an installed row, before any work", async () => {
    const { deps, work } = harness({ root: "connector" });
    const err = await refusal(
      installExtensionWithDependencies(
        { ...request, rootAction: "update", accessTargets: "require" },
        deps,
      ),
    );
    expect(err).toMatchObject({ code: "NO_ADDRESSABLE_ROW" });
    expectNothingStarted(work);
  });

  it("refuses an update by an organization admin when only the platform row exists", async () => {
    const orgAdmin: Actor = { ...actor, orgId: "org-1", platformRole: "member" };
    const { deps, work } = harness({ root: "connector", live: [ROOT] });
    const err = await refusal(
      installExtensionWithDependencies(
        { ...request, actor: orgAdmin, rootAction: "update", accessTargets: "require" },
        deps,
      ),
    );
    expect(err).toMatchObject({ code: "NO_ADDRESSABLE_ROW" });
    expectNothingStarted(work);
  });

  // red-first-pin: updates in place the platform row for a platform administrator
  it("updates in place the platform row for a platform administrator", async () => {
    const platformAdmin: Actor = { ...actor, orgId: "org-1", platformRole: "platform_admin" };
    const { deps, work } = harness({ root: "connector", live: [ROOT] });
    await installExtensionWithDependencies(
      { ...request, actor: platformAdmin, rootAction: "update", accessTargets: "require" },
      deps,
    );
    expect(work.updateMemberPackage.mock.calls.map(([m]) => m.packageName)).toEqual([ROOT]);
  });

  // red-first-pin: installs a plan whose packages need no access target
  it("installs a plan whose packages need no access target", async () => {
    const { deps, work } = harness({ root: "agent", dep: "skill" });
    await installExtensionWithDependencies({ ...request, accessTargets: "require" }, deps);
    expect(work.installMember.mock.calls.map(([m]) => m.packageName)).toEqual([DEP, ROOT]);
  });

  // red-first-pin: updates in place a root of an access kind that has a live row
  it("updates in place a root of an access kind that has a live row", async () => {
    const { deps, work } = harness({ root: "connector", live: [ROOT] });
    await installExtensionWithDependencies(
      { ...request, rootAction: "update", accessTargets: "require" },
      deps,
    );
    expect(work.updateMemberPackage.mock.calls.map(([m]) => m.packageName)).toEqual([ROOT]);
    expect(work.installMember).not.toHaveBeenCalled();
  });

  // red-first-pin: skips a dependency of an access kind that is already installed
  it("skips a dependency of an access kind that is already installed", async () => {
    const { deps, work } = harness({ root: "agent", dep: "connector", live: [DEP] });
    await installExtensionWithDependencies({ ...request, accessTargets: "require" }, deps);
    expect(work.installMember.mock.calls.map(([m]) => m.packageName)).toEqual([ROOT]);
  });
});

describe("without the option (today's behaviour for every caller)", () => {
  // red-first-pin: a dependency that needs an access target installs
  it("a dependency that needs an access target installs", async () => {
    const { deps, work } = harness({ root: "agent", dep: "connector" });
    await installExtensionWithDependencies(request, deps);
    expect(work.installMember.mock.calls.map(([m]) => m.packageName)).toEqual([DEP, ROOT]);
  });
});
