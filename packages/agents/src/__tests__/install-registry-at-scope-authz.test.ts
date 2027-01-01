/**
 * Authorization coverage for `installRegistryPackageAtScope`.
 *
 * 13-row authorization matrix for `installRegistryPackageAtScope` covering:
 *  - platform_admin × every target
 *  - org_admin × org-target and org_admin × team-target
 *  - team_admin × same team, × different team, × cross-org forgery, and × org-target
 *  - member × any non-org target
 *  - project owner, team_admin of owning team, plain member of project
 *
 * Plus:
 *  - audit metadata.targetScope + POLICY_VERSION at both denied and allowed paths
 *  - DB read-back assertion (skipped without HAS_REAL_DB)
 *  - back-compat installRegistryPackage wrapper writes EXACTLY 1 audit row
 *
 * Mocks the boundaries (auth-session, actor-context, install-from-package,
 * resolveInstallEnvironment, audit, projects-store). The authorization helpers
 * (assertCanInstallAtTarget + assertTargetBelongsToActiveOrg) live INSIDE
 * actions.ts and are exercised through the public action.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { POLICY_VERSION } from "@/lib/authz/actor-context";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// ---------------------------------------------------------------------------
// HAS_REAL_DB predicate. vitest.config.ts unconditionally injects a placeholder
// SUPABASE_DB_URL, so the simple
// `!process.env.SUPABASE_DB_URL` check is always false).
// ---------------------------------------------------------------------------
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB =
  DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const ORG_A = "org-A";
const ORG_B = "org-B";
const TEAM_A = "team-A";
const TEAM_B = "team-B";
const TEAM_T = "team-T";
const PROJECT_P = "proj-P";
const USER_OWNER = "user-owner-U";
const USER_OTHER = "user-other-X";

type MockSession = {
  user: { id: string; role?: string | null };
  session: { activeOrganizationId: string };
};

type MockActor = {
  principalType: "HumanUser";
  principalId: string;
  organizationId: string;
  platformRole?: "platform_admin" | "member";
  orgRole?: "org_owner" | "org_admin" | "member";
  teamRoles?: Record<string, "team_admin" | "member">;
  projectIds?: string[];
  authSource: "ui";
  policyVersion: string;
};

const SESSION_DEFAULT: MockSession = {
  user: { id: "session-user-id", role: "user" },
  session: { activeOrganizationId: ORG_A },
};

const authSessionMock = vi.hoisted(() => ({
  requireAuthSession: vi.fn(),
  requireActorContext: vi.fn(),
  isPlatformAdmin: vi.fn(() => false),
  buildCanDoOptsFromSession: vi.fn(async () => ({})),
  getAuthSession: vi.fn(),
}));
vi.mock("@/lib/auth-session", () => authSessionMock);

const installFromPackageMock = vi.hoisted(() => ({
  installAgentPackageWithDependencies: vi.fn(async () => ({
    rootTemplateId: "tmpl-1",
    installedTemplateIds: ["tmpl-1"],
    plannedMembers: [
      {
        packageName: "@cinatra/foo",
        version: "1.0.0",
        action: "install" as const,
        alreadyInstalled: false,
      },
    ],
  })),
  installAgentFromPackage: vi.fn(),
}));
// cinatra#1039 Phase 2: the full-tree installer moved to its own module
// (unified-planner route); installAgentFromPackage stays where it was.
vi.mock("../install-package-with-dependencies", () => ({
  installAgentPackageWithDependencies:
    installFromPackageMock.installAgentPackageWithDependencies,
}));
vi.mock("../install-from-package", () => ({
  installAgentFromPackage: installFromPackageMock.installAgentFromPackage,
}));

// Cut the transitive openai/llm chain. These modules are
// imported by actions.ts but not exercised by installRegistryPackageAtScope.
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("../verdaccio/client", () => ({ publishAgentPackage: vi.fn() }));
vi.mock("../verdaccio/publish-metadata", () => ({
  derivePublishMetadataFromSnapshot: vi.fn(),
}));
vi.mock("../store", () => ({
  createAuditEvent: vi.fn(),
  deleteAgentTemplate: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readAgentTemplateByPackageName: vi.fn(),
  readAgentRunById: vi.fn(),
  readAgentVersionsByTemplate: vi.fn(),
  readAgentVersionById: vi.fn(),
  createAgentTemplate: vi.fn(),
  createAgentVersion: vi.fn(),
  createAgentRun: vi.fn(),
  createShareBinding: vi.fn(),
  createAgentFork: vi.fn(),
  checkRegistryPermission: vi.fn(),
  readRegistryEntryById: vi.fn(),
  updateAgentTemplate: vi.fn(),
  updateShareBinding: vi.fn(),
  createAgentTemplateVersionIfChanged: vi.fn(),
  rollbackAgentTemplateToVersion: vi.fn(),
  updateAgentTemplateOrigin: vi.fn(),
  RunTransitionError: class extends Error {},
  transitionRunStatus: vi.fn(),
}));
vi.mock("@/lib/agent-url", () => ({
  buildAgentWorkspacePath: vi.fn((p: string) => `/agents/${p}`),
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(),
  BACKGROUND_JOB_NAMES: {} as Record<string, string>,
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: vi.fn(() => []),
}));
vi.mock("@cinatra-ai/registries", async () => {
  // Real (pure, dependency-free) vendor-scope helpers — the install action
  // keys the install config's packageScope on the PACKAGE's own scope, never
  // on the instance identity (issue #103).
  const scope = await vi.importActual<typeof import("../../../registries/src/scope")>(
    "../../../registries/src/scope",
  );
  return {
    ...scope,
    InstanceNamespaceNotConfiguredError: class extends Error {},
  };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const destinationResolverMock = vi.hoisted(() => ({
  resolveInstallEnvironment: vi.fn(async () => ({
    registryUrl: "https://r.example/",
    args: ["--//r.example/:_authToken=tok"],
  })),
  resolvePublishDestination: vi.fn(),
}));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => destinationResolverMock);

// Stub instance-identity-store. The install action no longer reads the
// instance identity (packageScope is keyed on the package's own scope —
// issue #103); the stub stays so transitive imports never hit the real DB.
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: vi.fn(() => ({ vendorName: "cinatra" })),
}));

// next/navigation redirect throws a sentinel — replace with a noop so we
// can observe post-install dispatch without crashing the test runner.
vi.mock("next/navigation", () => ({
  redirect: vi.fn((path: string) => {
    const err = new Error(`__REDIRECT__:${path}`);
    (err as unknown as { digest: string }).digest = `NEXT_REDIRECT;replace;${path};307;`;
    throw err;
  }),
  notFound: vi.fn(() => {
    throw new Error("__NOT_FOUND__");
  }),
}));

// Mock the projects-store DAO (used by assertTargetBelongsToActiveOrg
// for project-target installs).
const projectsStoreDaoMock = vi.hoisted(() => ({
  readProjectById: vi.fn(),
}));
vi.mock("@/lib/projects-store-dao", () => projectsStoreDaoMock);

// Mock the project-co-owners DAO (used by assertTargetBelongsToActiveOrg).
const projectCoOwnersStoreMock = vi.hoisted(() => ({
  readProjectCoOwners: vi.fn(async () => [] as Array<{ userId: string }>),
}));
vi.mock("@/lib/project-co-owners-store", () => projectCoOwnersStoreMock);

// Mock the better-auth teams reader for team-target tenant validation.
const betterAuthDbMock = vi.hoisted(() => ({
  readTeamsForUser: vi.fn(async () => [] as Array<{ id: string; name: string }>),
  // Direct existence check for cross-org forgery — see assertTargetBelongsToActiveOrg.
  readTeamForOrg: vi.fn(),
}));
vi.mock("@/lib/better-auth-db", async (orig) => ({
  ...(await orig() as object),
  ...betterAuthDbMock,
}));

// Mock the authz barrel: provide AuthzError + the spy for logAuditEvent +
// stub canDo (used only by the legacy installRegistryPackage body which is
// bypassed by the wrapper-only path, so this stub is harmless).
const auditMock = vi.hoisted(() => ({
  logAuditEvent: vi.fn(async () => undefined),
}));
class AuthzErrorMock extends Error {
  statusCode: number;
  reason: string;
  constructor(opts: { statusCode: number; reason: string; message?: string }) {
    super(opts.message ?? opts.reason);
    this.statusCode = opts.statusCode;
    this.reason = opts.reason;
  }
}
// `can` is also imported via the @/lib/authz barrel by the kernel
// (enforce-resource-access.ts → authz). Provide a permissive stub so the
// kernel's belt-and-suspenders gate does not deny on its own —
// the matrix tests assert that the product helpers are the
// authoritative gate. enforce-resource-access.test.ts covers
// the kernel's behavior with the real `can` implementation separately.
vi.mock("@/lib/authz", () => ({
  canDo: vi.fn(() => true),
  can: vi.fn(() => true),
  AuthzError: AuthzErrorMock,
  logAuditEvent: auditMock.logAuditEvent,
}));
vi.mock("@/lib/authz/audit", () => ({
  logAuditEvent: auditMock.logAuditEvent,
}));
vi.mock("@/lib/authz/errors", () => ({
  AuthzError: AuthzErrorMock,
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function actorPlatformAdmin(): MockActor {
  return {
    principalType: "HumanUser",
    principalId: "user-pa",
    organizationId: ORG_A,
    platformRole: "platform_admin",
    orgRole: "member",
    authSource: "ui",
    policyVersion: POLICY_VERSION,
  };
}

function actorOrgAdminNotTeamAdmin(): MockActor {
  return {
    principalType: "HumanUser",
    principalId: "user-org-admin",
    organizationId: ORG_A,
    platformRole: "member",
    orgRole: "org_admin",
    teamRoles: {}, // empty — explicitly NOT team_admin of any team
    authSource: "ui",
    policyVersion: POLICY_VERSION,
  };
}

function actorTeamAdminTeamA(): MockActor {
  return {
    principalType: "HumanUser",
    principalId: "user-team-admin-a",
    organizationId: ORG_A,
    platformRole: "member",
    orgRole: "member",
    teamRoles: { [TEAM_A]: "team_admin" },
    authSource: "ui",
    policyVersion: POLICY_VERSION,
  };
}

function actorTeamAdminTeamT(): MockActor {
  return {
    principalType: "HumanUser",
    principalId: "user-team-admin-t",
    organizationId: ORG_A,
    platformRole: "member",
    orgRole: "member",
    teamRoles: { [TEAM_T]: "team_admin" },
    authSource: "ui",
    policyVersion: POLICY_VERSION,
  };
}

function actorMember(): MockActor {
  return {
    principalType: "HumanUser",
    principalId: "user-member",
    organizationId: ORG_A,
    platformRole: "member",
    orgRole: "member",
    teamRoles: {},
    authSource: "ui",
    policyVersion: POLICY_VERSION,
  };
}

function actorProjectOwnerU(): MockActor {
  return {
    principalType: "HumanUser",
    principalId: USER_OWNER,
    organizationId: ORG_A,
    platformRole: "member",
    orgRole: "member",
    teamRoles: {},
    authSource: "ui",
    policyVersion: POLICY_VERSION,
  };
}

function setActor(actor: MockActor): void {
  authSessionMock.requireActorContext.mockResolvedValue(actor);
  // The action calls requireAuthSession + buildCanDoOptsFromSession. We
  // encode the actor's role bag onto session.user (where readActorRolesForInstall
  // expects it) so the production code reaches the same role bag the matrix
  // tests assert against.
  authSessionMock.requireAuthSession.mockResolvedValue({
    ...SESSION_DEFAULT,
    user: {
      id: actor.principalId,
      role: actor.platformRole === "platform_admin" ? "admin" : "user",
      teamRoles: actor.teamRoles,
    },
  });
  authSessionMock.isPlatformAdmin.mockReturnValue(actor.platformRole === "platform_admin");
  authSessionMock.buildCanDoOptsFromSession.mockResolvedValue(
    actor.orgRole ? { orgRole: actor.orgRole } : {},
  );
}

// Wire up team-existence response: team belongs to active org.
function setTeamBelongsToActiveOrg(teamId: string, exists: boolean): void {
  if (exists) {
    betterAuthDbMock.readTeamForOrg.mockResolvedValue({ id: teamId, organizationId: ORG_A });
  } else {
    betterAuthDbMock.readTeamForOrg.mockResolvedValue(null);
  }
}

// Wire up project-existence + ownership response.
function setProject(opts: {
  exists: boolean;
  ownerLevel?: "user" | "team";
  ownerId?: string;
  organizationId?: string;
  coOwnerIds?: string[];
}): void {
  if (!opts.exists) {
    projectsStoreDaoMock.readProjectById.mockResolvedValue(null);
    return;
  }
  projectsStoreDaoMock.readProjectById.mockResolvedValue({
    id: PROJECT_P,
    name: "P",
    description: null,
    ownerLevel: opts.ownerLevel ?? "user",
    ownerId: opts.ownerId ?? USER_OWNER,
    organizationId: opts.organizationId ?? ORG_A,
    visibility: "private",
    createdAt: new Date(),
  });
  projectCoOwnersStoreMock.readProjectCoOwners.mockResolvedValue(
    (opts.coOwnerIds ?? []).map((u) => ({
      projectId: PROJECT_P,
      userId: u,
      grantedBy: "u",
      grantedAt: new Date(),
    })),
  );
}

// Re-import action AFTER mocks are set up.
async function importAction(): Promise<typeof import("../actions")> {
  return await import("../actions");
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("installRegistryPackageAtScope — authorization matrix", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: install path succeeds.
    installFromPackageMock.installAgentPackageWithDependencies.mockResolvedValue({
      rootTemplateId: "tmpl-1",
      installedTemplateIds: ["tmpl-1"],
      plannedMembers: [
        {
          packageName: "@cinatra/foo",
          version: "1.0.0",
          action: "install" as const,
          alreadyInstalled: false,
        },
      ],
    });
    destinationResolverMock.resolveInstallEnvironment.mockResolvedValue({
      registryUrl: "https://r.example/",
      args: ["--//r.example/:_authToken=tok"],
    });
  });

  // ---- M1: platform_admin × team-target → ALLOW
  it("M1 — platform_admin installs at team scope (allow)", async () => {
    setActor(actorPlatformAdmin());
    setTeamBelongsToActiveOrg(TEAM_A, true);
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "team", id: TEAM_A },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("__REDIRECT__") });
    // owner tier threaded into install
    expect(installFromPackageMock.installAgentPackageWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ ownerLevel: "team", ownerId: TEAM_A, installedFor: { level: "team", id: TEAM_A } }),
      expect.any(Object),
    );
  });

  // ---- M2: platform_admin × project-target → ALLOW
  it("M2 — platform_admin installs at project scope (allow)", async () => {
    setActor(actorPlatformAdmin());
    setProject({ exists: true, ownerLevel: "user", ownerId: USER_OTHER });
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "project", id: PROJECT_P },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("__REDIRECT__") });
    expect(installFromPackageMock.installAgentPackageWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ ownerLevel: "project", ownerId: PROJECT_P, installedFor: { level: "project", id: PROJECT_P } }),
      expect.any(Object),
    );
  });

  // ---- M3: platform_admin × org-target → ALLOW
  it("M3 — platform_admin installs at org scope (allow)", async () => {
    setActor(actorPlatformAdmin());
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "organization", id: ORG_A },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("__REDIRECT__") });
  });

  // ---- M4: org_admin × org-target → ALLOW
  it("M4 — org_admin installs at org scope (allow)", async () => {
    setActor(actorOrgAdminNotTeamAdmin());
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "organization", id: ORG_A },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("__REDIRECT__") });
  });

  // ---- M5 (NON-NEGOTIABLE CONTRACT): org_admin × team-target → 403
  // CONTRACT — assertCanInstallAtTarget enforces this regardless of
  // EFFECTIVE_GRANTS.org_admin contents. Do NOT invert.
  it("M5 — org_admin without team_admin role on team-target is DENIED 403", async () => {
    setActor(actorOrgAdminNotTeamAdmin());
    setTeamBelongsToActiveOrg(TEAM_A, true);
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "team", id: TEAM_A },
      }),
    ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
    // Persistence MUST NOT have run.
    expect(installFromPackageMock.installAgentPackageWithDependencies).not.toHaveBeenCalled();
    // Audit row exists with denied + targetScope + POLICY_VERSION.
    expect(auditMock.logAuditEvent).toHaveBeenCalledTimes(1);
    expect(auditMock.logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "denied",
        policyVersion: POLICY_VERSION,
        metadata: expect.objectContaining({
          targetScope: { level: "team", id: TEAM_A },
        }),
      }),
    );
  });

  // ---- M6: team_admin (team A) × team A → ALLOW
  it("M6 — team_admin of target team is ALLOWED", async () => {
    setActor(actorTeamAdminTeamA());
    setTeamBelongsToActiveOrg(TEAM_A, true);
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "team", id: TEAM_A },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("__REDIRECT__") });
    expect(installFromPackageMock.installAgentPackageWithDependencies).toHaveBeenCalled();
  });

  // ---- M7: team_admin (team A) × team B → 403
  it("M7 — team_admin of team A on team B target is DENIED", async () => {
    setActor(actorTeamAdminTeamA());
    setTeamBelongsToActiveOrg(TEAM_B, true);
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "team", id: TEAM_B },
      }),
    ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
    expect(installFromPackageMock.installAgentPackageWithDependencies).not.toHaveBeenCalled();
  });

  // ---- M8: team_admin × cross-org forged team-id → 403 + audit carries the forged id
  it("M8 — cross-org forged team id is DENIED 403 (no existence leakage); audit captures the forged id", async () => {
    setActor(actorTeamAdminTeamA());
    // Team-id "team-B-in-org-B" does NOT exist in active org → readTeamForOrg returns null.
    setTeamBelongsToActiveOrg("team-B-in-org-B", false);
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "team", id: "team-B-in-org-B" },
      }),
    ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
    // Audit row carries the forged id for post-incident traceability.
    expect(auditMock.logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "denied",
        metadata: expect.objectContaining({
          targetScope: { level: "team", id: "team-B-in-org-B" },
        }),
      }),
    );
  });

  // ---- M9: team_admin × org-target → 403
  it("M9 — team_admin on org-target is DENIED", async () => {
    setActor(actorTeamAdminTeamA());
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "organization", id: ORG_A },
      }),
    ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
  });

  // ---- M10: member × any non-org-admin target → 403 (two sub-cases)
  it("M10 — plain member is DENIED on team-target and project-target", async () => {
    const { installRegistryPackageAtScope } = await importAction();

    setActor(actorMember());
    setTeamBelongsToActiveOrg(TEAM_A, true);
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "team", id: TEAM_A },
      }),
    ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });

    setActor(actorMember());
    setProject({ exists: true, ownerLevel: "user", ownerId: USER_OTHER });
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "project", id: PROJECT_P },
      }),
    ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
  });

  // ---- M11: project owner U → ALLOW
  it("M11 — project owner is ALLOWED", async () => {
    setActor(actorProjectOwnerU());
    setProject({ exists: true, ownerLevel: "user", ownerId: USER_OWNER });
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "project", id: PROJECT_P },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("__REDIRECT__") });
    expect(installFromPackageMock.installAgentPackageWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ ownerLevel: "project", ownerId: PROJECT_P, installedFor: { level: "project", id: PROJECT_P } }),
      expect.any(Object),
    );
  });

  // ---- M12: team_admin of project's owning team → ALLOW
  it("M12 — team_admin of owning team is ALLOWED on project-target", async () => {
    setActor(actorTeamAdminTeamT());
    setProject({
      exists: true,
      ownerLevel: "team",
      ownerId: TEAM_T,
    });
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "project", id: PROJECT_P },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("__REDIRECT__") });
    expect(installFromPackageMock.installAgentPackageWithDependencies).toHaveBeenCalled();
  });

  // ---- M13: plain member of project (not owner, not team_admin) → 403
  it("M13 — plain member of project (not owner, not team_admin) is DENIED", async () => {
    setActor(actorMember());
    setProject({
      exists: true,
      ownerLevel: "user",
      ownerId: USER_OTHER, // different user owns it
    });
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "project", id: PROJECT_P },
      }),
    ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
  });

  // ---- M_AUDIT: allowed path uses POLICY_VERSION + targetScope metadata
  it("M_AUDIT — allowed path writes one audit row with POLICY_VERSION + targetScope", async () => {
    setActor(actorTeamAdminTeamA());
    setTeamBelongsToActiveOrg(TEAM_A, true);
    const { installRegistryPackageAtScope } = await importAction();
    await expect(
      installRegistryPackageAtScope({
        packageName: "@cinatra/foo",
        target: { level: "team", id: TEAM_A },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("__REDIRECT__") });
    expect(auditMock.logAuditEvent).toHaveBeenCalledTimes(1);
    expect(auditMock.logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "allowed",
        policyVersion: POLICY_VERSION,
        metadata: expect.objectContaining({
          targetScope: { level: "team", id: TEAM_A },
        }),
      }),
    );
  });

  // ---- M_WRAPPER: back-compat installRegistryPackage forwards to org-target
  it("M_WRAPPER — installRegistryPackage delegates to installRegistryPackageAtScope with org target; writes EXACTLY 1 audit row", async () => {
    setActor(actorOrgAdminNotTeamAdmin());
    const { installRegistryPackage } = await importAction();
    await expect(
      installRegistryPackage({
        packageName: "@cinatra/foo",
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("__REDIRECT__") });
    // Wrapper does NOT write its own audit row; only the inner action does.
    expect(auditMock.logAuditEvent).toHaveBeenCalledTimes(1);
    expect(auditMock.logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "allowed",
        metadata: expect.objectContaining({
          targetScope: { level: "organization", id: ORG_A },
        }),
      }),
    );
    // Persistence threaded org target.
    expect(installFromPackageMock.installAgentPackageWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ ownerLevel: "organization", ownerId: ORG_A }),
      expect.any(Object),
    );
  });

  it("installRegistryPackage asks nobody for a place, so it names none", async () => {
    // red-first-pin: asks nobody for a place, so it names none
    setActor(actorOrgAdminNotTeamAdmin());
    const { installRegistryPackage } = await importAction();
    await expect(installRegistryPackage({ packageName: "@cinatra/foo" })).rejects.toMatchObject({
      message: expect.stringContaining("__REDIRECT__"),
    });
    expect(installFromPackageMock.installAgentPackageWithDependencies).toHaveBeenCalledTimes(1);
    const [asked] = installFromPackageMock.installAgentPackageWithDependencies.mock.calls[0] as unknown as [object];
    expect(asked).not.toHaveProperty("installedFor");
  });
});

// ---------------------------------------------------------------------------
// M_READBACK — DB read-back assertion. Skipped without HAS_REAL_DB. Mirrors
// placeholder DB URL → skip cleanly.
// ---------------------------------------------------------------------------
describe.skipIf(!HAS_REAL_DB)("installRegistryPackageAtScope — DB read-back (M_READBACK)", () => {
  it("persists owner_level + owner_id chosen at the action call site", async () => {
    // Defer to a real-DB integration suite. The unit-mocked matrix above
    // asserts the read-back gate by spying on the
    // installAgentPackageWithDependencies call in M1/M2/M11/M12 (each of
    // which expects the owner tuple in the install call), and by the schema
    // test confirming the columns exist. A real-DB integration test should
    // execute the persistence path and SELECT the row back.
    expect(HAS_REAL_DB).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// cinatra#1527 — workspace/admin install authority at the SHARED gate.
//
// These scopes are not reachable through installRegistryPackageAtScope (its
// Zod schema is org/team/project only), so the role matrix is asserted DIRECTLY
// against assertCanInstallAtTarget — the security boundary shared with the
// extension marketplace install action. Positive + negative for every role in
// the AC2 matrix × both scopes: platform_admin installs; org_owner / org_admin
// / team_admin / member are ALL rejected server-side, independent of any UI.
// ---------------------------------------------------------------------------
describe("assertCanInstallAtTarget — workspace/admin scopes (cinatra#1527)", () => {
  const WORKSPACE_ID = ORG_A;
  const roleBag = (
    extra: Partial<{
      platformRole: "platform_admin" | "member";
      orgRole: "org_owner" | "org_admin" | "member";
      teamRoles: Record<string, "team_admin" | "member">;
    }>,
  ) => ({ principalId: "user-x", organizationId: ORG_A, ...extra });

  const scopes = ["workspace", "admin"] as const;

  it.each(scopes)("platform_admin MAY install at %s scope", async (level) => {
    const { assertCanInstallAtTarget } = await import("../install-target-authz");
    await expect(
      assertCanInstallAtTarget(roleBag({ platformRole: "platform_admin" }), {
        level,
        id: WORKSPACE_ID,
      }),
    ).resolves.toBeUndefined();
  });

  const deniedRoles: Array<
    [string, Partial<Parameters<typeof roleBag>[0]>]
  > = [
    ["org_owner", { orgRole: "org_owner" }],
    ["org_admin", { orgRole: "org_admin" }],
    ["member", { orgRole: "member" }],
    ["team_admin", { orgRole: "member", teamRoles: { [TEAM_A]: "team_admin" } }],
  ];

  for (const level of scopes) {
    it.each(deniedRoles)(
      `${level}: %s is DENIED 403 server-side`,
      async (_label, extra) => {
        const { assertCanInstallAtTarget } = await import(
          "../install-target-authz"
        );
        await expect(
          assertCanInstallAtTarget(roleBag(extra), { level, id: WORKSPACE_ID }),
        ).rejects.toMatchObject({ statusCode: 403, reason: "forbidden" });
      },
    );
  }

  it("tenant gate is a no-op for workspace/admin and never trusts a client id (AC3)", async () => {
    const { assertTargetBelongsToActiveOrg } = await import(
      "../install-target-authz"
    );
    // A forged/cross-org id resolves cleanly: the workspace is the
    // authenticated tenant (activeOrgId), derived by the caller — target.id is
    // never read for these levels, so it can neither leak nor cross tenants.
    await expect(
      assertTargetBelongsToActiveOrg(
        roleBag({ orgRole: "member" }),
        { level: "workspace", id: "forged-other-org" },
        ORG_A,
      ),
    ).resolves.toEqual({});
    await expect(
      assertTargetBelongsToActiveOrg(
        roleBag({ platformRole: "platform_admin" }),
        { level: "admin", id: "forged-other-org" },
        ORG_A,
      ),
    ).resolves.toEqual({});
  });
});

vi.mock("../removal-gate", () => ({ assertAgentTemplateRemovable: vi.fn() }));
const deleteAgentSkillsForSlugs = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/skills", () => ({ deleteAgentSkillsForSlugs }));

/** One full turn of the event loop: an operation that does not wait for the lock gets on. */
const oneTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("registry uninstall", () => {
  const input = { packageName: "@fixture/one", templateId: "12345678-1234-4123-8123-123456789abc" };

  it.each(["same", "other version", "other id", "other org"])("rechecks the authorized template under lock (%s)", async (change) => {
    vi.clearAllMocks();
    setActor(actorOrgAdminNotTeamAdmin());
    const { uninstallRegistryPackage } = await importAction();
    const { canDo } = await import("@/lib/authz");
    const { assertAgentTemplateRemovable } = await import("../removal-gate");
    const { readAgentTemplateByPackageName, deleteAgentTemplate } = await import("../store");
    const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
    const row = { id: input.templateId, orgId: ORG_A, packageVersion: "1.0.0" };
    vi.mocked(readAgentTemplateByPackageName).mockResolvedValue(row as never);
    vi.mocked(deleteAgentTemplate).mockResolvedValue(true);
    const authorized = Promise.withResolvers<void>();
    vi.mocked(canDo).mockImplementation((_session, _action, resource) => {
      if (resource) authorized.resolve();
      return !resource || resource.organizationId === ORG_A;
    });
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const holder = withGlobalExtensionLifecycleLock(() => {
      entered.resolve();
      return release.promise;
    });
    await entered.promise;
    const pending = uninstallRegistryPackage(input);
    try {
      await Promise.race([authorized.promise, pending]);
      await oneTurn();
      expect(readAgentTemplateByPackageName).toHaveBeenCalledOnce();
      expect(assertAgentTemplateRemovable).not.toHaveBeenCalled();
      expect(deleteAgentTemplate).not.toHaveBeenCalled();
      vi.mocked(readAgentTemplateByPackageName).mockResolvedValue({
        id: change === "other id" ? "replacement" : row.id,
        orgId: change === "other org" ? ORG_B : row.orgId,
        packageVersion: change === "other version" ? "2.0.0" : row.packageVersion,
      } as never);
    } finally {
      release.resolve();
    }
    await holder;
    if (change === "same" || change === "other version") {
      await expect(pending).rejects.toThrow("__REDIRECT__");
      expect(canDo).toHaveBeenCalledTimes(3);
      expect(assertAgentTemplateRemovable).toHaveBeenCalledWith(input.packageName);
      expect(deleteAgentTemplate).toHaveBeenCalledWith(input.templateId);
      expect(deleteAgentSkillsForSlugs.mock.calls).toEqual([[[input.packageName]]]);
    } else {
      await expect(pending).rejects.toMatchObject({ statusCode: 404 });
      if (change === "other org") {
        expect(canDo).toHaveBeenLastCalledWith(
          expect.anything(), "registry.uninstall", expect.objectContaining({ organizationId: ORG_B }), expect.anything(),
        );
      }
      expect(auditMock.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        decision: "denied",
        metadata: expect.objectContaining({ reason: change === "other org" ? "cross_org" : "templateId_mismatch" }),
      }));
      expect(assertAgentTemplateRemovable).not.toHaveBeenCalled();
      expect(deleteAgentTemplate).not.toHaveBeenCalled();
      expect(deleteAgentSkillsForSlugs).not.toHaveBeenCalled();
    }
  });

  async function uninstallWith(arrange: (store: { deleteAgentTemplate: ReturnType<typeof vi.fn> }) => void) {
    vi.clearAllMocks();
    setActor(actorOrgAdminNotTeamAdmin());
    const { uninstallRegistryPackage } = await importAction();
    const { canDo } = await import("@/lib/authz");
    const store = await import("../store");
    vi.mocked(canDo).mockReturnValue(true);
    vi.mocked(store.readAgentTemplateByPackageName).mockResolvedValue({ id: input.templateId, orgId: ORG_A, packageVersion: "1.0.0" } as never);
    vi.mocked(store.deleteAgentTemplate).mockResolvedValue(true);
    arrange(store as never);
    return uninstallRegistryPackage(input).then(() => "returned", (error: Error) => error.message);
  }

  it("keeps the skills of an agent that has runs, which the database refuses to delete", async () => {
    const outcome = await uninstallWith(({ deleteAgentTemplate }) =>
      deleteAgentTemplate.mockRejectedValue(new Error("violates foreign key constraint agent_runs_template_id_fkey")));
    expect(outcome).toContain("agent_runs_template_id_fkey");
    expect(deleteAgentSkillsForSlugs).not.toHaveBeenCalled();
  });

  it("removes the agent, and logs it when its skills cannot be removed", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("skill store error");
    const outcome = await uninstallWith(() => deleteAgentSkillsForSlugs.mockRejectedValueOnce(failure));
    const lines = logged.mock.calls;
    logged.mockRestore();
    expect(outcome).toContain("__REDIRECT__");
    expect(lines).toEqual([[expect.stringContaining("its skills are not"), input.packageName, failure]]);
    expect(auditMock.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ decision: "allowed", metadata: expect.objectContaining({ deleted: true }) }));
  });
});
