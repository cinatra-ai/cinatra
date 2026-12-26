/**
 * The caller's stated role takes precedence over their own session and stored
 * role. The agents tools use the stated organization or the caller's own session.
 * The tests exercise the actor adapter and the tools with mock sessions and stores.
 *
 * red-first-pin: an administrator beside their own session is an administrator
 * red-first-pin: a caller without a user id and without a session has no role
 * red-first-pin: a stated administrator passes every administrator-only tool
 * red-first-pin: a stated organization wins over the caller's own session
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  session: null as null | { user: { id: string; role: string }; session: { activeOrganizationId: string | null } },
  sessionThrows: false,
  admins: new Set<string>(),
  storeThrows: false,
  listQueries: [] as Array<{ organizationId?: string }>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => {
    if (state.sessionThrows) throw new Error("session read failed");
    return state.session;
  }),
  isPlatformAdmin: (session: { user?: { role?: string } } | null) => session?.user?.role === "admin",
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectGrantsForUser: vi.fn(async () => []),
  readUserIsPlatformAdmin: vi.fn(async (userId: string) => {
    if (state.storeThrows) throw new Error("store read failed");
    return state.admins.has(userId);
  }),
}));
vi.mock("@/lib/instance-identity-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instance-identity-store")>()),
  readInstanceIdentity: vi.fn(() => null),
}));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  readAgentTemplates: vi.fn(async (query: { organizationId?: string }) => {
    state.listQueries.push(query);
    return { items: [], total: 0 };
  }),
  readAgentTemplateByPackageName: vi.fn(async () => null),
  resolveDefaultOrgId: vi.fn(async () => "org-oldest"),
}));

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { actorContextFromMcpRequest } from "../auth-policy";
import { createAgentBuilderPrimitiveHandlers } from "../mcp/handlers";

const ADMIN = "user-admin";
const MEMBER = "user-member";
const signIn = (id: string, org: string | null = `org-of-${id}`) => {
  state.session = { user: { id, role: state.admins.has(id) ? "admin" : "user" }, session: { activeOrganizationId: org } };
};
const model = (over: Partial<PrimitiveActorContext> = {}): PrimitiveActorContext => ({
  actorType: "model",
  source: "agent",
  ...over,
});
const roleOf = async (actor: PrimitiveActorContext) => (await actorContextFromMcpRequest(actor, null)).platformRole;

beforeEach(() => {
  state.session = null;
  state.sessionThrows = false;
  state.storeThrows = false;
  state.admins = new Set([ADMIN]);
  state.listQueries = [];
  vi.stubEnv("A2A_DEV_BYPASS", "");
});

describe("the platform role of a caller", () => {
  it("a stated administrator is an administrator", async () => {
    expect(await roleOf(model({ userId: MEMBER, platformRole: "platform_admin" }))).toBe("platform_admin");
  });

  // Catches: reading the session before the stated role.
  it("a stated member stays a member beside an administrator's session", async () => {
    signIn(ADMIN);
    expect(await roleOf(model({ userId: MEMBER, platformRole: "member" }))).toBe("member");
  });

  // Catches: dropping "member" as if nothing were stated.
  it("an administrator with a member credential stays a member beside their own session", async () => {
    signIn(ADMIN);
    expect(await roleOf(model({ userId: ADMIN, platformRole: "member" }))).toBe("member");
  });

  it("an administrator beside their own session is an administrator", async () => {
    signIn(ADMIN);
    expect(await roleOf(model({ userId: ADMIN }))).toBe("platform_admin");
  });

  // Catches: taking a session's role without comparing its user with the caller.
  it("a member beside an administrator's session is a member", async () => {
    signIn(ADMIN);
    expect(await roleOf(model({ userId: MEMBER }))).toBe("member");
  });

  // Catches: the same, in the direction that takes a role away.
  it("an administrator beside a member's session is an administrator", async () => {
    signIn(MEMBER);
    expect(await roleOf(model({ userId: ADMIN }))).toBe("platform_admin");
  });

  // Catches: leaving out the stored role for a caller without a session.
  it("an administrator without a session has their stored role", async () => {
    expect(await roleOf(model({ userId: ADMIN }))).toBe("platform_admin");
  });

  // Catches: falling back to the session for a caller nobody is named in.
  it("a caller without a user id has no role beside an administrator's session", async () => {
    signIn(ADMIN);
    expect(await roleOf(model())).toBeUndefined();
  });

  it("a caller without a user id and without a session has no role", async () => {
    expect(await roleOf(model())).toBeUndefined();
  });

  // Catches: giving the holder of a bounded credential the role of the person it names.
  it.each([
    ["another agent", { actorType: "a2a" as const, source: "a2a" as const }],
    ["a token with bounded scopes", { tokenScopes: ["agent.read"] }],
    ["a run with a scope ceiling", { oboCeiling: [{ tier: "organization", id: "org-1" }] }],
  ])("%s acting for an administrator is a member unless it states a role", async (_label, bound) => {
    signIn(ADMIN);
    expect(await roleOf(model({ userId: ADMIN, ...bound } as Partial<PrimitiveActorContext>))).toBe("member");
  });

  // Catches: treating a failed session read as "no role" when the store can answer.
  it("a failed session read leaves the decision to the stored role", async () => {
    state.sessionThrows = true;
    expect(await roleOf(model({ userId: ADMIN }))).toBe("platform_admin");
    expect(await roleOf(model({ userId: MEMBER }))).toBe("member");
  });

  // Catches: a failed read that answers with the role of the session beside the caller.
  it("a failed read of the stored role makes nobody an administrator", async () => {
    signIn(ADMIN);
    state.storeThrows = true;
    expect(await roleOf(model({ userId: MEMBER }))).toBeUndefined();
  });
});

// The input names nothing that exists, so a tool that lets the caller through ends without a write.
const INPUT = { packageSlug: "made-up-missing-slug", agentId: "made-up-missing", templateId: "made-up-missing" };
// Beside each tool: its own answer to that input, given only behind the administrator check.
const ANSWER_BEHIND_CHECK = {
  agent_source_write: /^content is required/,
  agent_source_write_files: /^packageJson is required/,
  agent_source_compile: /^Agent file not found: .*made-up-missing-slug/,
  agent_source_publish: /^Agent directory not found for slug: made-up-missing-slug$/,
  artifact_source_write: /^packageJson is required/,
  artifact_source_compile: /^Artifact package not found: .*made-up-missing-slug/,
  artifact_source_publish: /^artifact package not found: .*made-up-missing-slug/,
  skill_source_write: /^packageJson is required/,
  skill_source_compile: /^Skill package not found: .*made-up-missing-slug/,
  skill_source_publish: /^skill package not found: .*made-up-missing-slug/,
  agent_registry_publish: /^semver is required/,
} as const;
const ADMIN_ONLY = Object.keys(ANSWER_BEHIND_CHECK) as Array<keyof typeof ANSWER_BEHIND_CHECK>;
const REFUSED = /Unauthorized.*admin session required/i;

async function call(name: string, actor: PrimitiveActorContext, input: Record<string, unknown> = INPUT): Promise<string> {
  const handlers = createAgentBuilderPrimitiveHandlers() as Record<string, (req: unknown) => Promise<unknown>>;
  try {
    const result = (await handlers[name]!({ primitiveName: name, input, actor, mode: "deterministic" })) as { error?: string };
    return result?.error ?? "";
  } catch (error) {
    // A refusal may be thrown; anything else that is thrown fails the test.
    if (REFUSED.test(String(error))) return String(error);
    throw error;
  }
}

describe.each(ADMIN_ONLY)("%s asks for the caller's own role", (name) => {
  // Catches: this one tool reading the role from the session of the request.
  it("a caller that states no role and names no user is refused beside an administrator's session", async () => {
    signIn(ADMIN);
    expect(await call(name, model())).toMatch(REFUSED);
  });

  it("a member that states no role is refused beside an administrator's session", async () => {
    signIn(ADMIN);
    expect(await call(name, model({ userId: MEMBER }))).toMatch(REFUSED);
  });

  it("an administrator with a member credential is refused beside their own session", async () => {
    signIn(ADMIN);
    expect(await call(name, model({ userId: ADMIN, platformRole: "member" }))).toMatch(REFUSED);
  });

  // Catches: this tool refusing an administrator whose role is only in the store.
  it("an administrator that states no role passes beside a member's session", async () => {
    signIn(MEMBER);
    expect(await call(name, model({ userId: ADMIN }))).toMatch(ANSWER_BEHIND_CHECK[name]);
  });
});

// Catches: a tool that no longer lets a stated administrator through.
it("a stated administrator passes every administrator-only tool", async () => {
  for (const name of ADMIN_ONLY) {
    expect(await call(name, model({ userId: MEMBER, platformRole: "platform_admin" })), name).toMatch(ANSWER_BEHIND_CHECK[name]);
  }
});

describe("the organization of a caller", () => {
  const listedOrg = async (actor: PrimitiveActorContext) => {
    const error = await call("agent_list", actor, {});
    return error ? { error } : state.listQueries.at(-1)?.organizationId;
  };

  it("a stated organization wins over the caller's own session", async () => {
    signIn(MEMBER);
    expect(await listedOrg(model({ userId: MEMBER, platformRole: "member", orgId: "org-stated" }))).toBe("org-stated");
  });

  // Catches: comparing the wrong ids, so a signed-in person loses their own organization.
  it("a caller beside their own session reads in its organization, another caller does not", async () => {
    signIn(MEMBER, "org-session");
    expect(await listedOrg(model({ userId: MEMBER }))).toBe("org-session");
    expect(await listedOrg(model({ userId: "user-other" }))).toEqual({ error: expect.any(String) });
  });

  // Catches: lending the organization of whoever is signed in to a caller without a user id.
  it("a caller without a user id does not read in the organization of a session", async () => {
    signIn(MEMBER, "org-session");
    expect(await listedOrg(model())).toEqual({ error: expect.any(String) });
  });

  // Catches: the bypass giving the oldest organization to a caller beside the session of another
  // person, and the bypass or the check of the caller changing any other answer.
  it.each([
    ["off", ""],
    ["on", "true"],
  ])("every session beside a caller, with the development bypass %s", async (_label, bypass) => {
    vi.stubEnv("A2A_DEV_BYPASS", bypass);
    const caller = { userId: MEMBER };
    const cells: Array<[string, () => void, Partial<PrimitiveActorContext>, string]> = [
      ["no session", () => {}, caller, bypass ? "org-oldest" : "refused"],
      ["no session, no user id", () => {}, {}, bypass ? "org-oldest" : "refused"],
      ["own session", () => signIn(MEMBER, "org-session"), caller, "org-session"],
      ["own session without an organization", () => signIn(MEMBER, null), caller, "refused"],
      ["session of another person", () => signIn(ADMIN, "org-session"), caller, "refused"],
      ["session of another person without an organization", () => signIn(ADMIN, null), caller, "refused"],
      ["a session, no user id", () => signIn(ADMIN, "org-session"), {}, "refused"],
      ["a session without an organization, no user id", () => signIn(ADMIN, null), {}, "refused"],
      ["failed session read", () => { state.sessionThrows = true; }, caller, "refused"],
    ];
    const answers: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const [name, arrange, who, org] of cells) {
      for (const stated of [undefined, "org-stated"]) {
        state.session = null;
        state.sessionThrows = false;
        arrange();
        const key = `${name}, ${stated ? "organization stated" : "no organization stated"}`;
        const answer = await listedOrg(model({ ...who, platformRole: "member", ...(stated ? { orgId: stated } : {}) }));
        answers[key] = typeof answer === "string" ? answer : "refused";
        expected[key] = stated ?? org;
      }
    }
    expect(answers).toEqual(expected);
  });
});
