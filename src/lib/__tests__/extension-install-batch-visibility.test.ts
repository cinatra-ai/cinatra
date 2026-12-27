// cinatra#4920: the install batch decides, for every caller, whether the
// requested package is visible to this instance. The real tool handlers, the
// real batch and the real planner run here; only the registry read, the
// instance identity and the database-backed steps are replaced.
import { beforeEach, describe, expect, it, vi } from "vitest";

const ROOT = "@example-org/root";
const DEP = "@example-org/dep";

const seams = vi.hoisted(() => ({
  summary: vi.fn(),
  identity: vi.fn(),
  gatekept: vi.fn(() => false),
  listActive: vi.fn(async () => []),
  /** The batch deps a tool call runs with (the tool passes none itself). */
  deps: undefined as unknown,
  /** Every step that would install, update or record something. */
  work: {
    install: vi.fn(async () => undefined),
    update: vi.fn(async () => undefined),
    begin: vi.fn(async () => undefined),
  },
}));

vi.mock("@cinatra-ai/registries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getPublishedExtensionSummary: seams.summary,
}));
vi.mock("@/lib/verdaccio-config", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadVerdaccioConfigForReads: async () => ({
    registryUrl: "https://registry.example",
    packageScope: "@example-org",
    token: null,
    uiUrl: null,
  }),
}));
vi.mock("@/lib/instance-identity-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readInstanceIdentity: seams.identity,
}));
// The real batch function; a caller that passes no deps gets the harness's.
vi.mock("@/lib/extension-install-batch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-install-batch")>();
  return {
    ...actual,
    installExtensionWithDependencies: (
      input: Parameters<typeof actual.installExtensionWithDependencies>[0],
      deps?: InstallBatchSagaDeps,
    ) =>
      actual.installExtensionWithDependencies(input, deps ?? (seams.deps as InstallBatchSagaDeps)),
  };
});

import { createExtensionsPrimitiveHandlers } from "../../../packages/extensions/src/mcp/handlers";
import {
  installExtensionWithDependencies,
  type InstallBatchSagaDeps,
} from "@/lib/extension-install-batch";
import {
  planDependencyInstall,
  type DependencyPlanDeps,
  type MemberSummary,
} from "@/lib/extension-dependency-plan";
import type { Actor } from "@cinatra-ai/extension-types";
import { isAutoInstallableEdge } from "@cinatra-ai/extensions/dependency-closure";
import { parseManifestDependencyEdges } from "@cinatra-ai/extensions/manifest-dependencies";

const actor: Actor = { actorType: "human", source: "ui", userId: "u1", orgId: null };
type Origin = { visibility?: string; scope?: string };

/** The registry's answer: the root (with the given origin block) needs the dependency. */
function summaryOf(packageName: string, origin: { root?: Origin; dep?: Origin }): MemberSummary {
  const own = packageName === ROOT ? origin.root : origin.dep;
  return {
    resolvedVersion: "1.0.0",
    kind: "skill",
    manifest: {
      name: packageName,
      version: "1.0.0",
      cinatra: {
        kind: "skill",
        ...(own ? { origin: own } : {}),
        dependencies:
          packageName === ROOT
            ? [
                {
                  packageName: DEP,
                  edgeType: "runtime",
                  versionConstraint: { kind: "semver-range", range: "*" },
                  requirement: "required",
                },
              ]
            : [],
      },
    },
  };
}

function harness(origin: { root?: Origin; dep?: Origin }) {
  const fetched: string[] = [];
  const planDeps: DependencyPlanDeps = {
    fetchSummary: async (packageName) => {
      fetched.push(packageName);
      return summaryOf(packageName, origin);
    },
    parseEdges: (manifest, packageName) =>
      parseManifestDependencyEdges(manifest, { packageName }).edges,
    isAutoInstallableEdge,
    readInstalledRows: async () => [],
  };
  const resolution = {
    config: { registryUrl: "https://broker.example", packageScope: "@example-org", token: "g", uiUrl: null },
    authorize: {
      kind: "skill",
      resolvedVersion: "1.0.0",
      closure: [{ name: DEP, version: "1.0.0" }],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  };
  const deps = {
    isGatekeptInstallEnabled: seams.gatekept,
    authorizeRoot: async () => resolution,
    refreshGrant: vi.fn(),
    withGrantContext: async (_ctx: unknown, fn: () => Promise<unknown>) => fn(),
    getActiveGrantContext: () => null,
    withGlobalLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
    withSagaOwnedFanout: async (_root: string, fn: () => Promise<unknown>) => fn(),
    withPackageInstallLock: async (_name: string, fn: () => Promise<unknown>) => fn(),
    plan: (input: Parameters<InstallBatchSagaDeps["plan"]>[0]) =>
      planDependencyInstall(input, planDeps),
    installMember: seams.work.install,
    updateMemberPackage: seams.work.update,
    isMemberProtected: async () => false,
    listScopedRowIds: async () => [],
    readInstallOpForVersion: async () => null,
    readLiveRowVersion: async () => ({ present: false }),
    readInstallOp: async () => null,
    triggerAgentRuntimeReload: async () => ({ ok: true }),
    agentRuntimeNotLoaded: async () => null,
    ledger: {
      begin: async (input: object) => {
        await seams.work.begin();
        return { ...input, phase: "planning", createdAt: "", updatedAt: "" };
      },
      setPhase: async () => undefined,
      updateMember: async () => undefined,
      listActive: seams.listActive,
    },
    now: () => Date.now(),
  } as unknown as InstallBatchSagaDeps;
  return { deps, fetched };
}

const refusalOf = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => "no refusal",
    (err: unknown) => err,
  );

const REFUSAL = {
  code: "PACKAGE_NOT_VISIBLE",
  message: `Package ${ROOT} is private and not accessible from this instance.`,
};
const FOREIGN: Origin = { visibility: "private", scope: "@other-vendor" };

function expectNothingStarted(): void {
  for (const [step, spy] of Object.entries(seams.work)) expect(spy, step).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  seams.gatekept.mockReturnValue(false);
  seams.identity.mockReturnValue({ vendorState: "approved", vendorScope: "@example-org" });
});

describe("a package private to another vendor is refused by the install batch", () => {
  it.each(["install", "update"] as const)(
    "a direct caller gets the refusal before any work and before any dependency is read: %s",
    async (rootAction) => {
      const { deps, fetched } = harness({ root: FOREIGN });
      const err = await refusalOf(
        installExtensionWithDependencies({ packageName: ROOT, version: "1.0.0", actor, rootAction }, deps),
      );
      expect(err).toMatchObject(REFUSAL);
      expect(fetched).toEqual([ROOT]);
      expectNothingStarted();
    },
  );

  it.each(["extensions_install", "extensions_update"] as const)(
    "the tool gets the same refusal, from the batch: %s",
    async (tool) => {
      const { deps, fetched } = harness({ root: FOREIGN });
      seams.deps = deps;
      seams.summary.mockImplementation(async ({ packageName }: { packageName: string }) =>
        summaryOf(packageName, { root: FOREIGN }),
      );
      const err = await refusalOf(
        createExtensionsPrimitiveHandlers()[tool]({ packageName: ROOT, packageVersion: "1.0.0" }, actor),
      );
      expect(err).toMatchObject(REFUSAL);
      expect(fetched).toEqual([ROOT]);
      expectNothingStarted();
    },
  );

  it("an instance without an approved vendor scope is refused too", async () => {
    seams.identity.mockReturnValue(null);
    const { deps } = harness({ root: { visibility: "private", scope: "@example-org" } });
    const err = await refusalOf(
      installExtensionWithDependencies({ packageName: ROOT, version: "1.0.0", actor }, deps),
    );
    expect(err).toMatchObject(REFUSAL);
    expectNothingStarted();
  });

  // red-first-pin: a private package of the instance's own vendor scope installs
  it("a private package of the instance's own vendor scope installs", async () => {
    const { deps } = harness({ root: { visibility: "private", scope: "@example-org" } });
    await installExtensionWithDependencies({ packageName: ROOT, version: "1.0.0", actor }, deps);
    expect(seams.work.install).toHaveBeenCalledTimes(2);
  });

  // red-first-pin: a package without an origin block installs, as before
  it("a package without an origin block installs, as before", async () => {
    const { deps } = harness({});
    await installExtensionWithDependencies({ packageName: ROOT, version: "1.0.0", actor }, deps);
    expect(seams.work.install).toHaveBeenCalledTimes(2);
  });

  // red-first-pin: the check reads the requested package only, as before
  it("the check reads the requested package only, as before", async () => {
    const { deps } = harness({ dep: FOREIGN });
    await installExtensionWithDependencies({ packageName: ROOT, version: "1.0.0", actor }, deps);
    expect(seams.work.install).toHaveBeenCalledTimes(2);
  });

  // red-first-pin: on a gatekept install the marketplace's authorization decides, as before
  it("on a gatekept install the marketplace's authorization decides, as before", async () => {
    seams.gatekept.mockReturnValue(true);
    const { deps } = harness({ root: FOREIGN });
    await installExtensionWithDependencies({ packageName: ROOT, version: "1.0.0", actor }, deps);
    expect(seams.work.install).toHaveBeenCalledTimes(2);
  });
});
