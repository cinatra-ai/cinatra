/**
 * Regression coverage for agent-level skill listing.
 *
 * The `libraryListSchema.level` enum includes `"agent"` so the
 * `skills_library_list` MCP primitive can return only level:"agent" rows.
 * Without this test, a future refactor that drops the value would silently
 * break declarative agent-skill resolution. The full primitive handler is
 * exercised by integration tests; this suite asserts only the Zod schema
 * shape, which is the minimum surface needed to prevent the regression.
 *
 * Visibility filter integration tests cover skills_installed_list and
 * skills_installed_get. They assert that the handlers enforce
 * requireResourceAccess guards for installed skill rows.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const selectEntry = vi.hoisted(() => vi.fn(async (skill: { id: string }, orgId?: string) =>
  skill.id === "p:s" ? { ...skill, content: orgId, sourcePath: "/test/SKILL.md" } : null,
));
const readInstallationToEdit = vi.hoisted(() => vi.fn());
vi.mock("../run-skill", async importOriginal => ({
  ...await importOriginal<typeof import("../run-skill")>(), runSkillEntry: selectEntry,
}));
const editInstalledSkill = vi.hoisted(() => vi.fn());
vi.mock("../skill-packages", async importOriginal => ({
  ...await importOriginal<typeof import("../skill-packages")>(), readSkillCatalogUnmovedGuard: async () => [],
}));
vi.mock("../installed-skill-edit", () => ({ editInstalledSkill, installationToEdit: readInstallationToEdit }));
vi.mock("server-only", () => ({}));

// Mock the skills-store, personal-skills, skills-registry, github, and
// the @/lib/* modules so handlers.ts can be imported without pulling in
// any DB/network/server-only modules. Only `libraryListSchema` is exercised.
vi.mock("../skills-store", () => ({
  readSkillContent: async (skill: { content: string }) => skill.content,
  // Default-resolve to a shape with skillPackages so the W4 (#1073) effective-
  // policy resolution (`(await readSkillsCatalog()).skillPackages`) added to the
  // installed_list / installed_get / resolve_for_agent / upsert handlers doesn't
  // throw. The access DECISION is unaffected — requireResourceAccess is mocked.
  readSkillsCatalog: vi.fn(async () => ({ skills: [], skillPackages: [] })),
  // Effective-policy resolver: fall back to the (level, scope) branch (null)
  // so the mocked requireResourceAccess keeps inspecting resource.level/scope.
  resolveEffectiveSkillAccessPolicy: vi.fn(() => null),
  uninstallSkillPackage: vi.fn(),
  listCustomSkills: vi.fn(),
  getCustomSkillById: vi.fn(),
  upsertCustomSkill: vi.fn(),
  upsertSkill: vi.fn(),
  deleteCustomSkill: vi.fn(),
  listCustomSkillsForAgent: vi.fn(),
}));
vi.mock("../personal-skills", () => ({
  createOrUpdateCustomSkillForAgent: vi.fn(),
  resolveCustomSkillContent: vi.fn(),
}));
vi.mock("../skills-registry", () => ({
  getInstalledSkillById: vi.fn(),
  listInstalledSkills: vi.fn(),
  listInstalledSkillPackages: vi.fn(),
  parseFrontmatter: vi.fn(),
}));
vi.mock("../github", () => ({
  installSkillPackageFromRepository: vi.fn(),
}));
vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: vi.fn(),
}));
vi.mock("@/lib/mcp-pagination", () => ({
  decodeCursor: vi.fn(() => 0),
  buildListPage: vi.fn((items: unknown[]) => ({ items, total: items.length })),
}));

// A catalog read reaches Postgres. `readSkillsCatalogSnapshot()` (skill-packages)
// calls `readSkillCatalogFromDatabase` from `@/lib/database`, a SYNCHRONOUS
// Postgres read that ensures the schema first. A failed query is now a failure
// rather than an empty result set (cinatra#3254), so unmocked it raises the
// refused connection and the authorization behaviour under test never runs.
// Stub only that seam — every other export of the module stays real — and hand
// back the empty catalog these assertions have always been written against.
vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/database")>()),
  readSkillLifecycleStates: () => ({ ok: true, states: new Map() }),
  readSkillCatalogFromDatabase: vi.fn(() => ({ skillPackages: [], skills: [] })),
}));

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(),
  isPlatformAdmin: vi.fn(),
}));

vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn().mockResolvedValue([]),
  readProjectsForUser: vi.fn().mockResolvedValue([]),
}));

// Match the import path actually used by handlers.ts
// (`@cinatra-ai/agents/auth-policy`). The
// `@cinatra/agent-builder/auth-policy` mock path is stale and does not
// intercept the real module, leaving `actorContextFromMcpRequest` as the
// real implementation (which makes `vi.mocked(...).mockResolvedValue` throw
// "is not a function" and breaks visibility tests).
vi.mock("@cinatra-ai/agents/auth-policy", () => ({
  requireResourceAccess: vi.fn(),
  actorContextFromMcpRequest: vi.fn(),
  // handlers.ts now routes every per-row/skill authz check through the
  // auth-policy resource-ref builder. Mirror the real buildSkillResourceRef
  // shape (agents/src/auth-policy.ts) so the requireResourceAccess mocks below,
  // which branch on `resource.level` / `resource.ownerId`, receive the fields
  // they expect. Without it every row throws and the list collapses to [].
  buildSkillResourceRef: (skill: {
    id: string;
    level?: string;
    scope?: string | null;
    isWidgetChatSkill?: boolean;
  }) => ({
    resourceType: "skill",
    resourceId: skill.id,
    level: skill.level,
    ownerId: skill.scope ?? undefined,
    organizationId: skill.level === "organization" ? (skill.scope ?? undefined) : undefined,
    isWidgetChatSkill: skill.isWidgetChatSkill ?? false,
  }),
}));

import { libraryListSchema, createSkillsPrimitiveHandlers, recommendForTaskSchema } from "./handlers";

describe("libraryListSchema — agent-level regression", () => {
  it("accepts level: 'agent'", () => {
    expect(() => libraryListSchema.parse({ level: "agent" })).not.toThrow();
  });

  it("accepts level: 'personal'", () => {
    expect(() => libraryListSchema.parse({ level: "personal" })).not.toThrow();
  });

  it("accepts level: 'team'", () => {
    expect(() => libraryListSchema.parse({ level: "team" })).not.toThrow();
  });

  it("accepts level: 'organization'", () => {
    expect(() => libraryListSchema.parse({ level: "organization" })).not.toThrow();
  });

  // "third-party" is intentionally absent from the enum; assert rejection
  // so the regression is locked in.
  it("rejects level: 'third-party'", () => {
    expect(() => libraryListSchema.parse({ level: "third-party" })).toThrow();
  });

  it("rejects level: 'bogus'", () => {
    expect(() => libraryListSchema.parse({ level: "bogus" })).toThrow();
  });

  it("accepts an empty input (level is optional)", () => {
    expect(() => libraryListSchema.parse({})).not.toThrow();
  });

  it("includes 'agent' in its enum members", () => {
    // Defensive check that the enum literally contains the agent-level entry. If
    // someone removes "agent" from the enum, both the parse-success test
    // above and this assertion will fail in tandem, making the regression
    // unmissable.
    const parsed = libraryListSchema.safeParse({ level: "agent" });
    expect(parsed.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Visibility filter integration tests
// ---------------------------------------------------------------------------
// Strategy: mock requireResourceAccess to simulate the kernel throwing AuthzError
// for system/out-of-team rows, then assert the handler filters them out.
// ---------------------------------------------------------------------------

describe("skills_installed_list — visibility filter", () => {
  // Canned skills rows used across tests
  const systemSkill = { id: "sys-1", name: "System Skill", level: "system", scope: null };
  const orgSkill = { id: "org-1", name: "Org Skill", level: "organization", scope: "org-1" };
  const orgOtherSkill = { id: "org-2", name: "Other Org Skill", level: "organization", scope: "org-2" };
  const teamT1Skill = { id: "team-t1", name: "Team T1 Skill", level: "team", scope: "t1" };
  const teamT2Skill = { id: "team-t2", name: "Team T2 Skill", level: "team", scope: "t2" };
  const personalSkill = { id: "personal-1", name: "Personal Skill", level: "personal", scope: "u1" };

  const allSkillRows = [systemSkill, orgSkill, orgOtherSkill, teamT1Skill, teamT2Skill, personalSkill];

  beforeEach(async () => {
    const { listInstalledSkills } = await import("../skills-registry");
    vi.mocked(listInstalledSkills).mockResolvedValue(allSkillRows as never);
  });

  it("non-admin actor: excludes system-level and out-of-org/out-of-team rows, includes personal + own-org + own-team", async () => {
    // Set up: requireResourceAccess throws for system/other-org/other-team rows
    const { requireResourceAccess, actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
    const fakeActorCtx = { platformRole: "user", principalId: "u1", organizationId: "org-1", teamIds: ["t1"] };
    vi.mocked(actorContextFromMcpRequest).mockResolvedValue(fakeActorCtx as never);

    const { getAuthSession, isPlatformAdmin } = await import("@/lib/auth-session");
    vi.mocked(getAuthSession).mockResolvedValue({ session: { activeOrganizationId: "org-1" } } as never);
    vi.mocked(isPlatformAdmin).mockReturnValue(false);

    vi.mocked(requireResourceAccess).mockImplementation((_actor, resource) => {
      if (resource.level === "system") throw new Error("hidden");
      // org-level: ownerId is the skill's scope (organization id that owns the skill)
      if (resource.level === "organization" && resource.ownerId !== "org-1") throw new Error("forbidden");
      if (resource.level === "team" && resource.ownerId !== "t1") throw new Error("forbidden");
      // otherwise allow
    });

    const handlers = createSkillsPrimitiveHandlers();
    const result = await handlers["skills_installed_list"]({ primitiveName: "skills_installed_list", input: {}, actor: { userId: "u1", source: "ui" } } as never) as { items: Array<{ id: string }> };

    const ids = result.items.map((s) => s.id);
    expect(ids).not.toContain("sys-1");        // system — excluded
    expect(ids).not.toContain("org-2");        // other org — excluded
    expect(ids).not.toContain("team-t2");      // other team — excluded
    expect(ids).toContain("org-1");            // own org — included
    expect(ids).toContain("team-t1");          // own team — included
    expect(ids).toContain("personal-1");       // personal — included
  });

  it("platform admin: sees all rows including system-level", async () => {
    const { requireResourceAccess, actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
    const fakeAdminCtx = { platformRole: "platform_admin", principalId: "admin-1", organizationId: "org-1" };
    vi.mocked(actorContextFromMcpRequest).mockResolvedValue(fakeAdminCtx as never);

    const { getAuthSession, isPlatformAdmin } = await import("@/lib/auth-session");
    vi.mocked(getAuthSession).mockResolvedValue({ session: { activeOrganizationId: "org-1" } } as never);
    vi.mocked(isPlatformAdmin).mockReturnValue(true);

    // Admin: requireResourceAccess never throws
    vi.mocked(requireResourceAccess).mockImplementation(() => undefined);

    const handlers = createSkillsPrimitiveHandlers();
    const result = await handlers["skills_installed_list"]({ primitiveName: "skills_installed_list", input: {}, actor: { userId: "admin-1", source: "ui" } } as never) as { items: Array<{ id: string }> };

    const ids = result.items.map((s) => s.id);
    expect(ids).toContain("sys-1");    // admin sees system rows
    expect(ids).toContain("org-1");
    expect(ids).toContain("org-2");
    expect(ids).toContain("team-t1");
    expect(ids).toContain("team-t2");
    expect(ids).toContain("personal-1");
  });

  it("non-admin in team t1: sees t1 team skill but not t2 team skill", async () => {
    const { requireResourceAccess, actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
    const fakeCtx = { platformRole: "user", principalId: "u1", organizationId: "org-1", teamIds: ["t1"] };
    vi.mocked(actorContextFromMcpRequest).mockResolvedValue(fakeCtx as never);

    const { getAuthSession, isPlatformAdmin } = await import("@/lib/auth-session");
    vi.mocked(getAuthSession).mockResolvedValue({ session: { activeOrganizationId: "org-1" } } as never);
    vi.mocked(isPlatformAdmin).mockReturnValue(false);

    vi.mocked(requireResourceAccess).mockImplementation((_actor, resource) => {
      if (resource.level === "system") throw new Error("hidden");
      if (resource.level === "team" && resource.ownerId === "t2") throw new Error("forbidden");
    });

    const handlers = createSkillsPrimitiveHandlers();
    const result = await handlers["skills_installed_list"]({ primitiveName: "skills_installed_list", input: {}, actor: { userId: "u1", source: "ui" } } as never) as { items: Array<{ id: string }> };

    const ids = result.items.map((s) => s.id);
    expect(ids).toContain("team-t1");
    expect(ids).not.toContain("team-t2");
  });
});

it("skills_installed_resolve_for_agent passes the run organization only inside a run", async () => {
  const { withRunSkillOrganization } = await import("../run-skill");
  const { getAssignedSkillIdsForAgent } = await import("@/lib/agents-store");
  const { actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
  const { listInstalledSkills } = await import("../skills-registry");
  const actor = { principalId: "person", organizationId: "actor-org" };
  vi.mocked(actorContextFromMcpRequest).mockResolvedValue(actor as never);
  vi.mocked(listInstalledSkills).mockResolvedValue([]);
  const assigned = vi.mocked(getAssignedSkillIdsForAgent).mockClear().mockResolvedValue([]);
  const handlers = createSkillsPrimitiveHandlers();
  const resolve = () => handlers.skills_installed_resolve_for_agent({
    input: { agentId: "agent-x" }, actor: { userId: "person", source: "ui", orgId: "actor-org" },
  } as never);

  await withRunSkillOrganization("run-org", resolve);
  await withRunSkillOrganization(null, resolve);
  await resolve();

  expect(assigned.mock.calls).toStrictEqual([
    ["agent-x", actor, undefined, { snapshot: true, runOrgId: "run-org" }],
    ["agent-x", actor, undefined, { snapshot: true, runOrgId: null }],
    ["agent-x", actor, undefined, { snapshot: true }],
  ]);
});

describe("skills_installed_get — visibility filter", () => {
  it("answers an installation without a skill file like a missing installation", async () => {
    const { requireResourceAccess, actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
    const { getInstalledSkillById } = await import("../skills-registry");
    vi.mocked(getInstalledSkillById).mockResolvedValue({ id: "p:s", level: "workspace", content: "shared" } as never);
    vi.mocked(actorContextFromMcpRequest).mockResolvedValue({ principalId: "person" } as never);
    vi.mocked(requireResourceAccess).mockImplementation(() => undefined);
    selectEntry.mockResolvedValueOnce({ name: "Guide", content: "" } as never);
    await expect(createSkillsPrimitiveHandlers().skills_installed_get({
      input: { skillId: "p:s" }, actor: { userId: "person", source: "ui", orgId: "actor-org" },
    } as never)).rejects.toMatchObject({ code: "SKILL_NOT_INSTALLED" });
  });

  it.each([undefined, "actor-org"])("reads text for the actor or session (actor %s)", async orgId => {
    const { requireResourceAccess, actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
    const { getInstalledSkillById, parseFrontmatter } = await import("../skills-registry");
    const { getAuthSession } = await import("@/lib/auth-session");
    vi.mocked(getInstalledSkillById).mockResolvedValue({ id: "p:s", level: "workspace", content: "shared" } as never);
    vi.mocked(getAuthSession).mockResolvedValue({ session: { activeOrganizationId: "session-org" } } as never);
    vi.mocked(actorContextFromMcpRequest).mockResolvedValue({ principalId: "person" } as never);
    vi.mocked(requireResourceAccess).mockImplementation(() => undefined);
    vi.mocked(parseFrontmatter).mockImplementation(body => ({ attributes: {}, body }));
    const result = await createSkillsPrimitiveHandlers().skills_installed_get({
      input: { skillId: "p:s", orgId: "input" }, actor: { userId: "person", source: "ui", orgId },
    } as never);
    expect(result).toMatchObject({ body: orgId ?? "session-org" });
  });

  it("non-admin: system-level skill returns null (404 semantics)", async () => {
    const { requireResourceAccess, actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
    const systemSkillRow = { id: "sys-1", name: "Sys", level: "system", scope: null, content: "# Sys", sourcePath: null, packageName: null, basedOnSkillId: null };
    const { getInstalledSkillById } = await import("../skills-registry");
    vi.mocked(getInstalledSkillById).mockResolvedValue(systemSkillRow as never);

    const fakeCtx = { platformRole: "user", principalId: "u1", organizationId: "org-1" };
    vi.mocked(actorContextFromMcpRequest).mockResolvedValue(fakeCtx as never);

    const { getAuthSession, isPlatformAdmin } = await import("@/lib/auth-session");
    vi.mocked(getAuthSession).mockResolvedValue({ session: { activeOrganizationId: "org-1" } } as never);
    vi.mocked(isPlatformAdmin).mockReturnValue(false);

    // Simulate AuthzError from requireResourceAccess for system skill.
    // Import real AuthzError (not mocked) so instanceof check in handler works.
    const { AuthzError: RealAuthzError } = await import("@/lib/authz");
    vi.mocked(requireResourceAccess).mockImplementation((_actor, resource) => {
      if (resource.level === "system") {
        throw new RealAuthzError({ statusCode: 404, reason: "hidden", message: "Not found." });
      }
    });

    // Also mock parseFrontmatter since it may be called after auth check in production
    const { parseFrontmatter } = await import("../skills-registry");
    vi.mocked(parseFrontmatter).mockReturnValue({ frontmatter: {}, body: "" } as never);

    const handlers = createSkillsPrimitiveHandlers();
    const result = await handlers["skills_installed_get"]({ primitiveName: "skills_installed_get", input: { skillId: "sys-1" }, actor: { userId: "u1", source: "ui" } } as never);

    expect(result).toBeNull();
  });

  it("platform admin: system-level skill returns the skill object", async () => {
    const { requireResourceAccess, actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
    const systemSkillRow = { id: "sys-1", name: "Sys", level: "system", scope: null, content: "# Sys", sourcePath: null, packageName: null, basedOnSkillId: null };
    const { getInstalledSkillById } = await import("../skills-registry");
    vi.mocked(getInstalledSkillById).mockResolvedValue(systemSkillRow as never);

    const fakeAdminCtx = { platformRole: "platform_admin", principalId: "admin-1" };
    vi.mocked(actorContextFromMcpRequest).mockResolvedValue(fakeAdminCtx as never);

    const { getAuthSession, isPlatformAdmin } = await import("@/lib/auth-session");
    vi.mocked(getAuthSession).mockResolvedValue({ session: { activeOrganizationId: "org-1" } } as never);
    vi.mocked(isPlatformAdmin).mockReturnValue(true);

    // Admin: requireResourceAccess never throws
    vi.mocked(requireResourceAccess).mockImplementation(() => undefined);

    const { parseFrontmatter } = await import("../skills-registry");
    vi.mocked(parseFrontmatter).mockReturnValue({ frontmatter: {}, body: "content" } as never);

    const handlers = createSkillsPrimitiveHandlers();
    const result = await handlers["skills_installed_get"]({ primitiveName: "skills_installed_get", input: { skillId: "sys-1" }, actor: { userId: "admin-1", source: "ui" } } as never);

    expect(result).not.toBeNull();
    expect((result as { id: string }).id).toBe("sys-1");
  });
});

describe("skills_installed_upsert — an edit changes one installation", () => {
  async function edit(found: object) {
    const { requireResourceAccess, actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
    const { getInstalledSkillById, parseFrontmatter } = await import("../skills-registry");
    const { upsertSkill } = await import("../skills-store");
    vi.mocked(upsertSkill).mockClear();
    editInstalledSkill.mockReset();
    vi.mocked(getInstalledSkillById).mockResolvedValue({ id: "@x/guide:main", name: "Guide", level: "workspace", content: "shared" } as never);
    vi.mocked(actorContextFromMcpRequest).mockResolvedValue({ principalId: "person", organizationId: "A", orgRole: "org_admin" } as never);
    vi.mocked(requireResourceAccess).mockImplementation(() => undefined);
    vi.mocked(parseFrontmatter).mockImplementation(body => ({ attributes: {}, body }));
    readInstallationToEdit.mockResolvedValue(found);
    editInstalledSkill.mockImplementation(async ({ content }) => ({ name: "Guide", content }));
    const answer = await createSkillsPrimitiveHandlers().skills_installed_upsert({
      input: { skillId: "@x/guide:main", content: "new" }, actor: { userId: "person", source: "ui", orgId: "A" },
    } as never);
    expect(readInstallationToEdit).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "@x/guide:main" }), { orgId: "A", orgRole: "org_admin", platformRole: undefined },
    );
    expect(upsertSkill).not.toHaveBeenCalled();
    return answer;
  }

  it("refuses a person who does not administer the installation that applies", async () => {
    expect(await edit({ installation: { id: "workspace" }, entry: { name: "Guide" }, administers: false }))
      .toEqual({ error: "Access denied. You do not have permission to update this skill." });
    expect(editInstalledSkill).not.toHaveBeenCalled();
  });

  it("writes the installation that applies, not the shared skill", async () => {
    const entry = { id: "@x/guide:main", name: "Guide", content: "old" };
    expect(await edit({ installation: { id: "own", organizationId: "A" }, entry, administers: true })).toMatchObject({ body: "new" });
    expect(editInstalledSkill).toHaveBeenCalledWith({
      installation: { id: "own", organizationId: "A", payload: entry }, content: "new", description: undefined,
    });
  });

  it("keeps an installation as it is when a run saves the skill", async () => {
    await edit({ installation: { id: "own", organizationId: "A" }, entry: { name: "Guide" }, administers: true });
    editInstalledSkill.mockClear();
    const answer = await createSkillsPrimitiveHandlers().skills_installed_upsert({
      input: { skillId: "@x/guide:main", content: "new" }, actor: { userId: "person", source: "ui", orgId: "A", oboCeiling: {} },
    } as never);
    expect(answer).toEqual({ error: expect.stringContaining("a run can change only a personal skill") });
    expect(editInstalledSkill).not.toHaveBeenCalled();
  });

  it("says that the skill is not installed when only another organization has it", async () => {
    expect(await edit({ installation: null, entry: undefined, administers: true }))
      .toEqual({ error: expect.stringContaining("The skill Guide is not installed for this organization.") });
  });
});

// ---------------------------------------------------------------------------
// #1360 — the create/update handler must forward the caller's userId as the
// personal-skill OWNER. createOrUpdateCustomSkillForAgent REQUIRES input.userId
// (personal-skills.ts throws without it outside dev-bypass), so the missing
// forwarding silently broke every MCP personal-skill create/update in
// production. The owner is derived from the authenticated actor, never a
// caller-supplied input field; an unattributable caller fails closed.
// ---------------------------------------------------------------------------
describe("skills_personal_skill_create_or_update — owner userId forwarding (#1360)", () => {
  const baseInput = {
    agentId: "@cinatra-ai/asset-blog",
    promptEntries: [{ kind: "draft", prompt: "make it punchy" }],
    skillName: "My Custom Skill",
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards the authenticated caller's userId as the skill owner (alongside the resource-gate actor)", async () => {
    const { actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
    const actorCtx = { platformRole: "member", principalId: "user-9", organizationId: "org-1" };
    vi.mocked(actorContextFromMcpRequest).mockResolvedValue(actorCtx as never);
    const { createOrUpdateCustomSkillForAgent } = await import("../personal-skills");
    // Return a result WITHOUT an id so the post-upsert enqueueInlineForSkill is skipped.
    vi.mocked(createOrUpdateCustomSkillForAgent).mockResolvedValue({ ok: true } as never);

    const handlers = createSkillsPrimitiveHandlers();
    await handlers["skills_personal_skill_create_or_update"]({
      primitiveName: "skills_personal_skill_create_or_update",
      input: baseInput,
      actor: { userId: "user-9", source: "ui" },
    } as never);

    expect(createOrUpdateCustomSkillForAgent).toHaveBeenCalledOnce();
    const arg = vi.mocked(createOrUpdateCustomSkillForAgent).mock.calls[0]?.[0] as {
      userId?: string;
      actor?: unknown;
      agentId?: string;
    };
    // Owner is the caller's userId, never a caller-supplied field.
    expect(arg.userId).toBe("user-9");
    // The resource-access gate still receives the resolved actor context.
    expect(arg.actor).toBe(actorCtx);
    expect(arg.agentId).toBe("@cinatra-ai/asset-blog");
  });

  it("fail-closed: an actor with NO userId ⇒ forwards userId=undefined and the resolver rejects an anonymous owner", async () => {
    const { actorContextFromMcpRequest } = await import("@cinatra-ai/agents/auth-policy");
    vi.mocked(actorContextFromMcpRequest).mockResolvedValue(
      { platformRole: "member", principalId: "anonymous" } as never,
    );
    const { createOrUpdateCustomSkillForAgent } = await import("../personal-skills");
    // Faithful to the real resolver: throw when the owner userId is absent.
    vi.mocked(createOrUpdateCustomSkillForAgent).mockImplementation(
      (async (arg: { userId?: string }) => {
        if (!arg.userId) {
          throw new Error(
            "createOrUpdateCustomSkillForAgent: input.userId is required.",
          );
        }
        return { ok: true };
      }) as never,
    );

    const handlers = createSkillsPrimitiveHandlers();
    await expect(
      handlers["skills_personal_skill_create_or_update"]({
        primitiveName: "skills_personal_skill_create_or_update",
        input: baseInput,
        actor: { source: "ui" }, // no userId
      } as never),
    ).rejects.toThrow(/input\.userId is required/);

    const arg = vi.mocked(createOrUpdateCustomSkillForAgent).mock.calls[0]?.[0] as {
      userId?: string;
    };
    expect(arg.userId).toBeUndefined();
  });
});

// cinatra#5375: the recommendation tool's description of the target artifact
// kind gives no example kind of an extension; the scorer reads the field as
// free text, and the description says so.
describe("skills_recommend_for_task targetArtifactKind description", () => {
  it("names no example artifact kind", () => {
    const description = recommendForTaskSchema.shape.targetArtifactKind.description ?? "";
    expect(description).not.toMatch(/\b[a-z][\w-]*:[a-z][\w-]*\b/i);
    expect(description).toContain("free text");
  });
});

vi.mock("./auth", () => ({ requireAdminActor: vi.fn() }));
vi.mock("@/lib/anthropic-skill-config-service", () => ({
  snapshotSkillPackageIds: vi.fn(() => new Set()),
  resolveInstalledClosure: vi.fn(() => []),
  recordSkillInstallConsent: vi.fn(() => ({ grant: false, granted: [] })),
  revokeSkillPackageUploadConsent: vi.fn(),
}));

/** One full turn of the event loop: an operation that does not wait for the lock gets on. */
const oneTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("skill package lifecycle", () => {
  it.each(["skills_packages_install_from_github", "skills_packages_uninstall"] as const)(
    "%s waits before reading the catalog",
    async (name) => {
      const locks = await import("@cinatra-ai/agents/materialize-agent-package");
      const catalog = await import("../skill-packages");
      const consent = await import("@/lib/anthropic-skill-config-service");
      const { installSkillPackageFromRepository } = await import("../github");
      const { uninstallSkillPackage } = await import("../skills-store");
      const { requireAdminActor } = await import("./auth");
      const install = name === "skills_packages_install_from_github";
      const packageId = "github:fixture/one";
      vi.mocked(installSkillPackageFromRepository).mockResolvedValue({ packageId, skills: [] } as never);
      vi.mocked(uninstallSkillPackage).mockResolvedValue(true);
      const read = vi.spyOn(catalog, "readSkillsCatalogSnapshot").mockResolvedValue({ skills: [], skillPackages: [] });
      const rebuild = vi.spyOn(catalog, "rebuildSkillsCatalog").mockResolvedValue({} as never);
      const attempted = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const acquire = locks.withGlobalExtensionLifecycleLock;
      const entered = Promise.withResolvers<void>();
      const holder = acquire(() => {
        entered.resolve();
        return release.promise;
      });
      await entered.promise;
      const lock = vi.spyOn(locks, "withGlobalExtensionLifecycleLock").mockImplementation((fn) => {
        attempted.resolve();
        return acquire(fn);
      });
      vi.clearAllMocks();
      try {
        const input = install ? { repoRef: "fixture/one" } : { packageId };
        const pending = createSkillsPrimitiveHandlers()[name]({ input, actor: {} } as never);
        await Promise.race([attempted.promise, pending]);
        await oneTurn();
        expect(requireAdminActor).toHaveBeenCalledOnce();
        expect(lock).toHaveBeenCalledOnce();
        expect(consent.snapshotSkillPackageIds).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(installSkillPackageFromRepository).not.toHaveBeenCalled();
        expect(uninstallSkillPackage).not.toHaveBeenCalled();
        release.resolve();
        await expect(pending).resolves.toMatchObject(install ? { packageId } : { ok: true });
        expect(install ? consent.snapshotSkillPackageIds : read).toHaveBeenCalledOnce();
        expect(install ? consent.recordSkillInstallConsent : consent.revokeSkillPackageUploadConsent).toHaveBeenCalledOnce();
        expect(rebuild).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await holder;
        lock.mockRestore();
        read.mockRestore();
        rebuild.mockRestore();
      }
    },
  );
});
