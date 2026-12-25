/**
 * Every administrator-only skills tool asks for the caller's own platform role,
 * and the skills reads use the caller's own organization.
 *
 * Real here: the tools, `requireAdminActor`, the actor adapter and the role
 * function behind it. Stand-ins: the session, the stored role, the stores.
 *
 * red-first-pin: a stated administrator passes every administrator-only tool
 * red-first-pin: a person beside their own session reads in its organization
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  session: null as unknown,
  actorContexts: [] as Array<{ organizationId?: string; platformRole?: string }>,
}));

vi.mock("server-only", () => ({}));
vi.mock("../../skills-store", () => ({
  readSkillsCatalog: vi.fn(async () => ({ skills: [], skillPackages: [] })),
  resolveEffectiveSkillAccessPolicy: () => null,
  uninstallSkillPackage: vi.fn(),
  listCustomSkills: vi.fn(async () => []),
  getCustomSkillById: vi.fn(async () => null),
  upsertCustomSkill: vi.fn(),
  upsertSkill: vi.fn(),
  deleteCustomSkill: vi.fn(),
  listCustomSkillsForAgent: vi.fn(async () => []),
}));
vi.mock("../../personal-skills", () => ({
  createOrUpdateCustomSkillForAgent: vi.fn(),
  resolveCustomSkillContent: vi.fn(),
}));
vi.mock("../../skills-registry", () => ({
  getInstalledSkillById: vi.fn(async () => null),
  listInstalledSkills: vi.fn(async () => []),
  listInstalledSkillPackages: vi.fn(async () => []),
  parseFrontmatter: vi.fn(),
}));
vi.mock("../../skill-packages", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSkillsCatalogSnapshot: async () => ({ skills: [], skillPackages: [] }),
}));
vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: vi.fn(async (_agentId: string, ctx: { organizationId?: string }) => {
    state.actorContexts.push(ctx);
    return [];
  }),
  matchAgentsToSkills: vi.fn(async () => []),
  readAgentsCatalog: vi.fn(async () => []),
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => state.session),
  isPlatformAdmin: (session: { user?: { role?: string } } | null) => session?.user?.role === "admin",
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectGrantsForUser: vi.fn(async () => []),
  readUserIsPlatformAdmin: vi.fn(async (userId: string) => userId === "user-admin"),
}));
vi.mock("../../llm-matching/event-hooks", () => ({ enqueueInlineForSkill: vi.fn(), cleanupForSkill: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("../../llm-matching", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  evaluatePair: vi.fn(),
  estimateBatchCost: vi.fn(() => ({ pairCount: 0, estimatedUsd: 0 })),
  readSchedule: vi.fn(async () => ({ enabled: false, cronExpression: null, timezone: "UTC" })),
  writeSchedule: vi.fn(),
  registerSkillMatchScheduleAtBoot: vi.fn(),
}));

import { createSkillsPrimitiveHandlers } from "../handlers";

const signIn = (id: string, role: string) => {
  state.session = { user: { id, role }, session: { activeOrganizationId: `org-of-${id}` } };
};
const actor = (over: Record<string, unknown> = {}) => ({ actorType: "model", source: "agent", ...over });

/** "refused" for the administrator refusal; anything else means the check let the caller through. */
async function call(name: string, who: Record<string, unknown>, input: unknown = {}): Promise<string> {
  const handlers = createSkillsPrimitiveHandlers() as unknown as Record<string, (req: unknown) => Promise<unknown>>;
  try {
    await handlers[name]!({ primitiveName: name, input, actor: who, mode: "deterministic" });
    return "passed";
  } catch (error) {
    return (error as { code?: string }).code === "not_admin" ? "refused" : "passed";
  }
}

beforeEach(() => {
  state.session = null;
  state.actorContexts = [];
});

const ADMIN_ONLY = [
  "skills_packages_install_from_github",
  "skills_packages_uninstall",
  "skills_matches_refresh",
  "skills_match_schedule_get",
  "skills_match_schedule_set",
  "skills_match_batch_run_now",
  "skills_match_evaluate_pair",
  "skills_match_batch_cancel",
] as const;

describe.each(ADMIN_ONLY)("%s asks for the caller's own role", (name) => {
  // Catches: a session read beside the caller coming back into the check.
  it("a caller that states no role and names no user is refused beside an administrator's session", async () => {
    signIn("user-admin", "admin");
    expect(await call(name, actor())).toBe("refused");
  });

  it("a member that states no role is refused beside an administrator's session", async () => {
    signIn("user-admin", "admin");
    expect(await call(name, actor({ userId: "user-member" }))).toBe("refused");
  });

  it("an administrator with a member credential is refused beside their own session", async () => {
    signIn("user-admin", "admin");
    expect(await call(name, actor({ userId: "user-admin", platformRole: "member" }))).toBe("refused");
  });

  // Catches: refusing an administrator whose role is only in the store.
  it("an administrator that states no role passes beside a member's session", async () => {
    signIn("user-member", "user");
    expect(await call(name, actor({ userId: "user-admin" }))).toBe("passed");
  });
});

// Catches: a tool that no longer lets a stated administrator through.
it("a stated administrator passes every administrator-only tool", async () => {
  for (const name of ADMIN_ONLY) {
    expect(await call(name, actor({ userId: "user-admin", platformRole: "platform_admin" })), name).toBe("passed");
  }
});

describe("the organization of a skills read", () => {
  const readAs = async (who: Record<string, unknown>) => {
    await call("skills_installed_resolve_for_agent", who, { agentId: "agent-1" });
    return state.actorContexts.at(-1);
  };

  it("a person beside their own session reads in its organization", async () => {
    signIn("user-member", "user");
    expect((await readAs(actor({ userId: "user-member" })))?.organizationId).toBe("org-of-user-member");
  });

  // Catches: lending the organization and the role of the session to somebody else.
  it("another caller takes neither role nor organization of the session", async () => {
    signIn("user-admin", "admin");
    for (const who of [actor(), actor({ userId: "user-member" })]) {
      const ctx = await readAs(who);
      expect(ctx).toBeDefined();
      expect([ctx?.organizationId ?? null, ctx?.platformRole === "platform_admin"]).toEqual([null, false]);
    }
  });
});
