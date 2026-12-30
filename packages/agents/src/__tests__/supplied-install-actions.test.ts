/**
 * THE UPLOAD SCREEN'S SERVER BOUNDARY (cinatra#3204 leg 3 — criteria 13, 14, 15,
 * 21, and the scope half of 32).
 *
 * The claims under test are the ones an operator cannot see and therefore cannot
 * check for themselves:
 *
 *   - an ABSENT install scope refuses, for every kind, before anything is
 *     installed (the supplied road's fail-closed rule);
 *   - a target the actor lacks authority for is refused SERVER-SIDE even though
 *     the client sent it;
 *   - the chosen target becomes the canonical row ANCHOR through the shared
 *     contract, not through a second derivation;
 *   - a failed access write ROLLS A FRESH INSTALL BACK, and never touches a row
 *     that was already live.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const session = vi.hoisted(() => ({
  user: { id: "u1" },
  session: { activeOrganizationId: "org-1" },
}));
const authState = vi.hoisted(() => ({
  requireAdminSession: vi.fn(async () => session),
  isPlatformAdmin: vi.fn(() => true),
  buildCanDoOptsFromSession: vi.fn(async () => ({ orgRole: "org_admin" })),
}));
vi.mock("@/lib/auth-session", () => authState);

const authz = vi.hoisted(() => ({
  readActorRolesForInstall: vi.fn(() => ({ principalId: "u1", organizationId: "org-1" })),
  assertTargetBelongsToActiveOrg: vi.fn(async () => ({ projectOwnership: null })),
  assertCanInstallAtTarget: vi.fn(async () => undefined),
}));
vi.mock("../install-target-authz", () => authz);

const road = vi.hoisted(() => ({
  prepareSuppliedArchiveSnapshot: vi.fn(async () => ({
    package: {
      kind: "artifact",
      packageName: "@acme/thing-artifact",
      version: "1.0.0",
      contentDigest: "a".repeat(64),
      provenance: { type: "local", path: "x.tgz", contentDigest: "a".repeat(64) },
    },
    tarball: new Uint8Array([1]),
    provenance: { type: "local", path: "x.tgz", contentDigest: "a".repeat(64) },
    validatorRan: true,
  })),
  candidateFromPreparedArchive: vi.fn((prepared: { package: Record<string, unknown>; provenance: unknown; validatorRan: boolean }) => ({
    kind: prepared.package.kind,
    packageName: prepared.package.packageName,
    version: prepared.package.version,
    provenance: prepared.provenance,
    validatorRan: prepared.validatorRan,
  })),
  installSuppliedCandidate: vi.fn(async () => undefined),
  prepareSuppliedRepositorySnapshot: vi.fn(),
}));
vi.mock("@/lib/supplied-package-install", () => road);

const store = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  readInstalledExtensionByIdentity: vi.fn(async () => null as Record<string, unknown> | null),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async (name: string) => store.rows.filter((row) => row.packageName === name)),
  readInstalledExtensionsByPackageNames: vi.fn(async (names: string[]) =>
    new Map(names.map((name) => [name, store.rows.filter((row) => row.packageName === name)]))),
  readInstalledExtensionByIdentity: (...a: unknown[]) =>
    store.readInstalledExtensionByIdentity(...(a as [])),
}));

const access = vi.hoisted(() => ({
  setExtensionInstallAccess: vi.fn(async () => undefined),
}));
vi.mock("@cinatra-ai/extensions/install-access-contract", () => access);

const registry = vi.hoisted(() => ({
  extensionRegistry: { uninstall: vi.fn(async () => undefined) },
}));
vi.mock("@cinatra-ai/extensions", () => registry);

vi.mock("../materialize-agent-package", () => ({
  withInstallLock: (_pkg: string, fn: () => Promise<unknown>) => fn(),
}));

// The agents LISTING's own reader: the agent kind's observable is resolved
// through it (cinatra#3204 leg 4), because `/agents` carries only the templates
// with a human-in-the-loop signal of their own. The template here declares one,
// so the agent case below still measures the map it is named for; the
// conditional half has its own suite
// (supplied-install-observable-and-precondition.test.ts).
vi.mock("../store", () => ({
  readAgentTemplateByPackageName: vi.fn(async () => ({ id: "tpl-1" })),
  readInstalledAgentTemplates: vi.fn(async () => [
    {
      id: "tpl-1",
      packageName: "@acme/thing-agent",
      hitlRequired: true,
      hitlScreens: ["review"],
      gatedSteps: null,
      agentDependencies: null,
      sourceType: "internal",
    },
  ]),
}));

// The skill kind's consent recorder — server state this suite is not about.
vi.mock("@/lib/anthropic-skill-config-service", () => ({
  snapshotSkillPackageIds: () => new Set<string>(),
  resolveInstalledClosure: () => [],
  recordSkillInstallConsent: () => ({
    grant: false,
    reason: "not-asked",
    outcome: "The skill stays excluded from upload.",
  }),
  buildInstallConsentPrompt: () => ({
    headline: "h",
    advisory: "a",
    closureLines: [],
    closureDigest: "d",
    consentApplies: false,
  }),
}));

import { installSuppliedArchiveAction } from "../supplied-install-actions";

const ZIP = Buffer.from("zip").toString("base64");

beforeEach(() => {
  vi.clearAllMocks();
  store.rows.length = 0;
  store.readInstalledExtensionByIdentity.mockResolvedValue({
    id: "iext-1",
    kind: "artifact",
    status: "active",
  } as never);
  access.setExtensionInstallAccess.mockResolvedValue(undefined as never);
  authz.assertCanInstallAtTarget.mockResolvedValue(undefined as never);
});

describe("the fail-closed scope rule (criterion 13)", () => {
  it("refuses an install with no chosen scope, and installs nothing", async () => {
    const result = await installSuppliedArchiveAction({ zipBase64: ZIP });
    expect(result.ok).toBe(false);
    expect("error" in result && result.error).toMatch(/install scope is required/);
    expect(road.installSuppliedCandidate).not.toHaveBeenCalled();
    expect(road.prepareSuppliedArchiveSnapshot).not.toHaveBeenCalled();
  });

  it("refuses when the session has no active organization", async () => {
    authState.requireAdminSession.mockResolvedValueOnce({
      user: { id: "u1" },
      session: { activeOrganizationId: null },
    } as never);
    const result = await installSuppliedArchiveAction({
      zipBase64: ZIP,
      accessTarget: { level: "workspace", id: "org-1" },
    });
    expect(result.ok).toBe(false);
    expect(road.installSuppliedCandidate).not.toHaveBeenCalled();
  });
});

describe("installer authority stays server-side (criterion 14)", () => {
  it("refuses a target the actor lacks authority for, even when the client sends it", async () => {
    authz.assertCanInstallAtTarget.mockRejectedValueOnce(new Error("forbidden"));
    const result = await installSuppliedArchiveAction({
      zipBase64: ZIP,
      accessTarget: { level: "team", id: "team-9" },
    });
    expect(result.ok).toBe(false);
    expect(road.installSuppliedCandidate).not.toHaveBeenCalled();
  });
});

describe("the chosen target becomes the row anchor (criterion 15)", () => {
  it("installs a WORKSPACE target at the workspace anchor, not the actor's org", async () => {
    const result = await installSuppliedArchiveAction({
      zipBase64: ZIP,
      accessTarget: { level: "workspace", id: "forged-by-the-client" },
    });
    expect(result.ok).toBe(true);
    const call = (road.installSuppliedCandidate.mock.calls[0] as unknown as unknown[])[0] as {
      rowOwnership: { ownerLevel: string; organizationId: string | null };
    };
    expect(call.rowOwnership.ownerLevel).toBe("workspace");
    expect(call.rowOwnership.organizationId).toBeNull();
  });

  it("installs an ORGANIZATION target at the organization anchor", async () => {
    await installSuppliedArchiveAction({
      zipBase64: ZIP,
      accessTarget: { level: "organization", id: "org-1" },
    });
    const call = (road.installSuppliedCandidate.mock.calls[0] as unknown as unknown[])[0] as {
      rowOwnership: { ownerLevel: string; organizationId: string | null };
    };
    expect(call.rowOwnership.ownerLevel).toBe("organization");
    expect(call.rowOwnership.organizationId).toBe("org-1");
  });
});

describe("the access write is fail-closed (criteria 13, 32)", () => {
  it("rolls a FRESH install back when the access write fails", async () => {
    store.readInstalledExtensionByIdentity
      // pre-install snapshot: nothing was there
      .mockResolvedValueOnce(null as never)
      // the post-install row the access write keys on
      .mockResolvedValueOnce({ id: "iext-1", kind: "artifact", status: "active" } as never)
      // the rollback's own read
      .mockResolvedValueOnce({ id: "iext-1", kind: "artifact", status: "active" } as never)
      // after the rollback
      .mockResolvedValueOnce(null as never);
    access.setExtensionInstallAccess.mockRejectedValueOnce(new Error("policy write failed"));

    const result = await installSuppliedArchiveAction({
      zipBase64: ZIP,
      accessTarget: { level: "workspace", id: "org-1" },
    });
    expect(result.ok).toBe(false);
    expect("stage" in result && result.stage).toBe("access");
    expect(registry.extensionRegistry.uninstall).toHaveBeenCalledTimes(1);
  });

  it("never uninstalls a row that was ALREADY live — it reports the partial state", async () => {
    store.readInstalledExtensionByIdentity
      .mockResolvedValueOnce({ id: "iext-1", kind: "artifact", status: "active" } as never)
      .mockResolvedValueOnce({ id: "iext-1", kind: "artifact", status: "active" } as never);
    access.setExtensionInstallAccess.mockRejectedValueOnce(new Error("policy write failed"));

    const result = await installSuppliedArchiveAction({
      zipBase64: ZIP,
      accessTarget: { level: "workspace", id: "org-1" },
    });
    expect(result.ok).toBe(false);
    expect("stage" in result && result.stage).toBe("access-partial");
    expect(registry.extensionRegistry.uninstall).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// WHAT AUDIENCE THE CHOSEN TARGET ACTUALLY PERSISTS (cinatra#3785).
//
// The anchor suite above measures the row identity. This one measures the other
// half of the same contract: the policy the sanctioned writer is called with.
// The defect it pins is the organization target on a kind whose install default
// is OWNER-ONLY (agent_template / skill_package): with no policy supplied the
// writer applied that default, and an owner-only reach is admitted by no
// organization vantage, so the organization's own Agents tab listed nothing.
//
// The team and project targets are asserted beside it because they are what the
// organization target is supposed to look like, and because a fix that reached
// them would be a regression. The artifact case is asserted because its
// established deferral MUST survive: an artifact's organization-target default
// is the contract's business, not this road's.
// ---------------------------------------------------------------------------
describe("the audience the chosen target persists (cinatra#3785)", () => {
  const AGENT_SNAPSHOT = {
    package: {
      kind: "agent",
      packageName: "@acme/thing-agent",
      version: "1.0.0",
      contentDigest: "a".repeat(64),
      provenance: { type: "local", path: "x.tgz", contentDigest: "a".repeat(64) },
    },
    tarball: new Uint8Array([1]),
    provenance: { type: "local", path: "x.tgz", contentDigest: "a".repeat(64) },
    validatorRan: true,
  };

  const lastAccessCall = () =>
    (access.setExtensionInstallAccess.mock.calls.at(-1) as unknown as unknown[])[0] as {
      kind: string;
      resourceId: string;
      policy?: {
        runListVisibility: string[];
        runDataVisibility: string[];
        runExecuteVisibility: string[];
        allowRunSharing: boolean;
      };
    };

  const scopedTo = (token: string) => ({
    runListVisibility: [token],
    runDataVisibility: [token],
    runExecuteVisibility: [token],
    allowRunSharing: false,
  });

  async function installAgentAt(accessTarget: { level: string; id: string }) {
    road.prepareSuppliedArchiveSnapshot.mockResolvedValueOnce(AGENT_SNAPSHOT as never);
    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget } as never);
    expect(result.ok).toBe(true);
    return lastAccessCall();
  }

  it("an ORGANIZATION target on an agent writes the org:<id> audience, not the owner-only default", async () => {
    const call = await installAgentAt({ level: "organization", id: "org-1" });
    expect(call.kind).toBe("agent_template");
    expect(call.policy).toEqual(scopedTo("org:org-1"));
  });

  it("a TEAM target on an agent keeps its team:<id> audience", async () => {
    const call = await installAgentAt({ level: "team", id: "team-9" });
    expect(call.policy).toEqual(scopedTo("team:team-9"));
  });

  it("a PROJECT target on an agent keeps its project:<id> audience", async () => {
    const call = await installAgentAt({ level: "project", id: "proj-7" });
    expect(call.policy).toEqual(scopedTo("project:proj-7"));
  });

  it("an ORGANIZATION target on an ARTIFACT still defers to the kind's install default", async () => {
    const result = await installSuppliedArchiveAction({
      zipBase64: ZIP,
      accessTarget: { level: "organization", id: "org-1" },
    } as never);
    expect(result.ok).toBe(true);
    const call = lastAccessCall();
    expect(call.kind).toBe("artifact");
    expect(call.policy).toBeUndefined();
  });
});

describe("what a successful install points the operator at (criterion 21)", () => {
  it("names the artifact kind's own observable", async () => {
    const result = await installSuppliedArchiveAction({
      zipBase64: ZIP,
      accessTarget: { level: "workspace", id: "org-1" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.kind).toBe("artifact");
      expect(result.observable.href).toBe("/configuration/extensions");
    }
  });
});

describe("the dependencies an upload did not install (cinatra#7014)", () => {
  it("are named in the answer, and nothing more is installed", async () => {
    const edge = (packageName: string, edgeType: string, requirement: string) => ({
      packageName, kind: "connector", edgeType, requirement, versionConstraint: { kind: "semver-range", range: "^1.0.0" },
    });
    store.rows.push(
      // The copy in the application image, beside the one that was uploaded.
      {
        id: "iext-0", packageName: "@acme/thing-artifact", kind: "artifact", status: "active", version: "1.0.0", source: { type: "bundled" },
        ownerLevel: "platform", organizationId: null, dependencies: [edge("@acme/image-connector", "peer", "required")],
      },
      {
        id: "iext-1", packageName: "@acme/thing-artifact", kind: "artifact", status: "active", version: "1.0.0", source: { type: "verdaccio" },
        ownerLevel: "workspace", organizationId: null,
        dependencies: [edge("@acme/wish-connector", "runtime", "optional"), edge("@acme/peer-connector", "peer", "required"), edge("@acme/here-connector", "peer", "required")],
      },
      { id: "iext-2", packageName: "@acme/here-connector", status: "active", organizationId: null, dependencies: [] },
    );
    const result = await installSuppliedArchiveAction({ zipBase64: ZIP, accessTarget: { level: "workspace", id: "org-1" } });
    expect(result).toMatchObject({
      ok: true,
      notInstalledDependencies: [
        { packageName: "@acme/wish-connector", requirement: "optional", version: "^1.0.0" },
        { packageName: "@acme/peer-connector", edgeType: "peer", version: "^1.0.0" },
      ],
    });
    expect(road.installSuppliedCandidate).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// EVERY kind's own observable (criterion 21), not only the artifact one.
//
// The artifact case above proved the shape. It could not prove the map, and the
// map is the whole claim: a kind whose install ends on a surface the screen does
// not point at is an install the operator cannot see.
// ---------------------------------------------------------------------------
describe("what a successful install points the operator at, per kind (criterion 21)", () => {
  const CASES = [
    // The agent case carries a human-in-the-loop signal (see the ../store mock),
    // which is what puts it on the run picker at all.
    { kind: "agent", packageName: "@acme/thing-agent", href: "/agents" },
    // Criterion 21 names the skill's observable as the catalog queried BY
    // PACKAGE NAME, and the catalog's table pages — so the unfiltered catalog
    // would land the operator on a page the fresh row need not be on.
    {
      kind: "skill",
      packageName: "@acme/thing-skill",
      href: `/skills?q=${encodeURIComponent("@acme/thing-skill")}`,
    },
    { kind: "artifact", packageName: "@acme/thing-artifact", href: "/configuration/extensions" },
    // The connector kind names the connector's OWN configuration surface — its
    // dispatch route. The address it used to name, /configuration/connectors, is
    // not a page this product serves.
    {
      kind: "connector",
      packageName: "@acme/thing-connector",
      href: "/connectors/acme/thing-connector/setup",
    },
  ] as const;

  for (const testCase of CASES) {
    it(`the ${testCase.kind} kind lands on ${testCase.href}`, async () => {
      road.prepareSuppliedArchiveSnapshot.mockResolvedValueOnce({
        package: {
          kind: testCase.kind,
          packageName: testCase.packageName,
          version: "1.0.0",
          contentDigest: "a".repeat(64),
          provenance: { type: "local", path: "x.tgz", contentDigest: "a".repeat(64) },
        },
        tarball: new Uint8Array([1]),
        provenance: { type: "local", path: "x.tgz", contentDigest: "a".repeat(64) },
        validatorRan: true,
      } as never);
      store.readInstalledExtensionByIdentity.mockResolvedValue({
        id: "iext-1",
        kind: testCase.kind,
        status: "active",
      } as never);

      const result = await installSuppliedArchiveAction({
        zipBase64: ZIP,
        accessTarget: { level: "workspace", id: "org-1" },
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.kind).toBe(testCase.kind);
        expect(result.observable.href).toBe(testCase.href);
        expect(result.observable.label.length).toBeGreaterThan(0);
      }
    });
  }
});
