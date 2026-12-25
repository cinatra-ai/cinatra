/**
 * cinatra#6457: the access a person sets decides who starts an agent and who answers a run,
 * whatever the agent declares.
 *
 * Real: the write the approval of an agent makes with the chosen access, the save action of the
 * Permissions screen of a run and of an agent, the hooks that hand each setting on, the agent
 * store, the run tools agent_run and agent_run_resume, the start gates, the creation of the run up
 * to its job, the answer to a question about a missing input up to its job, and the access
 * decision. Doubles: the database (a handle under the agent store that holds the rows and applies
 * the values a statement names, a driver that answers every other query with no row, the canonical
 * policy table and the memberships), the signed-in person, the job queue and the preflight of the
 * agent runtime. All people and agents are made up.
 *
 * Limit: the answered question is one about a missing input. A question the agent runtime itself
 * asks goes on through the runtime, which this test does not stand in for.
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
const { tables, signedIn, jobs } = vi.hoisted(() => {
  // The canonical store opens its own connection; the driver under it is a double.
  process.env.SUPABASE_DB_URL = "postgres://made-up.invalid/none";
  return {
    tables: { agent_runs: [], agent_templates: [] } as Record<string, Record<string, unknown>[]>,
    signedIn: { id: "" },
    jobs: [] as { runId: string }[],
  };
});

const teamsOf = (id: string) => PEOPLE[id]!.teams.map((t) => ({ id: t }));
const projectsOf = (id: string) => PEOPLE[id]!.projects.map((p) => ({ projectId: p, effectiveRole: "read" as const, accessSource: "user" }));
const roleIn = (org: string, id: string) => (PEOPLE[id]?.org === org ? PEOPLE[id]!.orgRole : undefined);

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("pg", () => {
  class Pool {
    on() {}
    listenerCount() { return 0; }
    async query() { return { rows: [], rowCount: 0 }; }
    async end() {}
  }
  return { Pool, default: { Pool } };
});
vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runPostgresQueriesSync: (input: { queries: unknown[] }) => input.queries.map(() => ({ rows: [], rowCount: 0 })),
}));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  betterAuthDb: { execute: async () => ({ rows: [{ organizationId: ORG }] }) },
  readTeamsForUser: async (id: string) => teamsOf(id),
  readProjectGrantsForUser: async (id: string) => projectsOf(id),
  readOrgsWithTeamsForUser: async (id: string) => [{ id: PEOPLE[id]!.org, teams: teamsOf(id) }],
  readUserIsPlatformAdmin: async () => false,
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
    resolveOrgRoleForUser: async (org: string, id: string) => roleIn(org, id),
    resolveActorGrantsForUserInOrg: async (id: string, org: string) =>
      roleIn(org, id)
        ? { orgRole: roleIn(org, id), teamIds: PEOPLE[id]!.teams, projectGrants: projectsOf(id) }
        : { teamIds: [], projectGrants: [] },
  };
});
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logAuditEvent: vi.fn(async () => undefined),
}));
vi.mock("../../../packages/agents/src/wayflow-preflight", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  preflightWayflowAgent: async () => ({ code: "OK" }),
}));
vi.mock("@/lib/background-jobs", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueueBackgroundJob: async (_name: unknown, data: { runId: string }) => {
    jobs.push({ runId: data.runId });
    return "job-1";
  },
}));
vi.mock("../../../packages/agents/src/db", async () => {
  const { getTableName, is, SQL } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const rowsOf = (table: unknown) => (tables[getTableName(table as never)] ??= []);
  const valuesOf = (statement: unknown) => new PgDialect().sqlToQuery(statement as never).params;
  const matching = (table: unknown, where: unknown) => {
    const params = where ? valuesOf(where) : [];
    return rowsOf(table).filter((r) => params.every((p) => Object.values(r).includes(p)));
  };
  // A column written by an expression is the JSON object it merges into the stored one.
  const written = (row: Row, patch: Row) => {
    for (const [column, value] of Object.entries(patch)) {
      row[column] = is(value, SQL)
        ? JSON.stringify({ ...JSON.parse(String(row[column])), ...JSON.parse(String(valuesOf(value).at(-1))) })
        : value;
    }
    return { ...row };
  };
  const answer = (read: () => Row[]) => {
    const step: Record<string, unknown> = { then: (ok: (v: Row[]) => unknown, no: (e: unknown) => unknown) => Promise.resolve().then(read).then(ok, no) };
    for (const more of ["limit", "offset", "orderBy", "returning", "onConflictDoNothing", "onConflictDoUpdate", "for"]) step[more] = () => step;
    return step;
  };
  const db = {
    select: () => ({ from: (t: unknown) => ({ where: (w: unknown) => answer(() => matching(t, w).map((r) => ({ ...r }))) }) }),
    insert: (t: unknown) => ({
      values: (row: Row) => {
        let inserted: Row | undefined;
        return answer(() => {
          if (!inserted) rowsOf(t).push((inserted = { createdAt: new Date(0), authPolicy: null, ...row }));
          return [{ ...inserted }];
        });
      },
    }),
    update: (t: unknown) => ({ set: (patch: Row) => ({ where: (w: unknown) => answer(() => matching(t, w).map((r) => written(r, patch))) }) }),
    // The guard of a write locks the organization and reads whether it is archived.
    execute: async () => ({ rows: [{ archivedAt: null, archiveEpoch: 0 }] }),
    transaction: async <R,>(work: (tx: unknown) => Promise<R>) => work(db),
  };
  return { db };
});

import { saveExtensionAccessPolicy } from "../../../packages/extensions/src/permissions-actions";
import { applyAgentApprovalAccess } from "../../../packages/agents/src/agent-approval-access";
import { AGENT_TEMPLATE_SCOPE_START_REFUSAL } from "../../../packages/agents/src/auth-policy";
import { createAgentBuilderPrimitiveHandlers } from "../../../packages/agents/src/mcp/handlers";

const TOPIC = '{"type":"object","properties":{"topic":{"type":"string"}}}';

/**
 * The agents, each with what its package may declare about the same two steps: nothing; other
 * agents to start and a step that asks a person; a required input with a default.
 */
const AGENTS = [
  { id: "tpl-plain", packageName: "@example/plain-agent", type: "leaf", approvalPolicy: '{"steps":[]}', inputSchema: TOPIC },
  { id: "tpl-steps", packageName: "@example/agent-with-steps", type: "orchestrator", approvalPolicy: '{"steps":[{"stepNumber":1,"requiresApproval":true}]}', inputSchema: TOPIC },
  { id: "tpl-input", packageName: "@example/agent-with-input", type: "leaf", approvalPolicy: '{"steps":[]}', inputSchema: '{"type":"object","properties":{"topic":{"type":"string","default":"x"}},"required":["topic"]}' },
];
const runOf = (agent: { id: string }) => `run-of-${agent.id}`;
const EVERYONE_IN_THE_ORGANIZATION = ["owner", "teammate", "project member", "organization admin", "organization member"];

/** The access a person can choose when approving an agent: what the agent stores then, and who can start it. */
const CHOICES: { target: { level: "organization" | "team" | "project"; id: string }; stored: string[]; starts: string[] }[] = [
  { target: { level: "team", id: TEAM }, stored: [`team:${TEAM}`], starts: ["owner", "teammate"] },
  { target: { level: "project", id: PROJECT }, stored: [`project:${PROJECT}`], starts: ["owner", "project member"] },
  { target: { level: "organization", id: ORG }, stored: ["workspace"], starts: EVERYONE_IN_THE_ORGANIZATION },
];

/** Each selection of a run's Permissions screen, with who may answer the run then. */
const SELECTIONS: { selection: string[]; answers: string[] }[] = [
  { selection: ["owner"], answers: ["owner"] },
  { selection: [`team:${TEAM}`], answers: ["owner", "teammate"] },
  { selection: [`project:${PROJECT}`], answers: ["owner", "project member"] },
  { selection: [`team:${TEAM}`, `project:${PROJECT}`], answers: ["owner", "teammate", "project member"] },
  // An admin of the organization reads the run; answering it stays with its owner.
  { selection: ["admin"], answers: ["owner"] },
  { selection: [`org:${ORG}`], answers: EVERYONE_IN_THE_ORGANIZATION },
  { selection: ["workspace"], answers: EVERYONE_IN_THE_ORGANIZATION },
];

const policy = (selection: string[]) => ({
  runListVisibility: selection, runDataVisibility: selection, runExecuteVisibility: selection, allowRunSharing: false,
});

function setOwnerOnly(templateId: string): void {
  tables.agent_templates!.find((t) => t.id === templateId)!.agentAuthPolicy = JSON.stringify(policy(["owner"]));
}

/** The access stored on the row of an agent or of a run. */
function storedAccess(table: "agent_templates" | "agent_runs", id: string): unknown {
  const row = tables[table]!.find((one) => one.id === id)!;
  return JSON.parse(String(row[table === "agent_runs" ? "authPolicy" : "agentAuthPolicy"]));
}

async function tool(name: "agent_run" | "agent_run_resume", input: Row): Promise<Row> {
  const handlers = createAgentBuilderPrimitiveHandlers() as unknown as Record<string, (request: unknown) => Promise<unknown>>;
  return (await handlers[name]!({
    primitiveName: name, mode: "deterministic", input,
    actor: { actorType: "human", source: "ui", userId: signedIn.id, orgId: PEOPLE[signedIn.id]!.org },
  })) as Row;
}

/** Who starts the agent: asked as each person in turn, a start being a run that is created and queued. */
async function whoStarts(templateId: string): Promise<string[]> {
  const who: string[] = [];
  for (const person of Object.keys(PEOPLE)) {
    signedIn.id = person;
    jobs.length = 0;
    const before = tables.agent_runs!.length;
    const answer = await tool("agent_run", { templateId, inputParams: JSON.stringify({ topic: "made up" }) });
    const created = tables.agent_runs!.slice(before);
    if (answer.error !== undefined) {
      // The start check of the agent's access, or the gate of the agent's own scope.
      expect(["Run access denied.", `Template not found: ${templateId}`, AGENT_TEMPLATE_SCOPE_START_REFUSAL]).toContain(answer.error);
      expect({ person, created, jobs }).toEqual({ person, created: [], jobs: [] });
      continue;
    }
    expect({ person, created: created.map((run) => [run.templateId, run.runBy]) }).toEqual({ person, created: [[templateId, person]] });
    expect(jobs).toEqual([{ runId: created[0]!.id }]);
    who.push(person);
  }
  return who;
}

/** The run of an agent waits for a missing input. */
function waiting(runId: string): void {
  Object.assign(tables.agent_runs!.find((run) => run.id === runId)!, { status: "pending_approval", inputParams: "{}" });
}

/** Who answers the waiting run: an answer being taken into its inputs, and the run queued again. */
async function whoAnswers(runId: string): Promise<string[]> {
  const who: string[] = [];
  for (const person of Object.keys(PEOPLE)) {
    signedIn.id = person;
    jobs.length = 0;
    waiting(runId);
    const answer = await tool("agent_run_resume", { runId, userResponse: JSON.stringify({ topic: `from ${person}` }) });
    const run = tables.agent_runs!.find((row) => row.id === runId)!;
    const after = { person, status: run.status, inputs: run.inputParams, jobs: [...jobs] };
    if (answer.error !== undefined) {
      expect(["Run access denied.", `Run not found: ${runId}`]).toContain(answer.error);
      expect(after).toEqual({ person, status: "pending_approval", inputs: "{}", jobs: [] });
      continue;
    }
    expect(after).toEqual({ person, status: "queued", inputs: JSON.stringify({ topic: `from ${person}` }), jobs: [{ runId }] });
    who.push(person);
  }
  return who;
}

beforeEach(() => {
  for (const name of Object.keys(tables)) delete tables[name];
  tables.agent_templates = AGENTS.map((agent) => ({
    ...agent, orgId: ORG, ownerLevel: "organization", ownerId: ORG, creatorId: "owner", name: agent.id, status: "published",
    compiledPlan: "[]", agentAuthPolicy: null, createdAt: new Date(0), updatedAt: new Date(0),
  }));
  tables.agent_runs = AGENTS.map((agent) => ({
    id: runOf(agent), templateId: agent.id, orgId: ORG, runBy: "owner", status: "pending_approval", inputParams: "{}",
    sourceType: "agent_builder", createdAt: new Date(0), authPolicy: null,
  }));
});

describe("the access a person sets (cinatra#6457)", () => {
  // red-first-pin: the access chosen at the approval of an agent decides who starts it
  it("the access chosen at the approval of an agent decides who starts it", async () => {
    for (const agent of AGENTS) {
      for (const { target, stored, starts } of CHOICES) {
        setOwnerOnly(agent.id);
        // Before the choice the agent is its creator's alone, so a choice that is lost cannot look like this one.
        expect({ agent: agent.id, target, starts: await whoStarts(agent.id) }).toEqual({ agent: agent.id, target, starts: ["owner"] });

        expect(await applyAgentApprovalAccess({ agentTemplateId: agent.id, target, userId: "owner" })).toBeNull();
        expect(storedAccess("agent_templates", agent.id)).toEqual(policy(stored));
        expect({ agent: agent.id, target, starts: await whoStarts(agent.id) }).toEqual({ agent: agent.id, target, starts });
      }
    }
  });

  // red-first-pin: each selection of a run's Permissions screen decides who answers the run
  it("each selection of a run's Permissions screen decides who answers the run", async () => {
    for (const agent of AGENTS) {
      // The agent is open to the whole workspace, so the screen may offer every selection for its runs.
      tables.agent_templates!.find((t) => t.id === agent.id)!.agentAuthPolicy = JSON.stringify(policy(["workspace"]));
      for (const { selection, answers } of SELECTIONS) {
        // Start from an access that lets other people answer, so a save that is lost cannot look like this one:
        // the whole organization where the selection leaves the answer to the owner, the owner alone otherwise.
        const ownerAnswersAlone = answers.length === 1;
        const before = ownerAnswersAlone ? [`org:${ORG}`] : ["owner"];
        const people = ownerAnswersAlone ? EVERYONE_IN_THE_ORGANIZATION : ["owner"];
        tables.agent_runs!.find((run) => run.id === runOf(agent))!.authPolicy = JSON.stringify(policy(before));
        expect({ agent: agent.id, selection, before, answers: await whoAnswers(runOf(agent)) }).toEqual({ agent: agent.id, selection, before, answers: people });

        signedIn.id = "owner";
        expect(await saveExtensionAccessPolicy("agent_run", runOf(agent), policy(selection) as never)).toEqual({ ok: true });
        // Two selections can give the same people, so the stored selection is read as well.
        expect(storedAccess("agent_runs", runOf(agent))).toEqual(policy(selection));
        expect({ agent: agent.id, selection, answers: await whoAnswers(runOf(agent)) }).toEqual({ agent: agent.id, selection, answers });
      }
    }
  });

  // red-first-pin: a run with no setting of its own is answered by the access its agent has
  it("a run with no setting of its own is answered by the access its agent has", async () => {
    for (const agent of AGENTS) {
      for (const { target, stored, starts } of CHOICES) {
        setOwnerOnly(agent.id);
        expect({ agent: agent.id, target, answers: await whoAnswers(runOf(agent)) }).toEqual({ agent: agent.id, target, answers: ["owner"] });

        expect(await applyAgentApprovalAccess({ agentTemplateId: agent.id, target, userId: "owner" })).toBeNull();
        expect(storedAccess("agent_templates", agent.id)).toEqual(policy(stored));
        // The people who may start the agent are the ones who may answer the owner's run of it.
        expect({ agent: agent.id, target, answers: await whoAnswers(runOf(agent)) }).toEqual({ agent: agent.id, target, answers: starts });
      }
      // Set on the agent's own Permissions screen: an admin of the organization reads the run, answering stays with its owner.
      // The last choice above left the agent open to the whole organization, so a lost save would show.
      expect(storedAccess("agent_templates", agent.id)).toEqual(policy(["workspace"]));
      signedIn.id = "owner";
      expect(await saveExtensionAccessPolicy("agent_template", agent.id, policy(["admin"]) as never)).toEqual({ ok: true });
      expect(storedAccess("agent_templates", agent.id)).toEqual(policy(["admin"]));
      expect({ agent: agent.id, answers: await whoAnswers(runOf(agent)) }).toEqual({ agent: agent.id, answers: ["owner"] });
    }
  });
});
