/**
 * cinatra#6457: the access a person sets on a run's Permissions screen decides who can read that
 * run, who sees it in the list of all runs, and who can stop it, whatever its agent declares.
 *
 * Real: the screen's save action with its containment check, the hook that hands the policy to the
 * run, the agent store, the run tools and the access decision. Doubles: the database handle under
 * the agent store (it holds the rows and applies the values a statement names), the canonical
 * policy table, the memberships and the signed-in person. All people and agents are made up.
 *
 * Limit: the runs have ended. The stop tool decides the access before it looks at the state of the
 * run, so the test shows who may stop a run, not that a run that is still going stops.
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
  "organization member": { org: ORG, orgRole: "member", teams: [], projects: [] },
  outsider: { org: OTHER_ORG, orgRole: "member", teams: [], projects: [] },
};

type Row = Record<string, unknown>;
const { tables, signedIn } = vi.hoisted(() => ({
  tables: { agent_runs: [], agent_templates: [] } as Record<string, Record<string, unknown>[]>,
  signedIn: { id: "" },
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The save writes the canonical policy and the run's own column in one transaction (cinatra#6973).
vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runPostgresQueriesSync: (input: { queries: { text: string; values?: unknown[] }[] }) =>
    input.queries.map(({ text, values = [] }) => {
      if (/UPDATE "[^"]+"\."agent_runs"\s+SET "auth_policy" = \$2\s+WHERE id = \$1/.test(text)) {
        for (const run of tables.agent_runs) if (run.id === values[0]) run.authPolicy = values[1];
      }
      return { rows: [], rowCount: 0 };
    }),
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
    resolveActorGrantsForUserInOrg: async (id: string) => ({
      teamIds: PEOPLE[id]!.teams, orgRole: PEOPLE[id]!.orgRole,
      projectGrants: PEOPLE[id]!.projects.map((p) => ({ projectId: p, effectiveRole: "read", accessSource: "user" })),
    }),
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
    const { params } = new PgDialect().sqlToQuery(where as never);
    return (tables[getTableName(table as never)] ?? []).filter((r) => params.every((p) => Object.values(r).includes(p)));
  };
  const answer = (read: () => Row[]) => {
    const step: Record<string, unknown> = { then: (ok: (v: Row[]) => unknown, no: (e: unknown) => unknown) => Promise.resolve().then(read).then(ok, no) };
    for (const more of ["limit", "offset", "orderBy", "returning"]) step[more] = () => step;
    return step;
  };
  // A list reads each run with its agent's access, and then the whole runs of its page.
  const agentAccess = (r: Row) => tables.agent_templates!.find((agent) => agent.id === r.templateId)?.agentAuthPolicy ?? null;
  return {
    db: {
      select: () => ({ from: (t: unknown) => ({
        where: (w: unknown) => answer(() => matching(t, w).map((r) => ({ ...r }))),
        leftJoin: () => ({
          where: (w: unknown) => answer(() => matching(t, w).map((r) => ({ ...r, agentAuthPolicy: agentAccess(r) }))),
          leftJoin: () => ({
            where: (w: unknown) => answer(() => (tables.agent_runs ?? []).map((r) => ({ run: { ...r }, agentAuthPolicy: agentAccess(r), coOwner: null }))),
          }),
        }),
      }) }),
      update: (t: unknown) => ({ set: (patch: Row) => ({ where: (w: unknown) => answer(() => matching(t, w).map((r) => Object.assign(r, patch))) }) }),
    },
  };
});

import { saveExtensionAccessPolicy } from "../../../packages/extensions/src/permissions-actions";
import { createAgentBuilderPrimitiveHandlers } from "../../../packages/agents/src/mcp/handlers";

/** What the screen sends: one selection for finding, reading and running, sharing as it was. */
const policy = (selection: string[]) => ({
  runListVisibility: selection, runDataVisibility: selection, runExecuteVisibility: selection, allowRunSharing: false,
});

/** The agents: one that declares nothing, and one that starts other agents and has an approval step. */
const AGENTS = [
  { id: "tpl-plain", packageName: "@example/plain-agent", type: "leaf", approvalPolicy: '{"steps":[]}' },
  { id: "tpl-steps", packageName: "@example/agent-with-steps", type: "orchestrator", approvalPolicy: '{"steps":[{"stepNumber":1,"requiresApproval":true}]}' },
];
const runOf = (agent: { id: string }) => `run-of-${agent.id}`;

const EVERYONE_IN_THE_ORGANIZATION = ["owner", "teammate", "project member", "organization admin", "organization member"];
/** Each selection the screen offers, with who can read and find the run then, and who can stop it. */
const SELECTIONS: { selection: string[]; read: string[]; stop: string[] }[] = [
  { selection: ["owner"], read: ["owner"], stop: ["owner"] },
  { selection: [`team:${TEAM}`], read: ["owner", "teammate"], stop: ["owner", "teammate"] },
  { selection: [`project:${PROJECT}`], read: ["owner", "project member"], stop: ["owner", "project member"] },
  { selection: [`team:${TEAM}`, `project:${PROJECT}`], read: ["owner", "teammate", "project member"], stop: ["owner", "teammate", "project member"] },
  // An admin of the organization reads the run; running and stopping it stays with its owner.
  { selection: ["admin"], read: ["owner", "organization admin"], stop: ["owner"] },
  { selection: [`org:${ORG}`], read: EVERYONE_IN_THE_ORGANIZATION, stop: EVERYONE_IN_THE_ORGANIZATION },
  { selection: ["workspace"], read: EVERYONE_IN_THE_ORGANIZATION, stop: EVERYONE_IN_THE_ORGANIZATION },
];

async function save(runId: string, selection: string[]): Promise<void> {
  signedIn.id = "owner";
  expect(await saveExtensionAccessPolicy("agent_run", runId, policy(selection) as never)).toEqual({ ok: true });
}

/** One call of a run tool by the signed-in person; a refusal is the answer null, any other error fails the test. */
async function tool(name: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const handlers = createAgentBuilderPrimitiveHandlers() as unknown as Record<string, (request: unknown) => Promise<unknown>>;
  const answer = (await handlers[name]!({
    primitiveName: name, mode: "deterministic", input,
    actor: {
      actorType: "human", source: "ui", userId: signedIn.id,
      orgWriteAuthority: { orgId: PEOPLE[signedIn.id]!.org, can: () => true },
    },
  })) as Record<string, unknown>;
  if (answer.error === undefined) return answer;
  expect(["Run access denied.", `Run not found: ${String(input.runId)}`]).toContain(answer.error);
  return null;
}

const ROADS = {
  reads: async (runId: string) => (await tool("agent_run_get", { runId }))?.id === runId,
  finds: async (runId: string) => ((await tool("agent_run_list", {}))?.items as { id: string }[]).some((run) => run.id === runId),
  stops: async (runId: string) => (await tool("agent_run_stop", { runId }))?.runId === runId,
};

/** Who gets through on each road, asked as each person in turn. */
async function whoCan(runId: string): Promise<Record<keyof typeof ROADS, string[]>> {
  const answer = { reads: [], finds: [], stops: [] } as Record<keyof typeof ROADS, string[]>;
  for (const person of Object.keys(PEOPLE)) {
    signedIn.id = person;
    for (const road of Object.keys(ROADS) as (keyof typeof ROADS)[]) {
      if (await ROADS[road](runId)) answer[road].push(person);
    }
  }
  return answer;
}

beforeEach(() => {
  // The agents are open to the whole workspace, so the screen may offer every selection for their runs.
  tables.agent_templates = AGENTS.map((agent) => ({
    ...agent, orgId: ORG, name: agent.id, status: "published", compiledPlan: "[]", inputSchema: "{}",
    agentAuthPolicy: JSON.stringify(policy(["workspace"])), createdAt: new Date(0), updatedAt: new Date(0),
  }));
  tables.agent_runs = AGENTS.map((agent) => ({
    id: runOf(agent), templateId: agent.id, orgId: ORG, runBy: "owner", status: "completed", inputParams: "{}",
    sourceType: "agent_builder", createdAt: new Date(0), authPolicy: null,
  }));
});

describe("the access a person sets on a run (cinatra#6457)", () => {
  // red-first-pin: each selection of the screen decides who reads, finds and stops the run, for each agent
  it("each selection of the screen decides who reads, finds and stops the run, for each agent", async () => {
    for (const agent of AGENTS) {
      for (const { selection, read, stop } of SELECTIONS) {
        // Start from an access with other people, so a save that is lost cannot look like this one.
        const before = selection[0] === "owner" ? [`org:${ORG}`] : ["owner"];
        const people = selection[0] === "owner" ? EVERYONE_IN_THE_ORGANIZATION : ["owner"];
        tables.agent_runs.find((run) => run.id === runOf(agent))!.authPolicy = JSON.stringify(policy(before));
        const start = await whoCan(runOf(agent));
        expect({ agent: agent.id, selection, before, ...start }).toEqual({
          agent: agent.id, selection, before, reads: people, finds: people, stops: people,
        });
        // "admin" lets nobody else stop the run; reading and finding it show that save.
        expect(start).not.toEqual({ reads: read, finds: read, stops: stop });

        await save(runOf(agent), selection);
        expect({ agent: agent.id, selection, ...(await whoCan(runOf(agent))) }).toEqual({
          agent: agent.id, selection, reads: read, finds: read, stops: stop,
        });
      }
    }
  });

  // red-first-pin: the setting of one run leaves the run of another agent as it was
  it("the setting of one run leaves the run of another agent as it was", async () => {
    const [set, other] = AGENTS as [(typeof AGENTS)[0], (typeof AGENTS)[0]];
    await save(runOf(set), ["owner"]);
    expect(await whoCan(runOf(set))).toEqual({ reads: ["owner"], finds: ["owner"], stops: ["owner"] });
    // Nothing was set there, so the access its agent has counts.
    expect(await whoCan(runOf(other))).toEqual({
      reads: EVERYONE_IN_THE_ORGANIZATION, finds: EVERYONE_IN_THE_ORGANIZATION, stops: EVERYONE_IN_THE_ORGANIZATION,
    });
  });
});
