/**
 * cinatra#6964: a person sets the access of a run on its Permissions screen. A list of runs then
 * gives the run only to the people that access names, whichever way the list is asked for, and
 * moving the run follows the same access. An answer never carries the inputs of a hidden run.
 *
 * Real: the screen's save action, the agent store, the run tools and the access decision. Doubles:
 * the database handle under the agent store, the canonical policy table, the memberships and the
 * signed-in person. All people and agents are made up.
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
  outsider: { org: OTHER_ORG, orgRole: "member", teams: [], projects: [] },
};

type Row = Record<string, unknown>;
const { tables, signedIn } = vi.hoisted(() => ({
  tables: { agent_runs: [], agent_templates: [], run_co_owners: [] } as Record<string, Record<string, unknown>[]>,
  signedIn: { id: "" },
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
  readTeamsForUser: async (id: string) => PEOPLE[id]!.teams.map((t) => ({ id: t })),
  readProjectGrantsForUser: async (id: string) => PEOPLE[id]!.projects.map((p) => ({ projectId: p, effectiveRole: "read", accessSource: "user" })),
}));
vi.mock("@/lib/auth-session", async (importOriginal) => {
  const session = async () => ({ user: { id: signedIn.id, role: "user" }, session: { activeOrganizationId: PEOPLE[signedIn.id]!.org } });
  return {
    ...(await importOriginal<object>()),
    getAuthSession: session,
    requireAuthSession: session,
    getActorContext: async () => ({ principalType: "HumanUser", principalId: signedIn.id, platformRole: "member", organizationId: PEOPLE[signedIn.id]!.org }),
    isPlatformAdmin: () => false,
    resolveOrgRoleForSession: async () => PEOPLE[signedIn.id]!.orgRole,
    resolveOrgRoleForUser: async (_org: string, id: string) => PEOPLE[id]!.orgRole,
  };
});
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logAuditEvent: vi.fn(async () => undefined),
}));
vi.mock("../../../packages/agents/src/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const matching = (table: unknown, where: unknown) => {
    if (where === undefined) return tables[getTableName(table as never)] ?? [];
    const { params } = new PgDialect().sqlToQuery(where as never);
    return (tables[getTableName(table as never)] ?? []).filter((r) => params.every((p) => Object.values(r).includes(p)));
  };
  const answer = (read: () => Row[]) => {
    const step: Record<string, unknown> = { then: (ok: (v: Row[]) => unknown, no: (e: unknown) => unknown) => Promise.resolve().then(read).then(ok, no) };
    for (const more of ["limit", "offset", "orderBy", "returning"]) step[more] = () => step;
    return step;
  };
  return {
    db: {
      select: () => ({ from: (t: unknown) => ({ where: (w: unknown) => answer(() => matching(t, w).map((r) => ({ ...r }))) }) }),
      update: (t: unknown) => ({ set: (patch: Row) => ({ where: (w: unknown) => answer(() => matching(t, w).map((r) => Object.assign(r, patch))) }) }),
    },
  };
});

import { saveExtensionAccessPolicy } from "../../../packages/extensions/src/permissions-actions";
import { createAgentBuilderPrimitiveHandlers, createAgentsPrimitiveHandlers } from "../../../packages/agents/src/mcp/handlers";

/** What the screen sends: one selection for finding, reading and running, sharing as it was. */
const policy = (selection: string[]) => ({
  runListVisibility: selection, runDataVisibility: selection, runExecuteVisibility: selection, allowRunSharing: false,
});
const SECRET = "an input nobody else may see";

async function save(selection: string[]): Promise<void> {
  signedIn.id = "owner";
  expect(await saveExtensionAccessPolicy("agent_run", "run-1", policy(selection) as never)).toEqual({ ok: true });
}

/** One call of a tool by a person. */
async function tool(person: string, name: string, input: object): Promise<unknown> {
  signedIn.id = person;
  const handlers = { ...createAgentsPrimitiveHandlers(), ...createAgentBuilderPrimitiveHandlers() } as unknown as Record<string, (request: unknown) => Promise<unknown>>;
  return handlers[name]!({ primitiveName: name, mode: "deterministic", input, actor: { actorType: "human", source: "ui", userId: person} });
}

/** Every way to ask for a list of runs. */
const LISTS: Record<string, [string, object]> = {
  "of one agent": ["agent_run_list", { templateId: "tpl-1" }],
  "of some agents": ["agent_run_list", { templateIds: ["tpl-1"] }],
  "of all agents": ["agent_run_list", {}],
  "of the agents page": ["agents_list", {}],
};

/** What a person gets from each list: whether the run is in it, its total, and whether its input is in the answer. */
async function lists(person: string): Promise<Record<string, { listed: boolean; total: number; input: boolean }>> {
  const out: Record<string, { listed: boolean; total: number; input: boolean }> = {};
  for (const [way, [name, input]] of Object.entries(LISTS)) {
    const answer = (await tool(person, name, input)) as { id: string }[] | { items: { id: string }[]; total: number };
    const items: { id: string }[] = Array.isArray(answer) ? answer : answer.items;
    out[way] = { listed: items.some((run) => run.id === "run-1"), total: Array.isArray(answer) ? items.length : answer.total, input: JSON.stringify(answer).includes(SECRET) };
  }
  return out;
}
const everyList = (listed: boolean) => Object.fromEntries(Object.keys(LISTS).map((way) => [
  way, { listed, total: listed ? 1 : 0, input: listed && way !== "of the agents page" },
]));

beforeEach(() => {
  tables.agent_templates = [{
    id: "tpl-1", packageName: "@example/made-up-agent", orgId: ORG, name: "agent", status: "published", type: "leaf", compiledPlan: "[]",
    inputSchema: "{}", approvalPolicy: '{"steps":[]}', agentAuthPolicy: JSON.stringify(policy(["workspace"])), createdAt: new Date(0), updatedAt: new Date(0),
  }];
  tables.agent_runs = [{
    id: "run-1", templateId: "tpl-1", orgId: ORG, runBy: "owner", status: "completed", inputParams: JSON.stringify({ note: SECRET }),
    sourceType: "agent_builder", createdAt: new Date(0), authPolicy: null, projectId: null,
  }];
  tables.run_co_owners = [{ runId: "run-1", userId: "co-owner", grantedBy: "owner", grantedAt: new Date(0) }];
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
});
