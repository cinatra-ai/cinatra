/**
 * The standing a run's access check gets (platform role, organization, teams,
 * project grants) is the caller's own, for every tool that loads or lists runs,
 * and the organization of a listed, saved or copied agent is the caller's own.
 *
 * Real here: the tools, `resolveRoleHintsFromSession` and the role function
 * behind it. Stand-ins: the session, the membership reads, the stored role and
 * the run store, which records the standing it is given.
 *
 * This case passes before the change and with it:
 * red-first-pin: a caller that carries its resolved standing is checked with it
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Hints =
  | { platformRole?: string; actorOrganizationId?: string | null; teamIds?: string[]; projectGrants?: unknown[] }
  | undefined;

const ADMIN = "user-admin";
const MEMBER = "user-member";
const ORG = "org-1";

const state = vi.hoisted(() => ({
  session: null as null | { user: { id: string; role: string }; session: { activeOrganizationId: string } },
  hints: [] as unknown[],
  listQueries: [] as Array<{ organizationId?: string; skipOrgFilter?: boolean }>,
  created: [] as Array<{ orgId?: string }>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => state.session),
  isPlatformAdmin: (session: { user?: { role?: string } } | null) => session?.user?.role === "admin",
  resolveOrgRoleForUser: vi.fn(async () => "member"),
  resolveActorGrantsForUserInOrg: vi.fn(async (userId: string) => ({ teamIds: [`team-of-${userId}`], projectGrants: [] })),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async (userId: string) => [{ id: `team-of-${userId}` }]),
  readProjectGrantsForUser: vi.fn(async () => []),
  readUserIsPlatformAdmin: vi.fn(async (userId: string) => userId === "user-admin"),
}));
vi.mock("../auth-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-policy")>()),
  enforceRunAccess: vi.fn(async (_run: unknown, _actor: unknown, _op: unknown, hints: unknown) => {
    state.hints.push(hints);
  }),
}));
vi.mock("../store", async (importOriginal) => {
  const row = { id: "run-1", templateId: "tpl-1", orgId: "org-1", status: "completed", inputParams: "{}", startedAt: null, createdAt: new Date(0) };
  return {
    ...(await importOriginal<typeof import("../store")>()),
    readAgentRunById: vi.fn(async (_id: string, _actor: unknown, hints: unknown) => {
      state.hints.push(hints);
      return null;
    }),
    readAgentRunsByTemplateRaw: vi.fn(async () => ({ items: [row], total: 1 })),
    readAgentRunsByTemplate: vi.fn(async () => ({ items: [row], total: 1 })),
    readAgentRuns: vi.fn(async (query: { organizationId?: string }) => {
      state.listQueries.push(query);
      return { items: [row], total: 1 };
    }),
    resolveRunCoOwnerUserIds: vi.fn(async () => []),
    resolveDefaultOrgId: vi.fn(async () => "org-default"),
    readAgentTemplateById: vi.fn(async () => ({ id: "tpl-1", name: "Made up", sourceNl: "text", orgId: "org-1" })),
    createAgentTemplate: vi.fn(async (input: { orgId?: string }) => {
      state.created.push(input);
      throw new Error("stop after the organization is known");
    }),
  };
});

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { resolveStartProbeRoleHints } from "../frame-role-hints";
import { createAgentBuilderPrimitiveHandlers, createAgentsPrimitiveHandlers } from "../mcp/handlers";

const signIn = (id: string) => {
  state.session = { user: { id, role: id === ADMIN ? "admin" : "user" }, session: { activeOrganizationId: "org-session" } };
};

async function call(name: string, actor: Record<string, unknown>, input: Record<string, unknown>): Promise<unknown> {
  const handlers = { ...createAgentsPrimitiveHandlers(), ...createAgentBuilderPrimitiveHandlers() } as unknown as Record<
    string,
    (req: unknown) => Promise<unknown>
  >;
  return mcpRequestContextStorage.run({ verifiedRunScopeId: "run-1" } as never, () =>
    handlers[name]!({ primitiveName: name, input, actor: { actorType: "model", source: "agent", ...actor }, mode: "agentic" }),
  );
}

async function hintsOf(name: string, input: Record<string, unknown>, actor: Record<string, unknown>): Promise<Hints> {
  await call(name, actor, input);
  expect(state.hints.length, `${name} reaches the access check`).toBeGreaterThan(0);
  return state.hints[0] as Hints;
}

const RUN_TOOLS: Array<[label: string, name: string, input: Record<string, unknown>]> = [
  ["agent_run_get", "agent_run_get", { runId: "run-1" }],
  ["agent_run_update", "agent_run_update", { runId: "run-1", projectId: null }],
  ["agent_run_move_with_outputs", "agent_run_move_with_outputs", { runId: "run-1", newProjectId: null }],
  ["agent_run_list of one agent", "agent_run_list", { templateId: "tpl-1" }],
  ["agent_run_list of all agents", "agent_run_list", {}],
  ["agent_run_messages_list", "agent_run_messages_list", { runId: "run-1" }],
  ["agent_run_resume", "agent_run_resume", { runId: "run-1" }],
  ["agent_run_stop", "agent_run_stop", { runId: "run-1" }],
  ["agent_runs_stop", "agent_runs_stop", { runIds: ["run-1"] }],
  ["agent_run_hitl_prompts_list", "agent_run_hitl_prompts_list", {}],
  ["agent_run_hitl_prompts_exclude", "agent_run_hitl_prompts_exclude", { ids: ["prompt-1"] }],
  ["email_outreach_recipients_update", "email_outreach_recipients_update", { removedRecipients: [] }],
];

beforeEach(() => {
  state.session = null;
  state.hints = [];
  state.listQueries = [];
  state.created = [];
});

describe.each(RUN_TOOLS)("%s checks a run with the caller's own standing", (_label, name, input) => {
  // Catches: this tool asking for the standing without naming its caller.
  it("a member beside an administrator's session has their own role, organization and teams", async () => {
    signIn(ADMIN);
    expect(await hintsOf(name, input, { userId: MEMBER, orgId: ORG })).toMatchObject({
      platformRole: "member",
      actorOrganizationId: ORG,
      teamIds: [`team-of-${MEMBER}`],
    });
  });

  // Catches: the session's role winning over the role the caller states.
  it("an administrator with a member credential is a member beside their own session", async () => {
    signIn(ADMIN);
    expect((await hintsOf(name, input, { userId: ADMIN, orgId: ORG, platformRole: "member" }))?.platformRole).toBe("member");
  });

  // Catches: an administrator losing the role because somebody else is signed in.
  it("an administrator beside a member's session keeps the role", async () => {
    signIn(MEMBER);
    expect((await hintsOf(name, input, { userId: ADMIN, orgId: ORG }))?.platformRole).toBe("platform_admin");
  });

  // Catches: lending the standing of a session to a caller nobody is named in.
  it("a caller without a user id has no role and no teams beside an administrator's session", async () => {
    signIn(ADMIN);
    const hints = await hintsOf(name, input, { orgId: ORG });
    expect([hints?.platformRole === "platform_admin", hints?.teamIds ?? []]).toEqual([false, []]);
  });
});

// Catches: the start check reading only a stated role, or taking the session's.
it("the start of an agent is checked with the caller's own platform role", async () => {
  signIn(MEMBER);
  const roleAtStart = async (actor: Record<string, unknown>) =>
    (await resolveStartProbeRoleHints({ actorType: "model", source: "agent", ...actor } as never, ORG)).platformRole;
  expect(await roleAtStart({ userId: ADMIN })).toBe("platform_admin");
  signIn(ADMIN);
  expect(await roleAtStart({ userId: MEMBER })).toBe("member");
  expect(await roleAtStart({ userId: ADMIN, platformRole: "member" })).toBe("member");
  expect(await roleAtStart({})).toBe("member");
});

describe("a standing the caller carries", () => {
  it("a caller that carries its resolved standing is checked with it", async () => {
    const carried = { userId: MEMBER, orgId: ORG, platformRole: "member", teamIds: ["team-carried"], projectGrants: [] };
    const { resolveRoleHintsFromSession } = await import("../mcp/handlers");
    expect((await resolveRoleHintsFromSession(carried))?.teamIds).toEqual(["team-carried"]);
  });

  // Catches: replacing what another agent carries by memberships read for the person it names.
  it("another agent beside a session keeps what it carries", async () => {
    signIn(ADMIN);
    const agent = { actorType: "a2a", source: "a2a", userId: MEMBER, orgId: ORG, teamIds: ["team-carried"] };
    expect(await hintsOf("agent_run_get", { runId: "run-1" }, agent)).toEqual({ platformRole: "member" });
  });
});

describe("the organization of a listed, saved or copied agent", () => {
  // Catches: listing in the default organization whoever the caller is.
  it("agents_list reads in the caller's organization", async () => {
    await call("agents_list", { userId: MEMBER, orgId: ORG }, {});
    expect(state.listQueries.at(-1)).toMatchObject({ organizationId: ORG, skipOrgFilter: false });
  });

  // Catches: a missing organization turning into a list of every organization.
  it("agents_list answers nothing to a member without an organization", async () => {
    signIn(ADMIN);
    expect(await call("agents_list", { userId: MEMBER }, {})).toEqual([]);
    expect(state.listQueries).toEqual([]);
  });

  // Catches: storing the new agent in the default organization instead of the caller's.
  it.each([
    ["agent_save", { name: "Made up", sourceNl: "text", inputSchema: "{}", taskSpec: "A made-up task for this test." }],
    ["agent_template_duplicate", { templateId: "tpl-1" }],
  ])("%s stores in the caller's organization, and in the default one only without any", async (name, input) => {
    await call(name, { userId: MEMBER, orgId: ORG }, input).catch(() => undefined);
    await call(name, { userId: MEMBER }, input).catch(() => undefined);
    expect(state.created.map((row) => row.orgId)).toEqual([ORG, "org-default"]);
  });
});
