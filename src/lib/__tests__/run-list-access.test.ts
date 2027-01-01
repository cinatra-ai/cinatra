/**
 * cinatra#6964: a person sets the access of a run on its Permissions screen. A list of runs then
 * gives the run only to the people that access names, whichever way the list is asked for, and
 * moving the run and the agent-to-agent route's stream of its events follow the same access. An
 * answer never carries the inputs of a hidden run, and a page of a list is a page of the runs the
 * caller may read. The rights are the caller's own, whoever is signed in on the browser beside it.
 *
 * Real: the screen's save action, the agent store, the run tools and the access decision. Doubles:
 * the database handle under the agent store, the canonical policy table, the memberships and the
 * signed-in person; for the stream the caller's token, the agent-to-agent server and the source of
 * the events. All people and agents are made up.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "aaaaaaaa-0000-4000-8000-0000000000a1";
const OTHER_ORG = "bbbbbbbb-0000-4000-8000-0000000000b1";
const TEAM = "cccccccc-0000-4000-8000-0000000000c1";
const PROJECT = "dddddddd-0000-4000-8000-0000000000d1";

type Person = { org: string; orgRole: "org_admin" | "member"; teams: string[]; projects: string[] };
const PEOPLE: Record<string, Person> = {
  owner: { org: ORG, orgRole: "member", teams: [], projects: [] },
  teammate: { org: ORG, orgRole: "member", teams: [TEAM], projects: [] },
  "project member": { org: ORG, orgRole: "member", teams: [], projects: [PROJECT] },
  "organization admin": { org: ORG, orgRole: "org_admin", teams: [], projects: [] },
  "co-owner": { org: ORG, orgRole: "member", teams: [], projects: [] },
  "organization member": { org: ORG, orgRole: "member", teams: [], projects: [] },
  "platform admin": { org: ORG, orgRole: "member", teams: [], projects: [] },
  outsider: { org: OTHER_ORG, orgRole: "member", teams: [], projects: [] },
};

/** What the membership tables say about a person. */
const grantsOf = (id: string) => ({
  teamIds: PEOPLE[id]!.teams,
  projectGrants: PEOPLE[id]!.projects.map((p) => ({ projectId: p, effectiveRole: "read", accessSource: "user" })),
});

type Row = Record<string, unknown>;
const { tables, signedIn, eventsOf, between } = vi.hoisted(() => ({
  eventsOf: vi.fn<(runId: string) => AsyncGenerator<object>>(async function* () {}),
  tables: { agent_runs: [], agent_templates: [], run_co_owners: [], agent_run_triggers: [] } as Record<string, Record<string, unknown>[]>,
  /** `left`: the person who is no longer a member of the organization that their session names. */
  signedIn: { id: "", left: "" },
  /** What somebody changes after the access of the runs was read and before a page of them is, and after that page. */
  between: { change: () => {}, afterPage: () => {} },
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runPostgresQueriesSync: (input: { queries: unknown[] }) => input.queries.map(() => ({ rows: [], rowCount: 0 })),
}));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  betterAuthDb: { execute: async () => ({ rows: [{ organizationId: ORG }] }) },
  readOrgsWithTeamsForUser: async (id: string) => [{ id: PEOPLE[id]!.org, teams: [] }],
  readTeamsForUser: async (id: string) => grantsOf(id).teamIds.map((t) => ({ id: t })),
  readProjectGrantsForUser: async (id: string) => grantsOf(id).projectGrants,
}));
vi.mock("@/lib/auth-session", async (importOriginal) => {
  const session = async () => ({ user: { id: signedIn.id, role: "user" }, session: { activeOrganizationId: PEOPLE[signedIn.id]!.org } });
  return {
    ...(await importOriginal<object>()),
    getAuthSession: session,
    requireAuthSession: session,
    getActorContext: async () => ({ principalType: "HumanUser", principalId: signedIn.id, platformRole: "member", organizationId: PEOPLE[signedIn.id]!.org }),
    isPlatformAdmin: (of: { user: { id: string } }) => of.user.id === "platform admin",
    resolveOrgRoleForSession: async () => PEOPLE[signedIn.id]!.orgRole,
    resolveOrgRoleForUser: vi.fn(async (org: string, id: string) => (id !== signedIn.left && org === PEOPLE[id]!.org ? PEOPLE[id]!.orgRole : undefined)),
    resolveActorGrantsForUserInOrg: async (id: string, org: string) =>
      org === PEOPLE[id]!.org ? { ...grantsOf(id), orgRole: PEOPLE[id]!.orgRole } : { teamIds: [], projectGrants: [] },
  };
});
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logAuditEvent: vi.fn(async () => undefined),
}));
// The route's own resolver of the caller runs. Without a person the caller is the local one of a
// development instance, the only one that is accepted without an actor.
vi.mock("@/lib/a2a-auth", () => ({
  verifyA2AAccessToken: async () => ({
    ok: true,
    subject: signedIn.id || "dev-bypass",
    ...(signedIn.id
      ? { actorContext: { principalType: "HumanUser", principalId: signedIn.id, organizationId: PEOPLE[signedIn.id]!.org, teamIds: [], policyVersion: "v2" } }
      : {}),
  }),
}));
vi.mock("@/lib/a2a-server", () => ({ getA2AMount: async () => ({ handle: async () => (async function* () {})() }) }));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  subscribeToAgUiEvents: eventsOf,
}));
vi.mock("../../../packages/agents/src/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const { runCoOwners } = await import("../../../packages/agents/src/schema");
  const matching = (table: unknown, where: unknown) => {
    if (where === undefined) return tables[getTableName(table as never)] ?? [];
    const { sql, params } = new PgDialect().sqlToQuery(where as never);
    const asked = [...sql.matchAll(/"(\w+)" (?:=|in) \(?((?:\$\d+(?:, )?)+)/g)].map(([, column, places]) => ({
      field: column!.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase()),
      values: [...places!.matchAll(/\$(\d+)/g)].map(([, place]) => params[Number(place) - 1]),
    }));
    return (tables[getTableName(table as never)] ?? []).filter((r) => asked.every(({ field, values }) => values.includes(r[field])));
  };
  const newestFirst = (a: Row, b: Row) => Number(b.createdAt) - Number(a.createdAt) || (String(b.id) > String(a.id) ? 1 : -1);
  const answer = (read: () => Row[]) => {
    let page = read;
    const step: Record<string, unknown> = { then: (ok: (v: Row[]) => unknown, no: (e: unknown) => unknown) => Promise.resolve().then(() => page()).then(ok, no) };
    const cut = (change: (rows: Row[]) => Row[]) => { const before = page; page = () => change(before()); return step; };
    step.returning = () => step;
    step.orderBy = () => cut((rows) => [...rows].sort(newestFirst));
    let limit = Infinity;
    step.limit = (n: number) => { limit = n; return step; };
    step.offset = (n: number) => cut((rows) => rows.slice(n, n + limit));
    return step;
  };
  const withAgent = (r: Row) => ({ ...r, agentAuthPolicy: tables.agent_templates!.find((agent) => agent.id === r.templateId)?.agentAuthPolicy ?? null });
  const paramsOf = (on: unknown) => new PgDialect().sqlToQuery(on as never).params;
  return {
    // The oldest organization of the instance, for a road that asks for a default one.
    agentBuilderPool: { query: async () => ({ rows: [{ id: ORG }] }) },
    db: {
      select: () => ({ from: (t: unknown) => ({
        where: (w: unknown) => answer(() => {
          const rows = matching(t, w).map((r) => ({ ...r }));
          // A person's co-ownerships are the last thing a list reads before its page.
          if (t === runCoOwners) between.change();
          return rows;
        }),
        leftJoin: () => ({
          where: (w: unknown) => answer(() => matching(t, w).map(withAgent)),
          // One statement: the whole run, its agent's access and the asking person's co-ownership.
          leftJoin: (_: unknown, on: unknown) => {
            const page = (extra: (run: Row) => Row) => ({
              where: (w: unknown) => answer(() => {
                const rows = matching(t, w).map(withAgent).map(({ agentAuthPolicy, ...run }: Row) => ({
                  run, agentAuthPolicy,
                  coOwner: tables.run_co_owners!.find((c) => c.runId === run.id && paramsOf(on).includes(c.userId))?.userId ?? null,
                  ...extra(run),
                }));
                between.afterPage();
                return rows;
              }),
            });
            const scheduleOf = (run: Row) => tables.agent_run_triggers!.find((s) => s.runId === run.id);
            // The run's schedule belongs to the same statement when the list asks for it.
            return { ...page(() => ({})), leftJoin: () => page((run) => ({ schedule: scheduleOf(run) ? { ...scheduleOf(run) } : null })) };
          },
        }),
      }) }),
      update: (t: unknown) => ({ set: (patch: Row) => ({ where: (w: unknown) => answer(() => matching(t, w).map((r) => Object.assign(r, patch))) }) }),
    },
  };
});

import { saveExtensionAccessPolicy } from "../../../packages/extensions/src/permissions-actions";
import { logAuditEvent } from "@/lib/authz";
import { POST as a2aRoute } from "@/app/api/a2a/route";
import { createAgentBuilderPrimitiveHandlers, createAgentsPrimitiveHandlers } from "../../../packages/agents/src/mcp/handlers";
import { createTriggerHandlers } from "../../../packages/trigger/src/mcp/handlers";
import { registerTriggerPrimitives } from "../../../packages/trigger/src/mcp/registry";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";

/** What the screen sends: one selection for finding, reading and running, sharing as it was. */
const policy = (selection: string[]) => ({
  runListVisibility: selection, runDataVisibility: selection, runExecuteVisibility: selection, allowRunSharing: false,
});
const SECRET = "an input nobody else may see";

async function save(selection: string[]): Promise<void> {
  signedIn.id = "owner";
  expect(await saveExtensionAccessPolicy("agent_run", "run-1", policy(selection) as never)).toEqual({ ok: true });
}

/** One call of a tool by a person, who is also the one signed in on the browser, or for whom an assistant calls. */
async function tool(person: string, name: string, input: object, besideSessionOf?: string): Promise<unknown> {
  signedIn.id = besideSessionOf ?? person;
  // What the tool server hands on for an assistant's call: the person, without teams or projects.
  const actor = besideSessionOf
    ? { actorType: "model", source: "agent", userId: person, orgId: PEOPLE[person]!.org }
    : { actorType: "human", source: "ui", userId: person };
  const handlers = { ...createAgentsPrimitiveHandlers(), ...createAgentBuilderPrimitiveHandlers(), ...createTriggerHandlers() } as unknown as Record<string, (request: unknown) => Promise<unknown>>;
  expect(handlers[name], `the tool ${name}`).toBeTypeOf("function");
  return handlers[name]!({ primitiveName: name, mode: "deterministic", input, actor });
}

/** Every way to ask for a list of runs. */
const LISTS: Record<string, [string, object]> = {
  "of one agent": ["agent_run_list", { templateId: "tpl-1" }],
  "of some agents": ["agent_run_list", { templateIds: ["tpl-1"] }],
  "of all agents": ["agent_run_list", {}],
  "of the agents page": ["agents_list", {}],
};

/** What a person gets from each list: whether the run is in it, its total, and whether its input is in the answer. */
async function lists(person: string, besideSessionOf?: string): Promise<Record<string, { listed: boolean; total: number; input: boolean }>> {
  const out: Record<string, { listed: boolean; total: number; input: boolean }> = {};
  for (const [way, [name, input]] of Object.entries(LISTS)) {
    const answer = (await tool(person, name, input, besideSessionOf)) as { id: string }[] | { items: { id: string }[]; total: number };
    const items: { id: string }[] = Array.isArray(answer) ? answer : answer.items;
    out[way] = { listed: items.some((run) => run.id === "run-1"), total: Array.isArray(answer) ? items.length : answer.total, input: JSON.stringify(answer).includes(SECRET) };
  }
  return out;
}
/** What the agent-to-agent route streams to a person who asks for the run's task. */
async function stream(person: string): Promise<string> {
  signedIn.id = person;
  eventsOf.mockClear();
  const answer = await a2aRoute(new Request("http://localhost/api/a2a", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", method: "tasks/resubscribe", id: 1, params: { id: "task-1" } }),
  }));
  expect(answer.status).toBe(200);
  return answer.text();
}
/** The runs whose events that stream was opened for. */
async function streamedRuns(person: string): Promise<string[]> {
  await stream(person);
  return eventsOf.mock.calls.map(([runId]) => runId);
}
/** More runs of the owner, the newest first: each open to the organization or its owner's own. */
function moreRuns(...access: ("open" | "own")[]): void {
  tables.agent_runs = access.map((kind, i) => ({
    ...tables.agent_runs![0], id: `run-${i + 1}`, createdAt: new Date(1000 - i), a2aTaskId: null,
    authPolicy: JSON.stringify(policy([kind === "open" ? "workspace" : "owner"])),
  }));
}
type Page = { items: { id: string }[]; total: number; nextCursor?: string };
const everyList = (listed: boolean) => Object.fromEntries(Object.keys(LISTS).map((way) => [
  way, { listed, total: listed ? 1 : 0, input: listed && way !== "of the agents page" },
]));

beforeEach(() => {
  signedIn.left = "";
  tables.agent_templates = [{
    id: "tpl-1", packageName: "@example/made-up-agent", orgId: ORG, name: "agent", status: "published", type: "leaf", compiledPlan: "[]",
    inputSchema: "{}", approvalPolicy: '{"steps":[]}', agentAuthPolicy: JSON.stringify(policy(["workspace"])), createdAt: new Date(0), updatedAt: new Date(0),
  }];
  tables.agent_runs = [{
    id: "run-1", templateId: "tpl-1", orgId: ORG, runBy: "owner", status: "completed", inputParams: JSON.stringify({ note: SECRET }),
    sourceType: "agent_builder", a2aTaskId: "task-1", createdAt: new Date(0), authPolicy: null, projectId: null,
  }];
  between.change = () => {};
  between.afterPage = () => {};
  tables.run_co_owners = [{ runId: "run-1", userId: "co-owner", grantedBy: "owner", grantedAt: new Date(0) }];
  tables.agent_run_triggers = [schedule("run-1")];
});

const HOUR = 60 * 60 * 1000;
const schedule = (runId: string, over: Row = {}): Row => ({
  runId, triggerType: "recurring", scheduledAt: null, cronExpression: "0 9 * * *", timezone: "Europe/Berlin", enabled: true,
  releasedAt: null, lastFiredAt: null, stoppedAt: null, jobSchedulerId: "job-1", createdAt: new Date(0), updatedAt: new Date(0), ...over,
});

describe("a list of runs follows the access a person set on each run (cinatra#6964)", () => {
  it("a run set to its owner is in no list of another member of the organization, nor in its total or inputs", async () => {
    await save(["owner"]);
    expect(await lists("organization member")).toEqual(everyList(false));
  });

  // red-first-pin: a run set to its owner stays in the lists of the owner and of a co-owner
  it("a run set to its owner stays in the lists of the owner and of a co-owner", async () => {
    await save(["owner"]);
    for (const person of ["owner", "co-owner"]) expect({ person, ...(await lists(person)) }).toEqual({ person, ...everyList(true) });
  });

  // red-first-pin: a run set to the admins stays in the lists of an admin of the organization
  it("a run set to the admins stays in the lists of an admin of the organization", async () => {
    await save(["admin"]);
    expect(await lists("organization admin")).toEqual(everyList(true));
  });

  // red-first-pin: a run nobody set anything on follows its agent's access
  it("a run nobody set anything on follows its agent's access", async () => {
    expect(await lists("organization member")).toEqual(everyList(true));
  });

  it("a person who may read a run but not run it cannot move it", async () => {
    await save(["admin"]);
    for (const [name, input] of [["agent_run_update", { runId: "run-1", projectId: null }], ["agent_run_move_with_outputs", { runId: "run-1", newProjectId: null }]] as const) {
      expect(await tool("organization admin", name, input)).toHaveProperty("error");
      // The run is in no project already, so its owner gets the answer that nothing changed.
      expect(await tool("owner", name, input)).toMatchObject({ ok: true, noop: true });
      expect(await tool("co-owner", name, input)).toMatchObject({ ok: true, noop: true });
    }
  });

  it("the agent-to-agent route gives the events of a run set to its owner to nobody else", async () => {
    vi.stubEnv("CINATRA_A2A_HTTP_ENABLED", "true");
    vi.stubEnv("CINATRA_AGUI_EXTERNAL_ENABLED", "true");
    try {
      // The same member gets them while the run follows its agent.
      expect(await streamedRuns("organization member")).toEqual(["run-1"]);
      await save(["owner"]);
      expect(await streamedRuns("organization member")).toEqual([]);
      for (const person of ["owner", "co-owner"]) expect(await streamedRuns(person)).toEqual(["run-1"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("an event of the run arrives in the stream of a person who may read the run, and in nobody else's", async () => {
    vi.stubEnv("CINATRA_A2A_HTTP_ENABLED", "true");
    vi.stubEnv("CINATRA_AGUI_EXTERNAL_ENABLED", "true");
    eventsOf.mockImplementation(async function* () {
      yield { type: "TEXT_MESSAGE_CONTENT", messageId: "message-1", delta: SECRET };
    });
    try {
      await save(["owner"]);
      for (const person of ["owner", "co-owner"]) expect(await stream(person)).toContain(SECRET);
      expect(await stream("organization member")).not.toContain(SECRET);
    } finally {
      eventsOf.mockImplementation(async function* () {});
      vi.unstubAllEnvs();
    }
  });

  it("a call for a person has that person's teams and projects, not those of who is signed in beside it", async () => {
    for (const [selection, person] of [[`team:${TEAM}`, "teammate"], [`project:${PROJECT}`, "project member"]] as const) {
      await save([selection]);
      expect({ person, ...(await lists("organization member", person)) }).toEqual({ person, ...everyList(false) });
      expect({ person, ...(await lists(person, "organization member")) }).toEqual({ person, ...everyList(true) });
      // The same for one run asked for by its id.
      expect(await tool("organization member", "agent_run_get", { runId: "run-1" }, person)).toEqual({ error: expect.any(String) });
      expect(await tool(person, "agent_run_get", { runId: "run-1" }, "organization member")).toMatchObject({ id: "run-1" });
    }
    await save(["owner"]);
    expect(await lists("platform admin")).toEqual(everyList(true));
  });

  it("a local caller that names a run by its task id is not taken for the run's owner", async () => {
    vi.stubEnv("CINATRA_A2A_HTTP_ENABLED", "true");
    vi.stubEnv("CINATRA_AGUI_EXTERNAL_ENABLED", "true");
    vi.stubEnv("A2A_DEV_BYPASS", "true");
    try {
      for (const selection of [["owner"], ["workspace"]]) {
        await save(selection);
        expect(await streamedRuns("")).toEqual([]);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a run closed while a list is being read is not in the answer, nor its input, nor in the total", async () => {
    const closed = JSON.stringify(policy(["owner"]));
    const changes: Record<string, () => void> = {
      "the run's own access": () => { tables.agent_runs![0]!.authPolicy = closed; },
      "the access of its agent": () => { tables.agent_templates![0]!.agentAuthPolicy = closed; },
    };
    for (const [what, change] of Object.entries(changes)) {
      tables.agent_runs![0]!.authPolicy = null;
      expect({ what, ...(await lists("organization member")) }).toEqual({ what, ...everyList(true) });
      between.change = change;
      expect({ what, ...(await lists("organization member")) }).toEqual({ what, ...everyList(false) });
      expect({ what, ...(await lists("owner")) }).toEqual({ what, ...everyList(true) });
      between.change = () => {};
    }
    // The same for a co-owner who is removed in between.
    tables.agent_templates![0]!.agentAuthPolicy = closed;
    expect(await lists("co-owner")).toEqual(everyList(true));
    for (const [way, [name, input]] of Object.entries(LISTS)) {
      tables.run_co_owners = [{ runId: "run-1", userId: "co-owner", grantedBy: "owner", grantedAt: new Date(0) }];
      between.change = () => { tables.run_co_owners = []; };
      expect({ way, answer: JSON.stringify(await tool("co-owner", name, input)) }).not.toMatchObject({ answer: expect.stringContaining("run-1") });
      expect({ way, left: tables.run_co_owners.length }).toEqual({ way, left: 0 });
    }
  });

  it("a run that leaves a list while it is being read is not in the answer: another project, status or organization", async () => {
    vi.stubEnv("CINATRA_SEALED_ROOM_AGENT_RUNS", "true");
    try {
      const actor = {
        actorType: "human", source: "ui", userId: "owner", orgId: ORG, teamIds: [],
        projectGrants: [{ projectId: PROJECT, effectiveRole: "read", accessSource: "user" }],
      };
      const list = async (input: object) => {
        const request = { primitiveName: "agent_run_list", mode: "deterministic", input, actor };
        const page = (await createAgentBuilderPrimitiveHandlers().agent_run_list(request as never)) as Page;
        return { items: page.items.length, total: page.total };
      };
      const moves: [object, Row, Row][] = [
        [{ projectId: PROJECT }, { projectId: PROJECT }, { projectId: null }],
        [{ status: "completed" }, { status: "completed" }, { status: "running" }],
        [{}, { orgId: ORG }, { orgId: OTHER_ORG }],
      ];
      for (const [input, before, after] of moves) {
        between.change = () => {};
        Object.assign(tables.agent_runs![0]!, { projectId: null, status: "completed", orgId: ORG }, before);
        expect({ input, ...(await list(input)) }).toEqual({ input, items: 1, total: 1 });
        between.change = () => { Object.assign(tables.agent_runs![0]!, after); };
        expect({ input, ...(await list(input)) }).toEqual({ input, items: 0, total: 0 });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the agents page lists the runs of the caller's own organization, not of the oldest one", async () => {
    Object.assign(tables.agent_runs![0]!, { orgId: OTHER_ORG, runBy: "outsider" });
    tables.agent_templates![0]!.orgId = OTHER_ORG;
    expect(await tool("outsider", "agents_list", {})).toMatchObject([{ id: "run-1" }]);
    expect(await tool("outsider", "agents_list", {}, "organization member")).toMatchObject([{ id: "run-1" }]);
    expect(await tool("organization member", "agents_list", {})).toEqual([]);
  });

  it("a hidden newest run does not end a list of one run a page, and the total does not count it", async () => {
    moreRuns("own", "open");
    for (const input of [{}, { templateId: "tpl-1" }, { templateIds: ["tpl-1"] }]) {
      const page = (await tool("organization member", "agent_run_list", { ...input, limit: 1 })) as Page;
      expect(page).toMatchObject({ items: [{ id: "run-2" }], total: 1 });
      expect(page.nextCursor).toBeUndefined();
    }
  });

  it("the pages of a list, followed to the end, give each run the person may read exactly once", async () => {
    moreRuns("own", "open", "own", "own", "open", "open", "own", "open", "own");
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await tool("organization member", "agent_run_list", { limit: 1, ...(cursor ? { cursor } : {}) })) as Page;
      expect(page).toMatchObject({ items: [expect.anything()], total: 4 });
      seen.push(...page.items.map((run) => run.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor && seen.length < 20);
    expect(seen).toEqual(["run-2", "run-5", "run-6", "run-8"]);
  });
});

/** Each scope of a run: the access that gives it, and who may then read the run. */
const named = ["owner", "co-owner", "platform admin"];
const SCOPES: [string, string, string[]][] = [
  ["personal", "owner", named],
  ["team", `team:${TEAM}`, [...named, "teammate"]],
  ["project", `project:${PROJECT}`, [...named, "project member"]],
  ["organization", `org:${ORG}`, Object.keys(PEOPLE).filter((person) => person !== "outsider")],
  ["workspace", "workspace", Object.keys(PEOPLE).filter((person) => person !== "outsider")],
];

describe("the list of schedules shows a schedule to the people who may read its run (cinatra#7957)", () => {
  it.each(SCOPES)("%s: the people of the scope see it, nobody else does", async (_scope, access, readers) => {
    await save([access]);
    for (const person of Object.keys(PEOPLE)) {
      const page = (await tool(person, "agent_run_trigger_list", {})) as { items: { runId: string }[]; total: number };
      const sees = readers.includes(person);
      expect({ person, runs: page.items.map((item) => item.runId), total: page.total }).toEqual({ person, runs: sees ? ["run-1"] : [], total: sees ? 1 : 0 });
    }
  });

  it("an entry names the run, the agent, the time, the repetition, the time zone, the project and the state", async () => {
    Object.assign(tables.agent_runs![0]!, { projectId: PROJECT, status: "armed" });
    const page = (await tool("owner", "agent_run_trigger_list", {})) as { items: Row[] };
    expect(page.items).toEqual([{
      runId: "run-1", agent: { packageName: "@example/made-up-agent", name: "agent" }, triggerType: "recurring", scheduledAt: null,
      cronExpression: "0 9 * * *", timezone: "Europe/Berlin", nextRunAt: expect.any(String), projectId: PROJECT, state: "active",
    }]);
    const next = new Date(page.items[0]!.nextRunAt as string);
    expect(next.getTime()).toBeGreaterThan(Date.now());
    expect(next.getTime()).toBeLessThanOrEqual(Date.now() + 25 * HOUR);
    expect(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit" }).format(next)).toBe("09:00");
  });

  it("the state says whether the schedule will still start a run, and only an active one has a next time", async () => {
    const ahead = new Date(Date.now() + HOUR);
    const once = { triggerType: "scheduled", cronExpression: null, scheduledAt: ahead };
    const cases: [string, Row, string, string, string | null][] = [
      ["a one-time start that is ahead", once, "armed", "active", ahead.toISOString()],
      ["a one-time start that was missed", { ...once, scheduledAt: new Date(0) }, "armed", "active", null],
      ["a one-time start that came", { ...once, releasedAt: new Date() }, "running", "ended", null],
      ["a one-time start whose run was stopped before", once, "stopped", "ended", null],
      ["a one-time start that is switched off", { ...once, enabled: false }, "armed", "paused", null],
      ["a repetition that is switched off", { enabled: false }, "armed", "paused", null],
      ["a repetition that was cancelled", { enabled: false, stoppedAt: new Date() }, "armed", "ended", null],
      ["a repetition that cannot be read", { cronExpression: "never" }, "armed", "active", null],
    ];
    for (const [what, trigger, status, state, nextRunAt] of cases) {
      tables.agent_runs![0]!.status = status;
      tables.agent_run_triggers = [schedule("run-1", trigger)];
      expect({ what, page: await tool("owner", "agent_run_trigger_list", {}) }).toMatchObject({ what, page: { items: [{ state, nextRunAt }] } });
    }
    // The run that holds a repetition only gives the copies: its own end does not end the schedule.
    tables.agent_runs![0]!.status = "completed";
    tables.agent_run_triggers = [schedule("run-1")];
    expect(await tool("owner", "agent_run_trigger_list", {})).toMatchObject({ items: [{ state: "active", nextRunAt: expect.any(String) }] });
  });

  it("a schedule changed after its run was closed is not shown to a person who could read the run before", async () => {
    await save(["workspace"]);
    between.afterPage = () => {
      tables.agent_runs![0]!.authPolicy = JSON.stringify(policy(["owner"]));
      tables.agent_run_triggers = [schedule("run-1", { cronExpression: "30 6 * * 2" })];
    };
    // The page is one reading: what the schedule was while the person could read the run.
    expect(await tool("teammate", "agent_run_trigger_list", {})).toMatchObject({ items: [{ cronExpression: "0 9 * * *" }], total: 1 });
    expect(await tool("teammate", "agent_run_trigger_list", {})).toMatchObject({ items: [], total: 0 });
  });

  it("an entry gives only the time that counts: a one-time start has no repetition, a repetition no start", async () => {
    const both = { scheduledAt: new Date(Date.now() + HOUR), cronExpression: "0 9 * * *" };
    tables.agent_runs![0]!.status = "armed";
    tables.agent_run_triggers = [schedule("run-1", { ...both, triggerType: "scheduled" })];
    expect(await tool("owner", "agent_run_trigger_list", {})).toMatchObject({ items: [{ scheduledAt: both.scheduledAt.toISOString(), cronExpression: null }] });
    tables.agent_run_triggers = [schedule("run-1", { ...both, triggerType: "recurring" })];
    expect(await tool("owner", "agent_run_trigger_list", {})).toMatchObject({ items: [{ scheduledAt: null, cronExpression: "0 9 * * *" }] });
  });

  it("the pages, followed to the end, give each schedule the person may see exactly once", async () => {
    moreRuns("own", "open", "own", "open", "open");
    tables.agent_run_triggers = tables.agent_runs!.map((run) => schedule(run.id as string));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await tool("organization member", "agent_run_trigger_list", { limit: 1, ...(cursor ? { cursor } : {}) })) as { items: { runId: string }[]; total: number; nextCursor?: string };
      expect(page).toMatchObject({ items: [expect.anything()], total: 3 });
      seen.push(...page.items.map((item) => item.runId));
      cursor = page.nextCursor;
    } while (cursor && seen.length < 10);
    expect(seen).toEqual(["run-2", "run-4", "run-5"]);
  });
});

describe.each(["agent_run_trigger_get", "trigger_config_get"])("%s reads the schedule of one run by the same rule as the list (cinatra#7957)", (name) => {
  const whole = { runId: "run-1", triggerType: "recurring", cronExpression: "0 9 * * *", timezone: "Europe/Berlin", enabled: true };

  it.each(SCOPES)("%s: the people of the scope read it, nobody else does", async (_scope, access, readers) => {
    await save([access]);
    for (const person of Object.keys(PEOPLE)) {
      const answer = await tool(person, name, { runId: "run-1" });
      if (readers.includes(person)) expect({ person, answer }).toMatchObject({ person, answer: whole });
      else expect({ person, answer }).toEqual({ person, answer: { error: "forbidden" } });
    }
  });

  it("a call for a person has that person's teams, not those of who is signed in beside it", async () => {
    await save([`team:${TEAM}`]);
    expect(await tool("teammate", name, { runId: "run-1" }, "outsider")).toMatchObject(whole);
    expect(await tool("organization member", name, { runId: "run-1" }, "teammate")).toEqual({ error: "forbidden" });
  });

  it("a schedule changed after its run was closed is not shown to a person who could read the run before", async () => {
    await save(["workspace"]);
    const close = () => {
      tables.agent_runs![0]!.authPolicy = JSON.stringify(policy(["owner"]));
      tables.agent_run_triggers = [schedule("run-1", { cronExpression: "30 6 * * 2" })];
    };
    // Once between the two readings of the run, and once after the last one.
    between.change = close;
    expect(await tool("teammate", name, { runId: "run-1" })).toEqual({ error: "forbidden" });
    between.change = () => {};
    await save(["workspace"]);
    tables.agent_run_triggers = [schedule("run-1")];
    between.afterPage = close;
    expect(await tool("teammate", name, { runId: "run-1" })).toMatchObject(whole);
    expect(await tool("teammate", name, { runId: "run-1" })).toEqual({ error: "forbidden" });
  });

  it("the answer gives only the time that counts: a one-time start has no repetition, a repetition no start", async () => {
    const both = { scheduledAt: new Date(Date.now() + HOUR), cronExpression: "0 9 * * *" };
    tables.agent_run_triggers = [schedule("run-1", { ...both, triggerType: "scheduled" })];
    expect(await tool("owner", name, { runId: "run-1" })).toMatchObject({ scheduledAt: both.scheduledAt.toISOString(), cronExpression: null });
    tables.agent_run_triggers = [schedule("run-1", { ...both, triggerType: "recurring" })];
    expect(await tool("owner", name, { runId: "run-1" })).toMatchObject({ scheduledAt: null, cronExpression: "0 9 * * *" });
  });

  it("a run without a schedule, a run that is gone and a run that may not be read are three answers", async () => {
    await save([`team:${TEAM}`]);
    tables.agent_run_triggers = [];
    expect(await tool("teammate", name, { runId: "run-1" })).toBeNull();
    expect(await tool("organization member", name, { runId: "run-1" })).toEqual({ error: "forbidden" });
    tables.agent_runs = [];
    for (const person of ["teammate", "outsider"]) expect(await tool(person, name, { runId: "run-1" })).toEqual({ error: "run not found" });
  });

  it("a person who left the organization of their session is refused, and the refusal is recorded", async () => {
    await save(["workspace"]);
    signedIn.left = "teammate";
    vi.mocked(logAuditEvent).mockClear();
    expect(await tool("teammate", name, { runId: "run-1" })).toEqual({ error: "forbidden" });
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ decision: "denied", resourceId: "run-1" }));
    expect(await tool("teammate", "agent_run_trigger_list", {})).toEqual({ error: "Run access denied." });
  });
});

it("trigger_config_get hands on the limits of the call (cinatra#7957)", async () => {
  await save(["workspace"]);
  type Call = (input: unknown) => Promise<{ structuredContent: unknown }>;
  const calls = new Map<string, Call>();
  registerTriggerPrimitives({ registerTool: (name: string, _config: unknown, call: Call) => calls.set(name, call) } as never);
  const read = async (limits: object, userId = "teammate") => {
    signedIn.id = userId;
    return (await mcpRequestContextStorage.run({ userId, orgId: ORG, ...limits } as never, () => calls.get("trigger_config_get")!({ runId: "run-1" }))).structuredContent;
  };
  expect(await read({})).toMatchObject({ runId: "run-1", triggerType: "recurring" });
  tables.agent_runs![0]!.oboCeiling = JSON.stringify([{ tier: "organization", id: ORG }]);
  expect(await read({ oboCeiling: [{ tier: "organization", id: ORG }] })).toMatchObject({ runId: "run-1" });
  expect(await read({ oboCeiling: [{ tier: "organization", id: OTHER_ORG }] })).toEqual({ error: "forbidden" });
  // A caller recorded under another person's id is a member, whatever that person is.
  await save(["owner"]);
  expect(await read({ userIsCaller: true }, "platform admin")).toMatchObject({ runId: "run-1" });
  expect(await read({ userIsCaller: false }, "platform admin")).toEqual({ error: "forbidden" });
});

it("reads each organization's membership once across the list and its page", async () => {
  const { readReadableRuns } = await import("../../../packages/agents/src/readable-run-ids");
  const { resolveOrgRoleForUser } = await import("@/lib/auth-session");
  const read = vi.mocked(resolveOrgRoleForUser);
  moreRuns("open", "open", "open", "open");
  tables.agent_runs![2]!.orgId = OTHER_ORG;
  tables.agent_runs![3]!.orgId = OTHER_ORG;
  const actor = { actorType: "model", source: "mcp", userId: "organization member" } as const;
  for (let call = 0; call < 2; call++) {
    read.mockClear();
    const page = await readReadableRuns({}, { actor, roles: undefined, op: "read" }, { offset: 0 });
    expect(page.total).toBe(2);
    expect(page.items.map(item => item.id)).toEqual(["run-1", "run-2"]);
    expect(read.mock.calls).toEqual([[ORG, actor.userId], [OTHER_ORG, actor.userId]]);
  }
});
