/**
 * cinatra#5313 — the step skill lookup (`fetchSkillsBySlug`) reads a skill as
 * the signed-in caller, so the access check of the skills read decides per user.
 *
 * Real here: the lookup, the in-process primitive transport, the
 * `skills_installed_get` handler, the actor adapter and the access check
 * (`actorContextFromMcpRequest`, `requireResourceAccess`). Stand-ins: the
 * session, the catalog row by id, the catalog snapshot, the lifecycle column,
 * the organization, team and project membership rows and the widget-chat scan.
 *
 * The scope, organisations and users below are made up.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/skill-actions-member-actor.test.ts
 *
 * The cases below pass before the change and with it; they are declared for
 * the red-first check. The two member cases that read a skill fail before it.
 * red-first-pin: a signed-in platform admin gets the extension skill
 * red-first-pin: a signed-out caller gets nothing
 * red-first-pin: a member does not get another member's personal skill
 * red-first-pin: a member of another organisation does not get an organisation skill
 * red-first-pin: a member gets a skill of their own organisation
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state } = vi.hoisted(() => ({
  state: {
    session: null as unknown,
    catalog: new Map<string, Record<string, unknown>>(),
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAuthSession: async () => state.session,
  // The person of these cases is in no team and no project.
  resolveActorGrantsForUserInOrg: async () => ({ teamIds: [], projectGrants: [] }),
}));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // The person of these cases is a member of the organization of the session.
  betterAuthPool: { query: async () => ({ rows: [{ one: 1 }] }) },
  readTeamsForUser: async () => [],
  readProjectGrantsForUser: async () => [],
}));
vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // A package skill's lifecycle column is NULL (derived).
  readSkillLifecycleStates: (ids: string[]) => ({
    ok: true,
    states: new Map(ids.filter((id) => state.catalog.has(id)).map((id) => [id, null])),
  }),
}));
vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: async () => [],
  matchAgentsToSkills: async () => [],
  readAgentsForSkillMatching: async () => [],
}));
vi.mock("../../../skills/src/skills-store", () => ({
  resolveEffectiveSkillAccessPolicy: () => null,
  // The handler's legacy migration of a row without a file; refused here, so
  // the row is returned as it is.
  upsertSkill: async () => {
    throw new Error("no store");
  },
  readSkillContent: async () => "",
  uninstallSkillPackage: async () => undefined,
  listCustomSkills: async () => [],
  getCustomSkillById: async () => null,
  upsertCustomSkill: async () => undefined,
  deleteCustomSkill: async () => undefined,
  listCustomSkillsForAgent: async () => [],
}));
vi.mock("../../../skills/src/skills-registry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getInstalledSkillById: async (id: string) => state.catalog.get(id) ?? null,
}));
vi.mock("../../../skills/src/skill-packages", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSkillsCatalogSnapshot: async () => ({ skills: [...state.catalog.values()], skillPackages: [] }),
}));
vi.mock("../../../skills/src/extension-skill-resolver", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isWidgetChatSkillId: async () => false,
}));
vi.mock("@cinatra-ai/skills", async () => {
  const real = await vi.importActual<typeof import("../../../skills/src/extension-skill-resolver")>(
    "../../../skills/src/extension-skill-resolver",
  );
  return { deriveSkillRegistration: real.deriveSkillRegistration };
});

import { deriveSkillRegistration } from "@cinatra-ai/skills";
import { fetchSkillsBySlug } from "../skill-actions";

const PACKAGE = "@example-org/made-up-step-skills";
const ORG_A = "org-example-a";
const ORG_B = "org-example-b";
const MEMBER = "user-example-member";
const OTHER_MEMBER = "user-example-other";

const memberSession = (userId: string, orgId: string) => ({
  user: { id: userId, role: "user" },
  session: { activeOrganizationId: orgId },
});
const ADMIN_SESSION = { user: { id: "user-example-admin", role: "admin" }, session: { activeOrganizationId: ORG_A } };

function skillId(slug: string): string {
  return deriveSkillRegistration(PACKAGE, PACKAGE.split("/")[1]!, slug).skillId;
}

/** A catalog row for `<slug>` of the made-up package at the given access tuple. */
function seed(slug: string, access: { level: string; scope?: string | null; ownerUserId?: string | null }): string {
  const id = skillId(slug);
  state.catalog.set(id, {
    id,
    name: slug,
    slug,
    description: `skill ${slug}`,
    packageName: PACKAGE,
    level: access.level,
    scope: access.scope ?? null,
    ownerUserId: access.ownerUserId ?? null,
    content: `---\nname: ${slug}\ndescription: skill ${slug}\n---\n\nBody.\n`,
    sourcePath: null,
  });
  return id;
}

async function lookUp(session: unknown, slug: string): Promise<string[]> {
  state.session = session;
  try {
    return (await fetchSkillsBySlug(slug, PACKAGE)).map((s) => s.id);
  } finally {
    state.session = null;
  }
}

beforeEach(() => {
  state.catalog.clear();
  state.session = null;
});

describe("cinatra#5313 — the step skill lookup reads as the signed-in caller", () => {
  it("a signed-in member gets an extension skill every workspace user may read", async () => {
    // Extension skills are registered at workspace level (register-extension-skill.ts).
    const id = seed("draft-outline", { level: "workspace" });
    expect(await lookUp(memberSession(MEMBER, ORG_A), "draft-outline")).toEqual([id]);
  });

  it("a signed-in member gets their own personal skill", async () => {
    const id = seed("own-notes", { level: "personal", scope: MEMBER, ownerUserId: MEMBER });
    expect(await lookUp(memberSession(MEMBER, ORG_A), "own-notes")).toEqual([id]);
  });

  it("a signed-in platform admin gets the extension skill", async () => {
    const id = seed("draft-outline", { level: "workspace" });
    expect(await lookUp(ADMIN_SESSION, "draft-outline")).toEqual([id]);
  });

  it("a signed-out caller gets nothing", async () => {
    seed("draft-outline", { level: "workspace" });
    seed("own-notes", { level: "personal", scope: MEMBER, ownerUserId: MEMBER });
    expect(await lookUp(null, "draft-outline")).toEqual([]);
    expect(await lookUp(null, "own-notes")).toEqual([]);
  });

  it("a member does not get another member's personal skill", async () => {
    seed("their-notes", { level: "personal", scope: OTHER_MEMBER, ownerUserId: OTHER_MEMBER });
    expect(await lookUp(memberSession(MEMBER, ORG_A), "their-notes")).toEqual([]);
  });

  it("a member of another organisation does not get an organisation skill", async () => {
    seed("org-playbook", { level: "organization", scope: ORG_A });
    expect(await lookUp(memberSession(MEMBER, ORG_B), "org-playbook")).toEqual([]);
  });

  it("a member gets a skill of their own organisation", async () => {
    const id = seed("org-playbook", { level: "organization", scope: ORG_A });
    expect(await lookUp(memberSession(MEMBER, ORG_A), "org-playbook")).toEqual([id]);
  });
});
