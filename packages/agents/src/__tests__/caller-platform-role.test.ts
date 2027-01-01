/**
 * The caller's stated role takes precedence over their own session and stored
 * role. The agents tools use the stated organization or the caller's own session.
 * The tests exercise the actor adapter and the tools with mock sessions and stores.
 *
 * red-first-pin: the caller's own session wins over the stored role
 * red-first-pin: a caller without a user id and without a session has no role
 * red-first-pin: a stated administrator passes every administrator-only tool
 * red-first-pin: a stated organization wins over the caller's own session
 * red-first-pin: the organization of a caller an administrator who calls as themselves keeps their rights
 * red-first-pin: the organization of a caller the lists of runs hold the organization of the session, or every one for an administrator without one
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  session: null as null | { user: { id: string; role: string }; session: { activeOrganizationId: string | null } },
  sessionThrows: false,
  /** `person@organization` pairs whose membership has ended. */
  left: new Set<string>(),
  membershipThrows: false,
  admins: new Set<string>(),
  storeThrows: false,
  listQueries: [] as Array<{ organizationId?: string }>,
  audit: vi.fn(async (_event: Record<string, unknown>) => undefined),
  /** Reads the stored runs, which are never none, so that a list that is opened by mistake is seen. */
  readRuns: vi.fn(async (_filter: { organizationId?: string; skipOrgFilter?: boolean }) => ({ items: [] as object[], total: 0, hidden: [] })),
  readRun: vi.fn(async (_runId: string): Promise<object | null> => null),
}));
/** One run in the organization of the session and one in another, each waiting for an approval. */
const RUNS = [["run-1", "org-session"], ["run-2", "org-other"]].map(([id, orgId]) => ({
  id, orgId, templateId: "template-1", runBy: "user-member", status: "pending_approval", title: null, authPolicy: null,
  createdAt: new Date("2026-05-15T05:12:13.000Z"),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => {
    if (state.sessionThrows) throw new Error("session read failed");
    return state.session;
  }),
  isPlatformAdmin: (session: { user?: { role?: string } } | null) => session?.user?.role === "admin",
  resolveOrgRoleForUser: vi.fn(async (orgId: string, userId: string) => {
    if (state.membershipThrows) throw new Error("membership read failed");
    return state.left.has(`${userId}@${orgId}`) ? undefined : "member";
  }),
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  logAuditEvent: state.audit,
}));
vi.mock("../readable-run-ids", () => ({ readReadableRuns: state.readRuns }));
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
  readAgentTemplateById: vi.fn(async () => null),
  readAgentRunById: state.readRun,
  resolveDefaultOrgId: vi.fn(async () => "org-oldest"),
}));

vi.mock("../run-co-owners-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../run-co-owners-store")>()),
  readRunCoOwners: vi.fn(async () => []),
}));
vi.mock("../mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: vi.fn(async () => undefined) }));
vi.mock("../mcp/discovery", () => ({ registerAgentBuilderDiscovery: vi.fn(async () => undefined) }));

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { resolveOrgRoleForUser } from "@/lib/auth-session";
import { actorContextFromMcpRequest } from "../auth-policy";
import { createAgentBuilderPrimitiveHandlers, createAgentsPrimitiveHandlers } from "../mcp/handlers";
import { registerAgentBuilderPrimitives } from "../mcp/registry";

const ADMIN = "user-admin";
const MEMBER = "user-member";
const signIn = (id: string, org: string | null = `org-of-${id}`, role = state.admins.has(id) ? "admin" : "user") => {
  state.session = { user: { id, role }, session: { activeOrganizationId: org } };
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
  state.left = new Set();
  state.membershipThrows = false;
  state.admins = new Set([ADMIN]);
  state.listQueries = [];
  state.audit.mockClear();
  state.readRun.mockReset().mockResolvedValue(null);
  state.readRuns.mockReset().mockImplementation(async ({ organizationId, skipOrgFilter }) => {
    const items = RUNS.filter((run) => skipOrgFilter || run.orgId === organizationId);
    return { items, total: items.length, hidden: [] };
  });
  vi.stubEnv("A2A_DEV_BYPASS", "");
});

const RUN = { userId: "user-admin", orgId: "org-1" };
const CEILING = [{ tier: "organization", id: "org-1" }];
/** Request frames of a call made for an administrator by something else, none of which states a role. */
const FRAMES_ON_BEHALF: Array<[string, Record<string, unknown>]> = [
  ["a run with a scope ceiling", { ...RUN, runId: "run-1", oboCeiling: CEILING }],
  ["a run without a recorded ceiling", { ...RUN, runId: "run-1" }],
  ["a run's job in the worker", { ...RUN, runAttempt: { runId: "run-1", resetGeneration: 0 } }],
  ["a ceiling without a run id", { ...RUN, oboCeiling: CEILING }],
  ["a delegated token", { ...RUN, delegatedActor: { delegation: "agent_run", userId: RUN.userId, orgId: RUN.orgId, runId: "run-1" } }],
  ["another agent", { ...RUN, a2aActorContext: { userId: RUN.userId, orgId: RUN.orgId } }],
  ["a borrowed user id", { ...RUN, userIsCaller: false }],
];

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

  // Catches: skipping the caller's own session. Session and store name different roles here.
  it("the caller's own session wins over the stored role", async () => {
    signIn(MEMBER, "org-1", "admin");
    expect(await roleOf(model({ userId: MEMBER }))).toBe("platform_admin");
    signIn(ADMIN, "org-1", "user");
    expect(await roleOf(model({ userId: ADMIN }))).toBe("member");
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
    ["a run with a scope ceiling", { oboCeiling: CEILING }],
  ])("%s acting for an administrator is a member unless it states a role", async (_label, bound) => {
    signIn(ADMIN);
    expect(await roleOf(model({ userId: ADMIN, ...bound } as Partial<PrimitiveActorContext>))).toBe("member");
  });

  // Catches: a road that does not forward the ceiling of its run and so gets the stored role.
  it.each(FRAMES_ON_BEHALF)("%s makes the call a member's, also when the envelope does not say so", async (_label, frame) => {
    const roleIn = (over: Partial<PrimitiveActorContext>) => mcpRequestContextStorage.run(frame as never, () => roleOf(model(over)));
    expect(await roleIn({ userId: ADMIN })).toBe("member");
    signIn(ADMIN);
    expect(await roleIn({ userId: ADMIN })).toBe("member");
    expect(await roleIn({ userId: ADMIN, platformRole: "platform_admin" })).toBe("platform_admin");
  });

  // Catches: refusing the stored role to every call that has a request frame.
  it("an administrator's own token keeps their stored role", async () => {
    const own = { ...RUN, userIsCaller: true, projectContext: { projectId: null } };
    expect(await mcpRequestContextStorage.run(own as never, () => roleOf(model({ userId: ADMIN })))).toBe("platform_admin");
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

describe("an administrator-only tool through the registry", () => {
  const callRegistered = async (name: string, frame: Record<string, unknown>): Promise<string> => {
    const tools = new Map<string, (input: unknown) => Promise<{ structuredContent: { error?: string } }>>();
    await registerAgentBuilderPrimitives({
      registerTool: (tool: string, _meta: unknown, run: never) => void tools.set(tool, run),
      registerResource: () => undefined,
      registerPrompt: () => undefined,
      registerScreen: () => undefined,
    } as unknown as McpRuntimeToolServer);
    try {
      return (await mcpRequestContextStorage.run(frame as never, () => tools.get(name)!(INPUT))).structuredContent.error ?? "";
    } catch (error) {
      if (REFUSED.test(String(error))) return String(error);
      throw error;
    }
  };

  // Catches: the stored role of a run's owner reaching the check of a call the run makes, and
  // refusing an administrator who calls with their own token.
  it.each(ADMIN_ONLY)("%s takes an administrator's own token, not a call made for them", async (name) => {
    for (const [label, frame] of FRAMES_ON_BEHALF) expect(await callRegistered(name, frame), label).toMatch(REFUSED);
    expect(await callRegistered(name, { ...RUN, userIsCaller: true })).toMatch(ANSWER_BEHIND_CHECK[name]);
  });
});

describe("the organization of a caller", () => {
  const NO_ORGANIZATION = "Access denied.";
  /** The organization the list is read in, or the refusal. A refusal asks the store for nothing. */
  const listedOrg = async (actor: PrimitiveActorContext) => {
    state.listQueries = [];
    const handlers = createAgentBuilderPrimitiveHandlers() as Record<string, (req: unknown) => Promise<unknown>>;
    const request = { primitiveName: "agent_list", input: {}, actor, mode: "deterministic" };
    const { error } = (await handlers.agent_list!(request)) as { error?: string };
    if (error !== undefined) {
      expect(state.listQueries).toEqual([]);
      return { refused: error };
    }
    expect(state.listQueries).toHaveLength(1);
    return state.listQueries[0]!.organizationId;
  };

  it("a stated organization wins over the caller's own session", async () => {
    signIn(MEMBER);
    expect(await listedOrg(model({ userId: MEMBER, platformRole: "member", orgId: "org-stated" }))).toBe("org-stated");
  });

  // Catches: comparing the wrong ids, so a signed-in person loses their own organization.
  it("a caller beside their own session reads in its organization, another caller does not", async () => {
    signIn(MEMBER, "org-session");
    expect(await listedOrg(model({ userId: MEMBER }))).toBe("org-session");
    expect(await listedOrg(model({ userId: "user-other" }))).toEqual({ refused: NO_ORGANIZATION });
  });

  // Catches: lending the organization of whoever is signed in to a caller without a user id.
  it("a caller without a user id does not read in the organization of a session", async () => {
    signIn(MEMBER, "org-session");
    expect(await listedOrg(model())).toEqual({ refused: NO_ORGANIZATION });
  });

  // Catches: reading in an organization the caller's session still names after they left it.
  it("a person who has left the organization does not read in it, one who is a member does", async () => {
    state.left.add(`${MEMBER}@org-session`);
    signIn(MEMBER, "org-session");
    expect(await listedOrg(model({ userId: MEMBER }))).toEqual({ refused: NO_ORGANIZATION });
    signIn("user-colleague", "org-session");
    expect(await listedOrg(model({ userId: "user-colleague" }))).toBe("org-session");
    signIn(MEMBER, "org-other");
    expect(await listedOrg(model({ userId: MEMBER }))).toBe("org-other");
  });

  // Catches: the membership check taking an administrator's own rights away.
  it("an administrator who calls as themselves keeps their rights", async () => {
    signIn(ADMIN, "org-session");
    expect(await listedOrg(model({ userId: ADMIN }))).toBe("org-session");
    expect(state.listQueries[0]).toMatchObject({ skipOrgFilter: false });
    // An administrator whose session names no organization reads those of every organization.
    signIn(ADMIN, null);
    expect(await listedOrg(model({ userId: ADMIN }))).toBeUndefined();
    expect(state.listQueries[0]).toMatchObject({ skipOrgFilter: true });
  });

  // Catches: taking a refused organization for "none", which gives an administrator the
  // lists of every organization.
  it.each([
    ["after they left it", () => state.left.add(`${ADMIN}@org-session`)],
    ["while the membership cannot be read", () => { state.membershipThrows = true; }],
  ])("an administrator gets no list, no run and no publish from the organization of their session %s", async (_when, arrange) => {
    signIn(ADMIN, "org-session");
    arrange();
    const actor = model({ userId: ADMIN });
    expect(await listedOrg(actor)).toEqual({ refused: NO_ORGANIZATION });
    const handlers = createAgentBuilderPrimitiveHandlers() as Record<string, (req: unknown) => Promise<unknown>>;
    const ask = (primitiveName: string, input: object) => handlers[primitiveName]!({ primitiveName, input, actor, mode: "deterministic" });
    expect(await ask("agent_run_list", {})).toEqual({ error: "Run access denied." });
    expect(await ask("agent_run_get", { runId: "run-1" })).toMatchObject({ error: expect.stringMatching(/denied/) });
    for (const [tool, input] of [
      ["agent_run", { packageName: "@sample/agent" }],
      ["agent_registry_publish", { templateId: "template-1", semver: "1.0.0" }],
      ["agent_source_publish", { packageSlug: "sample" }],
    ] as const) {
      expect(await ask(tool, input), tool).toEqual({ error: "Active organization required." });
    }
    const all = createAgentsPrimitiveHandlers() as Record<string, (req: unknown) => Promise<unknown>>;
    expect(await all.agents_list!({ primitiveName: "agents_list", input: {}, actor, mode: "deterministic" })).toEqual([]);
    expect(state.readRuns).not.toHaveBeenCalled();
    expect(state.readRun).not.toHaveBeenCalled();
  });

  // The stand-in for the stored runs answers by organization, so the refusals above are none of its making.
  it("the lists of runs hold the organization of the session, or every one for an administrator without one", async () => {
    const handlers = { ...createAgentBuilderPrimitiveHandlers(), ...createAgentsPrimitiveHandlers() } as unknown as Record<string, (req: unknown) => Promise<unknown>>;
    const listed = async (tool: string, userId: string) => {
      const out = await handlers[tool]!({ primitiveName: tool, input: {}, actor: model({ userId }), mode: "deterministic" });
      return (Array.isArray(out) ? out : (out as { items: unknown[] }).items).map((run: { id: string }) => run.id);
    };
    for (const tool of ["agent_run_list", "agents_list"]) {
      for (const person of [MEMBER, ADMIN]) {
        signIn(person, "org-session");
        expect(await listed(tool, person), `${tool} ${person}`).toEqual(["run-1"]);
      }
      signIn(ADMIN, null);
      expect(await listed(tool, ADMIN), tool).toEqual(["run-1", "run-2"]);
    }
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
      ["own session, membership ended", () => { signIn(MEMBER, "org-session"); state.left.add(`${MEMBER}@org-session`); }, caller, "refused"],
      ["own session, failed membership read", () => { signIn(MEMBER, "org-session"); state.membershipThrows = true; }, caller, "refused"],
      ["failed session read", () => { state.sessionThrows = true; }, caller, "refused"],
    ];
    const answers: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const [name, arrange, who, org] of cells) {
      for (const stated of [undefined, "org-stated"]) {
        state.session = null;
        state.sessionThrows = false;
        state.left = new Set();
        state.membershipThrows = false;
        arrange();
        const key = `${name}, ${stated ? "organization stated" : "no organization stated"}`;
        const answer = await listedOrg(model({ ...who, platformRole: "member", ...(stated ? { orgId: stated } : {}) }));
        answers[key] = answer;
        expected[key] = stated ?? (org === "refused" ? { refused: NO_ORGANIZATION } : org);
      }
    }
    expect(answers).toEqual(expected);
  });
});

describe("every road that reads the caller's standing", () => {
  const DENIED = { error: "Run access denied." };
  const NOT_FOUND = { error: "Run not found: run-1" };
  const read = { operation: "read", decision: "denied" };
  /** The tool, its input, the answer to a member, the answer to a refused organization and its audit record. */
  const ROADS: Array<[string, object, unknown, unknown, Record<string, unknown> | null]> = [
    ["agent_run_get", { runId: "run-1" }, NOT_FOUND, DENIED, read],
    ["agent_run_update", { runId: "run-1", projectId: null }, NOT_FOUND, DENIED, null],
    ["agent_run_move_with_outputs", { runId: "run-1", newProjectId: null }, NOT_FOUND, DENIED, null],
    ["agent_run_list", {}, { items: [{ id: "run-1" }] }, DENIED, null],
    ["agent_run_messages_list", { runId: "run-1" }, NOT_FOUND, DENIED, read],
    ["agent_run_resume", { runId: "run-1" }, NOT_FOUND, DENIED, null],
    ["agent_run_stop", { runId: "run-1" }, NOT_FOUND, DENIED, { operation: "stop", decision: "denied" }],
    ["agent_runs_stop", { runIds: ["run-1"] }, { stopped: 0 }, DENIED, { operation: "bulk_stop", decision: "denied" }],
    ["agent_run_hitl_prompts_list", {}, NOT_FOUND, DENIED, read],
    ["agent_run_hitl_prompts_exclude", { ids: ["prompt-1"] }, NOT_FOUND, DENIED, { operation: "respondToHitl", decision: "denied" }],
    ["agents_list", {}, [{ id: "run-1" }], [], null],
  ];
  const ask = async (primitiveName: string, input: object): Promise<unknown> => {
    const handlers = { ...createAgentBuilderPrimitiveHandlers(), ...createAgentsPrimitiveHandlers() } as unknown as Record<string, (req: unknown) => Promise<unknown>>;
    const request = { primitiveName, input, actor: model({ userId: MEMBER }), mode: "deterministic" };
    return mcpRequestContextStorage.run({ verifiedRunScopeId: "run-1" } as never, () => handlers[primitiveName]!(request))
      .catch((error: unknown) => ({ rejected: String(error) }));
  };

  // Catches: a second membership read, whose failure refuses a caller the first one admitted.
  it.each(ROADS)("%s decides the organization of the session once", async (tool, input, answer) => {
    signIn(MEMBER, "org-session");
    const membership = vi.mocked(resolveOrgRoleForUser);
    membership.mockClear();
    membership.mockImplementationOnce(async () => {
      state.membershipThrows = true;
      return "member";
    });
    const got = await ask(tool, input);
    expect(got).toMatchObject(answer as object);
    expect(membership).toHaveBeenCalledTimes(1);
    expect(state.audit).not.toHaveBeenCalled();
  });

  // Catches: a read of the standing outside the block that answers and records a refusal.
  it.each(ROADS)("%s answers a refused organization", async (tool, input, _answer, refusal, record) => {
    signIn(MEMBER, "org-session");
    state.left.add(`${MEMBER}@org-session`);
    expect(await ask(tool, input)).toEqual(refusal);
    expect(state.readRuns).not.toHaveBeenCalled();
    expect(state.readRun).not.toHaveBeenCalled();
    expect(state.audit.mock.calls.map(([event]) => event)).toEqual(record ? [expect.objectContaining({ ...record, actorPrincipalId: MEMBER })] : []);
  });

  // A resume reads the membership twice: for the organization of the session, as every tool above,
  // and later for the person who resumes, in the organization of the run that waits.
  it.each([
    ["the session's organization is refused", RUNS[0]!, ["left"]],
    ["the person has left the run's organization since", RUNS[0]!, ["member", "left"]],
    ["the person is in the session's organization, not in the run's", RUNS[1]!, ["member", "left"]],
  ])("a resume of a run that waits for an approval tells its two checks apart: %s", async (_label, run, memberships) => {
    signIn(MEMBER, "org-session");
    state.readRun.mockResolvedValue(run);
    const membership = vi.mocked(resolveOrgRoleForUser);
    membership.mockClear();
    for (const answer of memberships) membership.mockResolvedValueOnce(answer === "left" ? undefined : "member");
    expect(await ask("agent_run_resume", { runId: run.id, userResponse: "go" })).toEqual({ error: "Run access denied." });
    expect(membership.mock.calls).toEqual([["org-session", MEMBER], [run.orgId, MEMBER]].slice(0, memberships.length));
    // The run is read only once the organization of the session stands.
    expect(state.readRun).toHaveBeenCalledTimes(memberships.length - 1);
  });
});
