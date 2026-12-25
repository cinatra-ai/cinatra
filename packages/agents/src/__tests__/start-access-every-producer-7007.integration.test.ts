/**
 * Who may start an agent, on a real database (cinatra#7007, cinatra#7093).
 *
 * The access a person sets on an agent decides who starts it, for every way of starting an agent
 * that `RUN_PRODUCERS` names. Each one is launched here over the real store: the setting is read
 * back from its row, and the teams, the roles and the project bindings are read from their tables.
 * A person the setting does not name gets the refusal and no run row exists; a person it names
 * starts, and the row is theirs. A producer without a launch in this file fails the first test.
 *
 * Only the browser session and the job queue are stand-ins. All people are made up.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset (matches agent-run-start-key).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: vi.fn(async () => null),
}));
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-run-enqueue")>()),
  enqueueAgentRun: vi.fn(async ({ runId }: { runId: string }) => ({ runId, jobId: runId, status: "queued" })),
}));

import { launchAgentRun, RUN_PRODUCERS } from "../lifecycle-coordinator";
import { createAgentTemplate } from "../store";

const SCHEMA = (process.env.SUPABASE_SCHEMA ?? "cinatra").replaceAll('"', '""');
const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb = typeof dbUrl === "string" && dbUrl.length > 0 && !isPlaceholderDbUrl(dbUrl);

// Ids unique to this file, seeded and removed here.
const ORG = "org-start-access-7007";
const TEAM = "team-start-access-7007";
const PROJECT = "project-start-access-7007";
const TEAMMATE = "teammate-7007";
const OWNER = "owner-7007";
const COLLEAGUE = "colleague-7007";
const ORG_ADMIN = "org-admin-7007";
const ADMINISTRATOR = "administrator-7007";
const PEOPLE = [TEAMMATE, OWNER, COLLEAGUE, ORG_ADMIN, ADMINISTRATOR];

const REFUSED = { code: "AGENT_TEMPLATE_SCOPE_DENIED", reason: "not_in_access_setting" };
const authority = { orgId: ORG, can: () => true };

let db: Client;
let agentId: string;

/** How each asked producer launches: a run that starts now, or one that waits for a later act. */
const LAUNCHES: Record<string, "starts now" | "waits"> = {
  chat_or_widget_dispatch: "starts now",
  registry_run_action: "starts now",
  run_page_pending: "waits",
  run_page_create_and_trigger: "starts now",
  run_page_dev_preview: "starts now",
  agent_as_tool: "starts now",
  external_a2a_invocation: "starts now",
  schedule_confirm: "waits",
  widget_content_edit: "starts now",
  external_agent_message: "starts now",
  agent_builder_in_process: "starts now",
};
/** They go on with something already let in; the inventory gives the reason of each. */
const NOT_ASKED = ["lifecycle_repair", "project_dispatch", "recurring_trigger_tick"];

async function launch(producer: string, input: Record<string, unknown>) {
  const waits = LAUNCHES[producer] === "waits";
  const why = "the test looks at the creation";
  return launchAgentRun({
    producer,
    frame: null,
    authority,
    dispatch: { kind: waits ? "await_trigger" : "caller_dispatches", why },
    create: {
      kind: waits ? "pre_dispatch" : "full",
      input: { ...(waits ? {} : { id: `r_${randomUUID()}` }), templateId: agentId, orgId: ORG, inputParams: {}, ...input },
    },
  } as never);
}

const runsOfTheAgent = async () =>
  (await db.query(`SELECT run_by, org_id, status FROM "${SCHEMA}"."agent_runs" WHERE template_id = $1`, [agentId])).rows;

async function setAccess(selection: string[]): Promise<void> {
  const setting = {
    runListVisibility: selection,
    runDataVisibility: selection,
    runExecuteVisibility: selection,
    allowRunSharing: false,
  };
  await db.query(`UPDATE "${SCHEMA}"."agent_templates" SET agent_auth_policy = $2 WHERE id = $1`, [
    agentId,
    JSON.stringify(setting),
  ]);
}

/** The agent bound to a project that belongs to this person. */
async function bindToProjectOf(person: string): Promise<void> {
  await db.query(
    `INSERT INTO "${SCHEMA}"."projects" (id, name, slug, organization_id, owner_level, owner_id) VALUES ($1, $1, $1, $2, 'user', $3)`,
    [PROJECT, ORG, person],
  );
  await db.query(
    `INSERT INTO "${SCHEMA}"."project_agent_template_bindings" (project_id, agent_template_id, created_by) VALUES ($1, $2, $3)`,
    [PROJECT, agentId, person],
  );
}

async function removeSeed(): Promise<void> {
  await db.query(`DELETE FROM "${SCHEMA}"."agent_runs" WHERE org_id = $1`, [ORG]);
  await db.query(`DELETE FROM "${SCHEMA}"."project_agent_template_bindings" WHERE project_id = $1`, [PROJECT]);
  await db.query(`DELETE FROM "${SCHEMA}"."projects" WHERE id = $1`, [PROJECT]);
  await db.query(`DELETE FROM "${SCHEMA}"."agent_templates" WHERE org_id = $1`, [ORG]);
  await db.query(`DELETE FROM public."teamMember" WHERE "teamId" = $1`, [TEAM]);
  await db.query(`DELETE FROM public."team" WHERE id = $1`, [TEAM]);
  await db.query(`DELETE FROM public."member" WHERE "organizationId" = $1`, [ORG]);
  await db.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
  await db.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [PEOPLE]);
}

describe.skipIf(!hasDb)("the access set on an agent, on a real database (cinatra#7007)", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: dbUrl });
    await db.connect();
    await removeSeed();
    await db.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [ORG]);
    await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [TEAM, ORG]);
    for (const id of PEOPLE) {
      await db.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role) VALUES ($1, $1, $1 || '@example.test', false, $2)`,
        [id, id === ADMINISTRATOR ? "admin" : "user"],
      );
      await db.query(
        `INSERT INTO public."member" (id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $1, now(), $3)`,
        [id, ORG, id === ORG_ADMIN ? "admin" : "member"],
      );
    }
    await db.query(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES ($1, $2, $1, now())`, [TEAMMATE, TEAM]);
  }, 60_000);

  afterAll(async () => {
    await removeSeed();
    await db.end();
  });

  beforeEach(async () => {
    agentId = `t_${randomUUID()}`;
    await createAgentTemplate({
      id: agentId,
      name: `start access ${agentId.slice(2, 10)}`,
      sourceNl: "test",
      compiledPlan: [],
      inputSchema: {},
      approvalPolicy: { steps: [] },
      orgId: ORG,
      creatorId: OWNER,
      ownerLevel: "organization",
      ownerId: ORG,
    });
    await setAccess([`team:${TEAM}`]);
  });

  it("every way of starting an agent has its launch here, or a reason why it is not asked", () => {
    const asked = RUN_PRODUCERS.filter((one) => one.startAccess === "asked").map((one) => one.key);
    expect(Object.keys(LAUNCHES).sort()).toEqual(asked.sort());
    const reasons = RUN_PRODUCERS.flatMap((one) =>
      one.startAccess === "asked" ? [] : [{ key: one.key, why: one.startAccess.notAsked }],
    );
    expect(reasons.map((one) => one.key).sort()).toEqual(NOT_ASKED);
    for (const { why } of reasons) expect(why).toBeTruthy();
  });

  it.each(Object.keys(LAUNCHES))("%s", async (producer) => {
    for (const person of [COLLEAGUE, ORG_ADMIN]) {
      await expect(launch(producer, { runBy: person })).rejects.toMatchObject(REFUSED);
    }
    expect(await runsOfTheAgent()).toEqual([]);

    for (const person of [TEAMMATE, OWNER]) {
      expect((await launch(producer, { runBy: person })).carrier.kind).toBe("run");
    }
    const status = LAUNCHES[producer] === "waits" ? "pending_input" : "queued";
    const started = await runsOfTheAgent();
    expect(started).toHaveLength(2);
    for (const person of [TEAMMATE, OWNER]) {
      expect(started).toContainEqual({ run_by: person, org_id: ORG, status });
    }
  });

  it("a call from another system starts an agent that is open to its organization, and no other", async () => {
    const scopeActor = {
      principalType: "ServiceAccount",
      principalId: "system-7007",
      organizationId: ORG,
      authSource: "a2a",
      policyVersion: "v2",
      tokenScopes: ["agent.execute"],
    };
    await expect(launch("external_a2a_invocation", { scopeActor })).rejects.toMatchObject(REFUSED);
    expect(await runsOfTheAgent()).toEqual([]);
    await setAccess(["workspace"]);
    await launch("external_a2a_invocation", { scopeActor });
    expect(await runsOfTheAgent()).toEqual([{ run_by: null, org_id: ORG, status: "queued" }]);
  });

  it("the setting is read at each start", async () => {
    await launch("run_page_create_and_trigger", { runBy: TEAMMATE });
    await setAccess(["owner"]);
    await expect(launch("run_page_create_and_trigger", { runBy: TEAMMATE })).rejects.toMatchObject(REFUSED);
    await setAccess(["org"]);
    await launch("run_page_create_and_trigger", { runBy: COLLEAGUE });
    expect((await runsOfTheAgent()).map((run) => run.run_by).sort()).toEqual([COLLEAGUE, TEAMMATE]);
  });

  it("a platform administrator, and a person with a write role in a project of the agent, start it", async () => {
    await setAccess(["owner"]);
    await launch("run_page_create_and_trigger", { runBy: ADMINISTRATOR });
    await expect(launch("run_page_create_and_trigger", { runBy: COLLEAGUE })).rejects.toMatchObject(REFUSED);
    await bindToProjectOf(COLLEAGUE);
    await launch("run_page_create_and_trigger", { runBy: COLLEAGUE });
    await expect(launch("run_page_create_and_trigger", { runBy: TEAMMATE })).rejects.toMatchObject(REFUSED);
    expect((await runsOfTheAgent()).map((run) => run.run_by).sort()).toEqual([ADMINISTRATOR, COLLEAGUE]);
  });
});
