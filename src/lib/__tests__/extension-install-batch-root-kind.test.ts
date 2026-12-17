// cinatra#4920: the install batch takes the ROOT's kind from its manifest, for
// every caller. The real planner runs here; only the registry read, the
// marketplace answer and the work steps are replaced.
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
import type { GatekeptInstallResolution } from "@/lib/gatekept-install";
import type { Actor } from "@cinatra-ai/extension-types";
import { isAutoInstallableEdge } from "@cinatra-ai/extensions/dependency-closure";
import { parseManifestDependencyEdges } from "@cinatra-ai/extensions/manifest-dependencies";

type Kind = NonNullable<MemberSummary["kind"]>;

const KINDS: Kind[] = ["agent", "skill", "connector", "artifact", "workflow"];
const ROOT = "@example-org/root";
const DEP = "@example-org/dep";
const actor: Actor = { actorType: "human", source: "ui", userId: "u1", orgId: null };
const request = { packageName: ROOT, version: "1.0.0", actor };

/** What the marketplace answered for the root: the kind it lists it with. */
function authorized(kind: Kind): GatekeptInstallResolution {
  return {
    config: {
      registryUrl: "https://broker.example/install",
      packageScope: "@example-org",
      token: "grant-1",
      uiUrl: null,
    },
    authorize: {
      kind,
      resolvedVersion: "1.0.0",
      closure: [{ name: DEP, version: "1.0.0" }],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  };
}

function harness(opts: {
  /** The kind each package's manifest declares. */
  root: Kind;
  dep?: Kind;
  /** The kind the marketplace authorized; absent = no marketplace. */
  authorizedKind?: Kind;
  /** The caller already authorized the root, as the install tool does. */
  adopt?: boolean;
}) {
  const manifestKinds: Record<string, Kind> = {
    [ROOT]: opts.root,
    ...(opts.dep ? { [DEP]: opts.dep } : {}),
  };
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
    readInstalledRows: async () => [],
  };
  let batch: InstallBatch | undefined;
  const resolution = opts.authorizedKind ? authorized(opts.authorizedKind) : null;
  /** Every step that would start, record or undo work. */
  const work = {
    withSagaOwnedFanout: vi.fn(async (_root: string, fn: () => Promise<unknown>) => fn()),
    installMember: vi.fn<InstallBatchSagaDeps["installMember"]>(async () => undefined),
    updateMemberPackage: vi.fn(async () => undefined),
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
    isGatekeptInstallEnabled: () => resolution !== null,
    authorizeRoot: vi.fn(async () => resolution!),
    refreshGrant: vi.fn(),
    withGrantContext: async (_ctx: unknown, fn: () => Promise<unknown>) => fn(),
    getActiveGrantContext: () =>
      opts.adopt
        ? { rootPackageName: ROOT, resolution: resolution!, memberKinds: new Map() }
        : null,
    withGlobalLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
    plan: (input: Parameters<InstallBatchSagaDeps["plan"]>[0]) =>
      planDependencyInstall(input, planDeps),
    isMemberProtected: async () => false,
    listScopedRowIds: async () => [],
    readInstallOpForVersion: async () => null,
    agentRuntimeNotLoaded: async () => null,
    readLiveRowVersion: async () => ({ present: false }),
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

const MISMATCH_SENTENCE =
  `${ROOT} cannot be installed: the marketplace lists it with the kind "agent", but the ` +
  `package itself declares the kind "connector". Nothing was installed. Its publisher must ` +
  `correct the listing or the package.`;

describe("the kind the marketplace authorized must be the manifest's kind", () => {
  it.each([
    ["the batch authorized the root itself", false],
    ["the caller authorized the root before", true],
  ])("refuses a root whose manifest declares another kind, before any work: %s", async (_name, adopt) => {
    const { deps, work } = harness({ root: "connector", authorizedKind: "agent", adopt });
    const err = await refusal(installExtensionWithDependencies(request, deps));
    expect(err).toBeInstanceOf(DependencyPlanError);
    expect(err).toMatchObject({ code: "ROOT_KIND_MISMATCH", message: MISMATCH_SENTENCE });
    expectNothingStarted(work);
  });

  it("installs none of the dependencies of a refused root", async () => {
    const { deps, work } = harness({ root: "connector", dep: "skill", authorizedKind: "agent" });
    const err = await refusal(installExtensionWithDependencies(request, deps));
    expect(err).toMatchObject({ code: "ROOT_KIND_MISMATCH" });
    expectNothingStarted(work);
  });

  // red-first-pin: installs a root whose manifest declares the authorized kind
  it("installs a root whose manifest declares the authorized kind", async () => {
    for (const kind of KINDS) {
      const { deps, work } = harness({ root: kind, authorizedKind: kind });
      await installExtensionWithDependencies(request, deps);
      expect(work.installMember.mock.calls.map(([m]) => [m.packageName, m.typeId])).toEqual([
        [ROOT, kind],
      ]);
    }
  });

  // red-first-pin: a dependency may be of another kind than the authorized root
  it("a dependency may be of another kind than the authorized root", async () => {
    const { deps, work } = harness({ root: "agent", dep: "skill", authorizedKind: "agent" });
    await installExtensionWithDependencies(request, deps);
    expect(work.installMember.mock.calls.map(([m]) => m.packageName)).toEqual([DEP, ROOT]);
  });
});

describe("allowedRootKinds: the kinds a caller accepts for the root", () => {
  it.each(["install", "update"] as const)(
    "refuses a root of a kind outside the list, before any work: %s",
    async (rootAction) => {
      const { deps, work } = harness({ root: "connector" });
      const err = await refusal(
        installExtensionWithDependencies(
          { ...request, rootAction, allowedRootKinds: ["agent", "skill"] },
          deps,
        ),
      );
      expect(err).toBeInstanceOf(DependencyPlanError);
      expect(err).toMatchObject({
        code: "ROOT_KIND_NOT_ALLOWED",
        message:
          `${ROOT} cannot be installed here: its kind is "connector", and only these kinds ` +
          `are accepted: agent, skill. Nothing was installed.`,
      });
      expectNothingStarted(work);
    },
  );

  it("refuses it on a marketplace install too, when the authorized kind is the manifest's", async () => {
    const { deps, work } = harness({ root: "connector", authorizedKind: "connector" });
    const err = await refusal(
      installExtensionWithDependencies({ ...request, allowedRootKinds: ["agent"] }, deps),
    );
    expect(err).toMatchObject({ code: "ROOT_KIND_NOT_ALLOWED" });
    expectNothingStarted(work);
  });

  // red-first-pin: the list binds the root only, never a dependency
  it("the list binds the root only, never a dependency", async () => {
    const { deps, work } = harness({ root: "agent", dep: "connector" });
    await installExtensionWithDependencies({ ...request, allowedRootKinds: ["agent"] }, deps);
    expect(work.installMember.mock.calls.map(([m]) => m.packageName)).toEqual([DEP, ROOT]);
  });

  // red-first-pin: without the list a root of every kind installs
  it("without the list a root of every kind installs", async () => {
    for (const kind of KINDS) {
      const { deps, work } = harness({ root: kind });
      await installExtensionWithDependencies(request, deps);
      expect(work.installMember.mock.calls.map(([m]) => [m.packageName, m.typeId])).toEqual([
        [ROOT, kind],
      ]);
    }
  });
});
