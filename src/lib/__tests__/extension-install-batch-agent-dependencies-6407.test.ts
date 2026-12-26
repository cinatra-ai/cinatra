// cinatra#6407: `agentDependencies: "refuse"` — the install of a new agent
// installs or updates no OTHER agent; an agent it depends on must already be
// installed at its pin. Dependencies of other kinds install as before. The real
// planner runs here; only the registry read, the marketplace answer and the
// work steps are replaced (the harness of extension-install-batch-root-kind).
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

const ROOT = "@example-org/root";
const DEP = "@example-org/dep";
const DEP_AGENT = "@example-org/dep-of-dep-agent";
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
  /** The dependency itself depends on this agent (a second-level member). */
  depAgent?: boolean;
  /** The dependency is already installed (at its pin, or another version). */
  depInstalledAt?: string;
}) {
  const manifestKinds: Record<string, Kind> = {
    [ROOT]: opts.root,
    ...(opts.dep ? { [DEP]: opts.dep } : {}),
    ...(opts.depAgent ? { [DEP_AGENT]: "agent" as Kind } : {}),
  };
  const planDeps: DependencyPlanDeps = {
    fetchSummary: async (packageName) => {
      const kind = manifestKinds[packageName]!;
      const edgeTo = (target: string) => ({
        packageName: target,
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "*" },
        requirement: "required",
      });
      if (packageName === DEP && opts.depAgent) {
        return {
          resolvedVersion: "1.0.0",
          kind,
          manifest: { name: packageName, version: "1.0.0", cinatra: { kind, dependencies: [edgeTo(DEP_AGENT)] } },
        };
      }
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
    readInstalledRows: async () =>
      opts.depInstalledAt && opts.dep
        ? ([
            {
              id: "row-dep",
              packageName: DEP,
              ownerLevel: "platform",
              ownerId: null,
              organizationId: null,
              kind: opts.dep,
              status: "active",
              source: { type: "verdaccio", version: opts.depInstalledAt, registryUrl: "https://r.example" },
              version: opts.depInstalledAt,
              isDefault: true,
              requiredInProd: false,
              dependencies: [],
              manifestHash: null,
            },
          ] as never)
        : [],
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


describe("agentDependencies: refuse (cinatra#6407)", () => {
  it("refuses, before any work, an install that would fetch another agent, naming it", async () => {
    const { deps, work } = harness({ root: "agent", dep: "agent" });
    const err = await refusal(
      installExtensionWithDependencies({ ...request, agentDependencies: "refuse" }, deps),
    );
    expect(err).toBeInstanceOf(DependencyPlanError);
    expect(err).toMatchObject({
      code: "AGENT_DEPENDENCY_NOT_INSTALLED",
      message:
        `${ROOT} cannot be installed: it needs the agent ${DEP}@1.0.0, and this install installs or ` +
        "updates no other agent. An administrator has to install that version first. Nothing was installed.",
    });
    expectNothingStarted(work);
  });

  it("refuses on a marketplace install too", async () => {
    const { deps, work } = harness({ root: "agent", dep: "agent", authorizedKind: "agent" });
    const err = await refusal(
      installExtensionWithDependencies({ ...request, agentDependencies: "refuse" }, deps),
    );
    expect(err).toMatchObject({ code: "AGENT_DEPENDENCY_NOT_INSTALLED" });
    expectNothingStarted(work);
  });

  it("refuses an install that would update an installed agent to another version", async () => {
    const { deps, work } = harness({ root: "agent", dep: "agent", depInstalledAt: "0.9.0" });
    const err = await refusal(
      installExtensionWithDependencies({ ...request, agentDependencies: "refuse" }, deps),
    );
    expect(err).toMatchObject({ code: "AGENT_DEPENDENCY_NOT_INSTALLED" });
    expectNothingStarted(work);
  });

  it("an agent already installed at its pin is used as it is: only the root is installed", async () => {
    const { deps, work } = harness({ root: "agent", dep: "agent", depInstalledAt: "1.0.0" });
    await installExtensionWithDependencies({ ...request, agentDependencies: "refuse" }, deps);
    expect(work.installMember.mock.calls.map(([m]) => m.packageName)).toEqual([ROOT]);
    expect(work.updateMemberPackage).not.toHaveBeenCalled();
  });

  it("refuses an agent that would come in behind a dependency of another kind", async () => {
    const { deps, work } = harness({ root: "agent", dep: "connector", depAgent: true });
    const err = await refusal(
      installExtensionWithDependencies({ ...request, agentDependencies: "refuse" }, deps),
    );
    expect(err).toMatchObject({
      code: "AGENT_DEPENDENCY_NOT_INSTALLED",
      message: expect.stringContaining(`${DEP_AGENT}@1.0.0`),
    });
    expectNothingStarted(work);
  });

  it("a dependency of another kind installs as before", async () => {
    const { deps, work } = harness({ root: "agent", dep: "connector" });
    await installExtensionWithDependencies({ ...request, agentDependencies: "refuse" }, deps);
    expect(work.installMember.mock.calls.map(([m]) => m.packageName)).toEqual([DEP, ROOT]);
  });

  it("without the option an agent dependency still installs (other callers unchanged)", async () => {
    const { deps, work } = harness({ root: "agent", dep: "agent" });
    await installExtensionWithDependencies(request, deps);
    expect(work.installMember.mock.calls.map(([m]) => m.packageName)).toEqual([DEP, ROOT]);
  });
});
