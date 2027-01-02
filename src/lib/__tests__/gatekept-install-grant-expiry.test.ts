// The end of an install permission (cinatra#9282). The marketplace answers
// `expires_at` as a whole number of seconds. The answers below run through the
// real HTTP client and the real resolver; only the network, the instance
// credential, the registry and the store are replaced.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { callToolMock } = vi.hoisted(() => ({ callToolMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@modelcontextprotocol/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/client")>();
  return {
    ...actual,
    Client: vi.fn(function (this: Record<string, unknown>) {
      this.connect = async () => {};
      this.callTool = callToolMock;
      this.close = async () => {};
    }),
    StreamableHTTPClientTransport: vi.fn(function () {}),
  };
});
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => ({}) }));
vi.mock("@/lib/marketplace-credentials", () => ({
  resolveConsumerOrVendorMarketplaceToken: () => "instance-bearer",
}));

import type { Actor } from "@cinatra-ai/extension-types";
import { isAutoInstallableEdge } from "@cinatra-ai/extensions/dependency-closure";
import { parseManifestDependencyEdges } from "@cinatra-ai/extensions/manifest-dependencies";
import { classifyMarketplaceFailure } from "../../../packages/extensions/src/screens/marketplace-failure-copy";
import {
  planDependencyInstall,
  type DependencyPlanDeps,
} from "@/lib/extension-dependency-plan";
import {
  installExtensionWithDependencies,
  type InstallBatchSagaDeps,
} from "@/lib/extension-install-batch";
import type { InstallBatch } from "@/lib/extension-install-batch-ops";
import {
  getActiveInstallGrantContext,
  withInstallGrantContext,
} from "@/lib/extension-install-grant-context";
import {
  computeClosureHash,
  GrantRefreshUnavailableError,
  refreshGatekeptInstallGrant,
  resolveGatekeptInstallConfig,
  type GatekeptInstallResolution,
} from "@/lib/gatekept-install";

const ROOT = "@example-org/root";
const DEP = "@example-org/dep";
const BROKER = "https://broker.example/install/v1";
const CLOSURE = [{ name: DEP, version: "1.0.0" }];
const DAY_SECONDS = 24 * 60 * 60;
/** A fixed clock on a whole second. */
const NOW_SECONDS = 1_800_000_000;

/** The authorize answer with the fields the marketplace sends. */
function authorizeAnswer(expiresAt: unknown) {
  return {
    grant: "first.grant",
    kind: "agent",
    resolved_version: "1.0.0",
    broker_base_url: BROKER,
    closure: CLOSURE,
    expires_at: expiresAt,
    closure_hash: computeClosureHash(CLOSURE),
    op: "op-1",
  };
}

/** The renewal answer: a new grant, no kind. */
function refreshAnswer(expiresAt: unknown) {
  const answer: Record<string, unknown> = { ...authorizeAnswer(expiresAt), grant: "renewed.grant" };
  delete answer.kind;
  return answer;
}

/** What the marketplace answers, by tool. */
function marketplaceAnswers(first: unknown, ...renewal: unknown[]): void {
  callToolMock.mockImplementation(async ({ name }: { name: string }) => {
    if (name === "cinatra-extension-install-authorize") {
      return { structuredContent: authorizeAnswer(first) };
    }
    if (name === "cinatra-extension-install-grant-refresh" && renewal.length === 1) {
      return { structuredContent: refreshAnswer(renewal[0]) };
    }
    throw new Error(`unexpected marketplace call: ${name}`);
  });
}

function currentResolution(): GatekeptInstallResolution {
  return {
    config: { registryUrl: BROKER, packageScope: "@example-org", token: "first.grant", uiUrl: null },
    authorize: {
      kind: "agent",
      resolvedVersion: "1.0.0",
      closure: CLOSURE,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    },
  };
}

const rootBinding = {
  packageName: ROOT,
  version: "1.0.0",
  closureHash: computeClosureHash(CLOSURE),
};

async function thrownBy(run: Promise<unknown>): Promise<Error> {
  return run.then(
    () => {
      throw new Error("the expiry was accepted");
    },
    (err: unknown) => err as Error,
  );
}

beforeEach(() => {
  callToolMock.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

function fixClock(offsetMs = 0): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW_SECONDS * 1000 + offsetMs);
}

describe("the first answer in the marketplace's real form", () => {
  it("ends as an ISO text of the same moment", async () => {
    fixClock();
    marketplaceAnswers(NOW_SECONDS + 120);

    await expect(resolveGatekeptInstallConfig(ROOT, "1.0.0")).resolves.toEqual({
      config: { registryUrl: BROKER, packageScope: "@example-org", token: "first.grant", uiUrl: null },
      authorize: {
        kind: "agent",
        resolvedVersion: "1.0.0",
        closure: CLOSURE,
        expiresAt: new Date((NOW_SECONDS + 120) * 1000).toISOString(),
      },
    });
    expect(callToolMock).toHaveBeenCalledTimes(1);
  });
});

/** A batch over the real planner, runner, grant context and resolver. */
function batchDeps() {
  const planDeps: DependencyPlanDeps = {
    fetchSummary: async (packageName) => {
      const dependencies =
        packageName === ROOT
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
        kind: "agent",
        manifest: { name: packageName, version: "1.0.0", cinatra: { kind: "agent", dependencies } },
      };
    },
    parseEdges: (manifest, packageName) =>
      parseManifestDependencyEdges(manifest, { packageName }).edges,
    isAutoInstallableEdge,
    readInstalledRows: async () => [],
  };
  let batch: InstallBatch | undefined;
  /** The grant each installed member ran under. */
  const installed: [string, string | null | undefined][] = [];
  const deps = {
    isGatekeptInstallEnabled: () => true,
    authorizeRoot: (packageName: string, version?: string) =>
      resolveGatekeptInstallConfig(packageName, version),
    refreshGrant: refreshGatekeptInstallGrant,
    withGrantContext: withInstallGrantContext,
    getActiveGrantContext: getActiveInstallGrantContext,
    withGlobalLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
    withSagaOwnedFanout: async (_root: string, fn: () => Promise<unknown>) => fn(),
    withPackageInstallLock: async (_name: string, fn: () => Promise<unknown>) => fn(),
    plan: (input: Parameters<InstallBatchSagaDeps["plan"]>[0]) =>
      planDependencyInstall(input, planDeps),
    installMember: async ({ packageName }: { packageName: string }) => {
      installed.push([packageName, getActiveInstallGrantContext()?.resolution.config.token]);
    },
    updateMemberPackage: async () => undefined,
    installMemberSideBySide: async () => undefined,
    uninstallMemberRowScoped: async () => undefined,
    uninstallSideBySideMember: async () => undefined,
    triggerAgentRuntimeReload: async () => ({ ok: true }),
    notifyRuntimeWarnings: async () => undefined,
    isMemberProtected: async () => false,
    listScopedRowIds: async () => [],
    readInstallOpForVersion: async () => null,
    agentRuntimeNotLoaded: async () => null,
    readLiveRowVersion: async () => ({ present: false }),
    readInstallOp: async () => null,
    ledger: {
      begin: async (input: Parameters<InstallBatchSagaDeps["ledger"]["begin"]>[0]) => {
        batch = { ...input, phase: "planning", createdAt: "", updatedAt: "" };
        return batch;
      },
      setPhase: async () => batch!,
      updateMember: async () => batch!,
      listActive: async () => [],
    },
    now: () => Date.now(),
  } as unknown as InstallBatchSagaDeps;
  return { deps, installed };
}

const actor: Actor = { actorType: "human", source: "ui", userId: "u1", orgId: null };

describe("a batch with a dependency on the marketplace's real answer", () => {
  it("installs the dependency and then the root", async () => {
    marketplaceAnswers(Math.floor(Date.now() / 1000) + 120);
    const { deps, installed } = batchDeps();

    await installExtensionWithDependencies({ packageName: ROOT, version: "1.0.0", actor }, deps);

    expect(installed).toEqual([
      [DEP, "first.grant"],
      [ROOT, "first.grant"],
    ]);
    expect(callToolMock).toHaveBeenCalledTimes(1);
  });

  it("renews a first permission with less than a minute left before a member is installed", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    marketplaceAnswers(nowSeconds + 30, nowSeconds + 120);
    const { deps, installed } = batchDeps();

    await installExtensionWithDependencies({ packageName: ROOT, version: "1.0.0", actor }, deps);

    expect(installed).toEqual([
      [DEP, "renewed.grant"],
      [ROOT, "renewed.grant"],
    ]);
    expect(callToolMock).toHaveBeenCalledTimes(2);
  });
});

const UNPARSEABLE = "returned an unparseable expiry";
const INVALID = "returned an invalid expiry";
const TOO_FAR = "returned an implausibly far-future expiry";
const NOT_FUTURE = "returned an expiry that is not in the future";
const INSIDE_MARGIN = "returned a grant already at/inside the near-expiry margin";

/** name, value, reason of the first answer, reason of the renewal. */
const REFUSED: [string, unknown, string, string][] = [
  ["a date text", "2027-01-15T08:02:00Z", UNPARSEABLE, UNPARSEABLE],
  ["a string of digits", String(NOW_SECONDS + 120), UNPARSEABLE, UNPARSEABLE],
  ["null", null, UNPARSEABLE, UNPARSEABLE],
  ["no value", undefined, UNPARSEABLE, UNPARSEABLE],
  ["not a number", Number.NaN, UNPARSEABLE, UNPARSEABLE],
  ["infinity", Number.POSITIVE_INFINITY, UNPARSEABLE, UNPARSEABLE],
  ["a fraction", NOW_SECONDS + 120.5, UNPARSEABLE, UNPARSEABLE],
  ["zero", 0, UNPARSEABLE, UNPARSEABLE],
  ["a negative number", -1, UNPARSEABLE, UNPARSEABLE],
  ["a number no date can hold", 1e20, INVALID, INVALID],
  ["milliseconds", (NOW_SECONDS + 120) * 1000, TOO_FAR, TOO_FAR],
  ["a past moment", NOW_SECONDS - 1, NOT_FUTURE, INSIDE_MARGIN],
  ["the present moment", NOW_SECONDS, NOT_FUTURE, INSIDE_MARGIN],
  ["one second over a day", NOW_SECONDS + DAY_SECONDS + 1, TOO_FAR, TOO_FAR],
];

describe("a refused expiry in the first answer", () => {
  it.each(REFUSED)("%s is refused with its reason", async (_name, value, reason) => {
    fixClock();
    marketplaceAnswers(value);

    const err = await thrownBy(resolveGatekeptInstallConfig(ROOT, "1.0.0"));

    expect(err.name).toBe("MarketplaceMcpError");
    expect(err).toMatchObject({ httpStatus: 502, responseBody: "" });
    expect(err.message).toContain(`for ${ROOT}@1.0.0 ${reason}`);
    // The person is asked to try again.
    expect(classifyMarketplaceFailure(err)).toBe("retryable");
  });

  it("starts no batch work", async () => {
    marketplaceAnswers("2027-01-15T08:02:00Z");
    const { deps, installed } = batchDeps();

    const err = await thrownBy(
      installExtensionWithDependencies({ packageName: ROOT, version: "1.0.0", actor }, deps),
    );

    expect(err.message).toContain(UNPARSEABLE);
    expect(installed).toEqual([]);
  });
});

describe("a refused expiry in a renewal", () => {
  it.each(REFUSED)("%s is refused with its reason", async (_name, value, _first, reason) => {
    fixClock();
    marketplaceAnswers(NOW_SECONDS + 120, value);

    const err = await thrownBy(refreshGatekeptInstallGrant(currentResolution(), rootBinding));

    expect(err).toBeInstanceOf(GrantRefreshUnavailableError);
    expect(err.message).toContain(`for ${ROOT}@1.0.0 ${reason}`);
    expect(err.message).toContain("newly-installed members are compensated");
  });
});

describe("the limits of an expiry", () => {
  it.each([
    ["half a second ahead", NOW_SECONDS + 1, 500],
    ["one second ahead", NOW_SECONDS + 1, 0],
    ["a whole day ahead", NOW_SECONDS + DAY_SECONDS, 0],
  ])("the first answer accepts %s", async (_name, value, offsetMs) => {
    fixClock(offsetMs);
    marketplaceAnswers(value);

    const out = await resolveGatekeptInstallConfig(ROOT, "1.0.0");

    expect(out.authorize.expiresAt).toBe(new Date(value * 1000).toISOString());
  });

  it.each([
    ["a whole minute ahead", NOW_SECONDS + 60],
    ["a whole day ahead", NOW_SECONDS + DAY_SECONDS],
  ])("a renewal accepts %s", async (_name, value) => {
    fixClock();
    marketplaceAnswers(NOW_SECONDS + 120, value);

    const out = await refreshGatekeptInstallGrant(currentResolution(), rootBinding);

    expect(out.authorize.expiresAt).toBe(new Date(value * 1000).toISOString());
  });

  it("a renewal refuses a millisecond under a minute", async () => {
    fixClock(1);
    marketplaceAnswers(NOW_SECONDS + 120, NOW_SECONDS + 60);

    const err = await thrownBy(refreshGatekeptInstallGrant(currentResolution(), rootBinding));

    expect(err.message).toContain(INSIDE_MARGIN);
  });
});
