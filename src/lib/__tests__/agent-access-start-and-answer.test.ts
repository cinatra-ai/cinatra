/**
 * cinatra#6457: the access a person sets on an agent that works alone decides who starts it and
 * who answers its run. An agent that starts other agents is not covered.
 *
 * Real: the write the approval of an agent makes with the chosen access, the save action of the
 * Permissions screen of a run and of an agent, the hooks that hand each setting on, the agent
 * store, the run tools agent_run and agent_run_resume, the start gates, the creation of the run up
 * to its job, the worker of that job up to its question about a missing input (it reads the inputs
 * of the agent through the input schema resolver), the answer to it up to its job, and the access
 * decision. Doubles: the database (a handle under the agent store that holds the rows and applies
 * the values a statement names, the canonical policy table that records each write, the save that
 * writes the row of the agent or of the run together with it, a driver that answers every other
 * query with no row, and the memberships), the signed-in person, the job queue,
 * the event log of a run and the preflight of the agent runtime. All people and the agent are made up.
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
const { tables, signedIn, jobs, canonicalWrites, events } = vi.hoisted(() => {
  // Run policies still use the synchronous Postgres helper.
  process.env.SUPABASE_DB_URL = "postgres://made-up.invalid/none";
  return {
    tables: { agent_runs: [], agent_templates: [] } as Record<string, Record<string, unknown>[]>,
    signedIn: { id: "" },
    jobs: [] as { name: unknown; data: unknown }[],
    canonicalWrites: [] as { kind: string; id: string; policy: unknown }[],
    events: [] as { runId: string; event: Record<string, unknown> }[],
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
  // A write of the canonical policy table is recorded, and the policy a save writes to the run
  // is written there. Like the database, it refuses a row that is gone and a
  // hand-over of a policy that is no longer the stored one. Every other read finds no row.
  runPostgresQueriesSync: (input: { queries: { text: string; values?: unknown[] }[] }) =>
    input.queries.map(({ text, values }) => {
      if (/^\s*INSERT INTO .*"extension_access_policy"/.test(text)) {
        canonicalWrites.push({ kind: String(values![0]), id: String(values![1]), policy: JSON.parse(String(values![2])) });
      }
      if (text.includes("the_access_was_changed_since")) {
        const [kind, id, policy] = values!;
        const stored = canonicalWrites.filter((one) => one.kind === kind && one.id === id).at(-1);
        if (JSON.stringify(stored?.policy) !== policy) throw new Error("the stored policy is another one");
      }
      if (text.includes("FOR UPDATE") && text.includes('"agent_runs"')) {
        if (!tables.agent_runs!.some((row) => row.id === values![0])) throw new Error("the row is gone");
      }
      if (/UPDATE "[^"]+"\."agent_runs"\s+SET "auth_policy" = \$2/.test(text)) {
        const row = tables.agent_runs!.find((one) => one.id === values![0]);
        if (!row) throw new Error("the row is gone");
        row.authPolicy = values![1];
      }
      return { rows: [], rowCount: 0 };
    }),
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
  enqueueBackgroundJob: async (name: unknown, data: unknown) => {
    jobs.push({ name, data });
    return "job-1";
  },
}));
// The event log of a run: what the worker publishes is kept, and the question it asks is read back.
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  publishAgUiEvent: async (runId: string, event: Record<string, unknown>) => void events.push({ runId, event }),
  publishA2UiEvent: async () => undefined,
  readLatestAgUiInterrupt: async (runId: string) =>
    events.filter((one) => one.runId === runId && one.event.type === "INTERRUPT").at(-1)?.event ?? null,
}));
vi.mock("../../../packages/agents/src/db", async () => {
  const { getTableName, is, SQL } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const rowsOf = (table: unknown) => (tables[getTableName(table as never)] ??= []);
  const queryOf = (statement: unknown) => new PgDialect().sqlToQuery(statement as never);
  const valuesOf = (statement: unknown) => queryOf(statement).params;
  const matching = (table: unknown, where: unknown) => {
    const params = where ? valuesOf(where) : [];
    return rowsOf(table).filter((r) => params.every((p) => Object.values(r).includes(p)));
  };
  // A column written by an expression with a JSON text is that object merged into the stored one; any other expression
  // (a time the database computes) is a value this double does not hold.
  const written = (row: Row, patch: Row) => {
    for (const [column, value] of Object.entries(patch)) {
      if (!is(value, SQL)) {
        row[column] = value;
        continue;
      }
      const merged = valuesOf(value).at(-1);
      if (typeof merged === "string") row[column] = JSON.stringify({ ...JSON.parse(String(row[column])), ...JSON.parse(merged) });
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
    execute: async (statement: unknown) => {
      const { sql, params } = queryOf(statement);
      // The template upsert binds the id and policy, with the kind in the SQL.
      if (/^\s*INSERT INTO .*\.extension_access_policy\b/.test(sql) && /VALUES\s*\('agent_template',/.test(sql)) {
        canonicalWrites.push({ kind: "agent_template", id: String(params[0]), policy: JSON.parse(String(params[1])) });
        return { rows: [], rowCount: 1 };
      }
      // The guard of a write locks the organization and reads whether it is archived.
      return { rows: [{ archivedAt: null, archiveEpoch: 0 }] };
    },
    transaction: async <R,>(work: (tx: unknown) => Promise<R>) => work(db),
  };
  return { db };
});

import { BACKGROUND_JOB_NAMES } from "@/lib/background-jobs";

import { saveExtensionAccessPolicy } from "../../../packages/extensions/src/permissions-actions";
import { applyAgentApprovalAccess } from "../../../packages/agents/src/agent-approval-access";
import { AGENT_TEMPLATE_SCOPE_START_REFUSAL } from "../../../packages/agents/src/auth-policy";
import { runAgentBuilderExecutionJob } from "../../../packages/agents/src/execution";
import { createAgentBuilderPrimitiveHandlers } from "../../../packages/agents/src/mcp/handlers";

/** The agent works alone and declares one input it needs: a run started without it asks for it. */
const AGENT = {
  id: "tpl-agent", packageName: "@example/agent-with-input", type: "leaf", approvalPolicy: '{"steps":[]}',
  inputSchema: '{"type":"object","properties":{"topic":{"type":"string"}},"required":["topic"]}',
};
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

function setAgentAccess(selection: string[]): void {
  tables.agent_templates![0]!.agentAuthPolicy = JSON.stringify(policy(selection));
}

const rowOfRun = (runId: string) => tables.agent_runs!.find((run) => run.id === runId)!;

/**
 * What one save left behind, each on its own: the write of the canonical policy, and the copy on
 * the row of the agent or of the run, which is what a start and an answer are checked against.
 */
function expectSaved(kind: "agent_template" | "agent_run", id: string, selection: string[]): void {
  expect(canonicalWrites).toEqual([{ kind, id, policy: policy(selection) }]);
  const row = tables[kind === "agent_run" ? "agent_runs" : "agent_templates"]!.find((one) => one.id === id)!;
  expect(JSON.parse(String(row[kind === "agent_run" ? "authPolicy" : "agentAuthPolicy"]))).toEqual(policy(selection));
}

/** The write an approval makes with the chosen access. */
async function approve(agentTemplateId: string, target: (typeof CHOICES)[number]["target"]): Promise<void> {
  canonicalWrites.length = 0;
  expect(await applyAgentApprovalAccess({ agentTemplateId, target, userId: "owner" })).toBeNull();
}

/** The save of the Permissions screen of an agent or of a run, by its owner. */
async function save(kind: "agent_template" | "agent_run", id: string, selection: string[]): Promise<void> {
  signedIn.id = "owner";
  canonicalWrites.length = 0;
  expect(await saveExtensionAccessPolicy(kind, id, policy(selection) as never)).toEqual({ ok: true });
}

async function tool(name: "agent_run" | "agent_run_resume", input: Row): Promise<Row> {
  const handlers = createAgentBuilderPrimitiveHandlers() as unknown as Record<string, (request: unknown) => Promise<unknown>>;
  return (await handlers[name]!({
    primitiveName: name, mode: "deterministic", input,
    actor: { actorType: "human", source: "ui", userId: signedIn.id, orgId: PEOPLE[signedIn.id]!.org },
  })) as Row;
}

/** Who starts the agent: asked as each person in turn, a start being a run that is created and queued. */
async function whoStarts(): Promise<string[]> {
  const templateId = AGENT.id;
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
    expect(jobs).toEqual([{ name: BACKGROUND_JOB_NAMES.AGENT_BUILDER_EXECUTION, data: { runId: created[0]!.id } }]);
    who.push(person);
  }
  return who;
}

/**
 * A run its owner starts without the input the agent needs. The worker takes the job of the start,
 * asks for the input and leaves the run waiting.
 */
async function waitingRun(): Promise<string> {
  signedIn.id = "owner";
  jobs.length = 0;
  expect((await tool("agent_run", { templateId: AGENT.id, inputParams: "{}" })).error).toBeUndefined();
  const { runId } = jobs[0]!.data as { runId: string };
  await runAgentBuilderExecutionJob({ runId }, "job-of-the-start");
  expect(rowOfRun(runId)).toMatchObject({ status: "pending_approval", inputParams: "{}", authPolicy: null });
  expect(events.filter((one) => one.runId === runId && one.event.type === "INTERRUPT").map((one) => one.event.fieldName)).toEqual(["topic"]);
  return runId;
}

/** Who answers the waiting run: an answer being taken into its inputs, and the run queued again. */
async function whoAnswers(runId: string): Promise<string[]> {
  const who: string[] = [];
  const run = rowOfRun(runId);
  // The run as it waits now: each person meets it in this state.
  const asItWaits = { ...run };
  expect(asItWaits.status).toBe("pending_approval");
  for (const person of Object.keys(PEOPLE)) {
    signedIn.id = person;
    jobs.length = 0;
    const answer = await tool("agent_run_resume", { runId, userResponse: JSON.stringify({ topic: `from ${person}` }) });
    const after = { person, status: run.status, inputs: run.inputParams, jobs: [...jobs] };
    if (answer.error !== undefined) {
      expect(["Run access denied.", `Run not found: ${runId}`]).toContain(answer.error);
      expect(after).toEqual({ person, status: "pending_approval", inputs: "{}", jobs: [] });
      continue;
    }
    const resumed = { name: BACKGROUND_JOB_NAMES.AGENT_BUILDER_EXECUTION, data: { runId, resumedFromSetup: true } };
    expect(after).toEqual({ person, status: "queued", inputs: JSON.stringify({ topic: `from ${person}` }), jobs: [resumed] });
    who.push(person);
    Object.assign(run, asItWaits);
  }
  return who;
}

beforeEach(() => {
  for (const name of Object.keys(tables)) delete tables[name];
  events.length = 0;
  tables.agent_templates = [{
    ...AGENT, orgId: ORG, ownerLevel: "organization", ownerId: ORG, creatorId: "owner", name: AGENT.id, status: "published",
    compiledPlan: "[]", agentAuthPolicy: null, createdAt: new Date(0), updatedAt: new Date(0),
  }];
  tables.agent_runs = [];
});

describe("the access a person sets (cinatra#6457)", () => {
  // red-first-pin: the access chosen at the approval of an agent decides who starts it
  it("the access chosen at the approval of an agent decides who starts it", async () => {
    for (const { target, stored, starts } of CHOICES) {
      setAgentAccess(["owner"]);
      // Before the choice the agent is its creator's alone, so a choice that is lost cannot look like this one.
      expect({ target, starts: await whoStarts() }).toEqual({ target, starts: ["owner"] });

      await approve(AGENT.id, target);
      expectSaved("agent_template", AGENT.id, stored);
      expect({ target, starts: await whoStarts() }).toEqual({ target, starts });
    }
  });

  // red-first-pin: each selection of a run's Permissions screen decides who answers the run
  it("each selection of a run's Permissions screen decides who answers the run", async () => {
    // The agent is open to the whole workspace, so the screen may offer every selection for its runs.
    setAgentAccess(["workspace"]);
    const runId = await waitingRun();
    for (const { selection, answers } of SELECTIONS) {
      // Start from an access that lets other people answer, so a save that is lost cannot look like this one:
      // the whole organization where the selection leaves the answer to the owner, the owner alone otherwise.
      const ownerAnswersAlone = answers.length === 1;
      const before = ownerAnswersAlone ? [`org:${ORG}`] : ["owner"];
      const people = ownerAnswersAlone ? EVERYONE_IN_THE_ORGANIZATION : ["owner"];
      rowOfRun(runId).authPolicy = JSON.stringify(policy(before));
      expect({ selection, before, answers: await whoAnswers(runId) }).toEqual({ selection, before, answers: people });

      await save("agent_run", runId, selection);
      // Two selections can give the same people, so what was saved is read as well.
      expectSaved("agent_run", runId, selection);
      expect({ selection, answers: await whoAnswers(runId) }).toEqual({ selection, answers });
    }
  });

  // red-first-pin: a run with no setting of its own is answered by the access its agent has
  it("a run with no setting of its own is answered by the access its agent has", async () => {
    setAgentAccess(["owner"]);
    const runId = await waitingRun();
    for (const { target, stored, starts } of CHOICES) {
      setAgentAccess(["owner"]);
      expect({ target, answers: await whoAnswers(runId) }).toEqual({ target, answers: ["owner"] });

      await approve(AGENT.id, target);
      expectSaved("agent_template", AGENT.id, stored);
      // The people who may start the agent are the ones who may answer the owner's run of it.
      expect({ target, answers: await whoAnswers(runId) }).toEqual({ target, answers: starts });
    }
    // Set on the agent's own Permissions screen: an admin of the organization reads the run, answering stays with its owner.
    // The last choice above left the agent open to the whole organization, so a lost save would show.
    await save("agent_template", AGENT.id, ["admin"]);
    expectSaved("agent_template", AGENT.id, ["admin"]);
    expect(await whoAnswers(runId)).toEqual(["owner"]);
  });
});
