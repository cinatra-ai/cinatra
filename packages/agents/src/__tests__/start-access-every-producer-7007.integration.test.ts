/**
 * Who may start an agent, on a real database (cinatra#7007, cinatra#7093).
 *
 * The access a person sets on an agent decides who starts it, for every way of starting an agent
 * that `RUN_PRODUCERS` names. Each one starts here over the real store: the setting is read back
 * from its row, and the teams, the roles and the project bindings are read from their tables.
 * A person the setting does not name gets the refusal and no run row exists; a person it names
 * starts, and the row is theirs. A producer without a start in this file fails the first test.
 *
 * The run pages and the two agent messages start through their own actions, as a signed-in person.
 * The other producers start at `launchAgentRun` with the frame, the presence and the dispatch
 * that their road hands over.
 *
 * Stand-ins: the session of the browser, the job queue, and the other system an external agent
 * runs on. All people are made up.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset (matches agent-run-start-key).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const standIn = vi.hoisted(() => ({
  session: null as null | { user: { id: string; role: string }; session: { activeOrganizationId: string } },
  /** What the other system does when a message reaches it. */
  onMessage: vi.fn(async () => {}),
  /** Runs when a road reaches the launch, before the launch itself. */
  atLaunch: vi.fn(async () => {}),
}));

vi.mock("next/headers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/headers")>()),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => standIn.session } },
  ensureGoogleAvatarSync: async () => {},
  ensureInitialAdminBootstrap: async () => {},
  ensureDefaultOrganizationMembership: async () => {},
  ensureAssistantBootstrap: async () => {},
}));
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-run-enqueue")>()),
  enqueueAgentRun: vi.fn(async ({ runId }: { runId: string }) => ({ runId, jobId: runId, status: "queued" })),
}));
vi.mock("@/lib/nango-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nango-system")>()),
  listSavedNangoConnections: () => [
    { providerConfigKey: "a2a", connectionId: "other-7007", metadata: { baseUrl: "https://other.example.test" } },
  ],
  getNangoConnection: async () => null,
}));
vi.mock("@cinatra-ai/a2a", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/a2a")>()),
  createExternalA2AClient: async () => ({
    streamTask: async function* () {
      await standIn.onMessage();
      yield { kind: "status-update", id: `task_${randomUUID()}`, status: { state: "completed" } };
    },
  }),
  startExternalSseProxyFromStream: async () => {},
}));
// The real check, with a record of each decision and of the answer it gave.
vi.mock("../agent-start-access", async (importOriginal) => {
  const real = await importOriginal<typeof import("../agent-start-access")>();
  return { ...real, assertAgentStartAllowed: vi.fn(real.assertAgentStartAllowed) };
});
// The real launch, with a record of what each road hands to it.
vi.mock("../lifecycle-coordinator", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lifecycle-coordinator")>();
  const launchAgentRun: typeof real.launchAgentRun = async (input) => {
    await standIn.atLaunch();
    return real.launchAgentRun(input);
  };
  return { ...real, launchAgentRun: vi.fn(launchAgentRun) };
});

import { sendAgentBuilderMessage } from "../a2a-actions";
import { assertAgentStartAllowed } from "../agent-start-access";
import { AGENT_TEMPLATE_SCOPE_START_REFUSAL } from "../auth-policy";
import { launchAgentRun, RUN_PRODUCERS } from "../lifecycle-coordinator";
import { createAndTriggerRun, createPendingRunForZeroInputTemplate, startDevChildPreviewRun } from "../run-actions";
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
const REFUSED_ANSWER = { ok: false, error: AGENT_TEMPLATE_SCOPE_START_REFUSAL };
const authority = { orgId: ORG, can: () => true };

let db: Client;
let agentId: string;
let packageName: string;

/** One start at `launchAgentRun`; `input` is what the road hands over beside the run itself. */
async function launch(producer: string, person: string | null, input: Record<string, unknown> = {}) {
  const { create = {}, kind = "full", ...rest } = input as { create?: object; kind?: string };
  return launchAgentRun({
    producer,
    frame: null,
    authority,
    dispatch: { kind: "caller_dispatches", why: "the test looks at the creation" },
    ...rest,
    create: {
      kind,
      input: {
        ...(kind === "full" ? { id: `r_${randomUUID()}` } : {}),
        templateId: agentId,
        orgId: ORG,
        inputParams: {},
        ...(person ? { runBy: person } : {}),
        ...create,
      },
    },
  } as never);
}

const enqueue = { kind: "enqueue", options: (run: { id: string }) => ({ jobId: run.id }) };
const actorOf = (person: string) => ({
  principalType: "HumanUser",
  principalId: person,
  organizationId: ORG,
  authSource: "a2a",
  policyVersion: "v2",
});

type Start = (person: string) => Promise<unknown>;
/** A start through the action of its page or message, with this person signed in. */
const action = (press: () => Promise<{ ok: boolean }>): Start => async (person) => {
  standIn.session = {
    user: { id: person, role: person === ADMINISTRATOR ? "admin" : "user" },
    session: { activeOrganizationId: ORG },
  };
  return press();
};
const message = () => sendAgentBuilderMessage({ packageName, inputParams: {} });

const ACTIONS: Record<string, Start> = {
  run_page_pending: action(() => createPendingRunForZeroInputTemplate({ templateSlug: agentId })),
  run_page_create_and_trigger: action(() => createAndTriggerRun({ templateSlug: agentId })),
  run_page_dev_preview: action(() => startDevChildPreviewRun(packageName)),
  external_agent_message: action(async () => {
    await db.query(
      `UPDATE "${SCHEMA}"."agent_templates" SET source_type = 'external', agent_url = 'https://other.example.test' WHERE id = $1`,
      [agentId],
    );
    return message();
  }),
  agent_builder_in_process: action(message),
};
const LAUNCHES: Record<string, Start> = {
  chat_or_widget_dispatch: (person) => {
    const frame = { actorType: "human", source: "ui", userId: person };
    return launch("chat_or_widget_dispatch", person, { frame, caller: frame, dispatch: enqueue });
  },
  registry_run_action: (person) =>
    launch("registry_run_action", person, { frame: { userId: person }, interactive: true, dispatch: enqueue }),
  agent_as_tool: (person) => launch("agent_as_tool", person, { create: { scopeActor: actorOf(person) } }),
  external_a2a_invocation: (person) =>
    launch("external_a2a_invocation", person, { create: { scopeActor: actorOf(person) } }),
  schedule_confirm: (person) =>
    launch("schedule_confirm", person, {
      frame: { userId: person },
      interactive: true,
      kind: "pre_dispatch",
      dispatch: { kind: "await_trigger", why: "the schedule starts it" },
    }),
  widget_content_edit: (person) => launch("widget_content_edit", person),
};
const STARTS = { ...ACTIONS, ...LAUNCHES };
/** Their run waits for a later act of the person or of the schedule. */
const WAITS = ["run_page_pending", "schedule_confirm"];
/** They go on with something already let in; the inventory gives the reason of each. */
const NOT_ASKED = ["lifecycle_repair", "recurring_trigger_tick"];

async function expectRefused(producer: string, person: string): Promise<void> {
  const start = STARTS[producer]!(person);
  if (producer in ACTIONS) expect(await start).toMatchObject(REFUSED_ANSWER);
  else await expect(start).rejects.toMatchObject(REFUSED);
}

/** The start goes on, and it is this producer that launched it. */
async function expectStarted(producer: string, person: string): Promise<void> {
  const answer = await STARTS[producer]!(person);
  if (producer in ACTIONS) expect(answer).toMatchObject({ ok: true });
  else expect(answer).toMatchObject({ carrier: { kind: "run" } });
  expect(vi.mocked(launchAgentRun).mock.lastCall![0].producer).toBe(producer);
}

const runsOfTheAgent = async () =>
  (await db.query(`SELECT run_by, org_id, status FROM "${SCHEMA}"."agent_runs" WHERE template_id = $1`, [agentId])).rows;

/** Who starts the agent; who sees its runs and their data is a different selection each time. */
async function setAccess(start: string[], see: { list: string[]; data: string[] } = { list: ["workspace"], data: ["org"] }) {
  const setting = {
    runListVisibility: see.list,
    runDataVisibility: see.data,
    runExecuteVisibility: start,
    allowRunSharing: false,
  };
  await db.query(`UPDATE "${SCHEMA}"."agent_templates" SET agent_auth_policy = $2 WHERE id = $1`, [
    agentId,
    JSON.stringify(setting),
  ]);
}

const storedStartSetting = async () =>
  JSON.parse(
    (await db.query(`SELECT agent_auth_policy::text AS setting FROM "${SCHEMA}"."agent_templates" WHERE id = $1`, [agentId])).rows[0]
      .setting,
  ).runExecuteVisibility;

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
    standIn.session = null;
    standIn.onMessage.mockReset();
    standIn.atLaunch.mockReset();
    vi.mocked(launchAgentRun).mockClear();
    vi.mocked(assertAgentStartAllowed).mockClear();
    agentId = `t_${randomUUID()}`;
    packageName = `@test-7007/agent-${agentId.slice(2, 10)}`;
    await createAgentTemplate({
      id: agentId,
      name: `start access ${agentId.slice(2, 10)}`,
      packageName,
      status: "published",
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

  it("every way of starting an agent has its start here, or a reason why it is not asked", () => {
    const asked = RUN_PRODUCERS.filter((one) => one.startAccess === "asked").map((one) => one.key);
    expect(Object.keys(STARTS).sort()).toEqual(asked.sort());
    const reasons = RUN_PRODUCERS.flatMap((one) =>
      one.startAccess === "asked" ? [] : [{ key: one.key, why: one.startAccess.notAsked }],
    );
    expect(reasons.map((one) => one.key).sort()).toEqual(NOT_ASKED);
    for (const { why } of reasons) expect(why).toBeTruthy();
  });

  it.each(Object.keys(STARTS))("%s", async (producer) => {
    // Both may see the runs of this agent and their data; neither may start it.
    for (const person of [COLLEAGUE, ORG_ADMIN]) await expectRefused(producer, person);
    expect(await runsOfTheAgent()).toEqual([]);
    expect(standIn.onMessage).not.toHaveBeenCalled();

    for (const person of [TEAMMATE, OWNER]) await expectStarted(producer, person);
    const status = WAITS.includes(producer) ? "pending_input" : "queued";
    const started = await runsOfTheAgent();
    expect(started).toHaveLength(2);
    for (const person of [TEAMMATE, OWNER]) {
      expect(started).toContainEqual({ run_by: person, org_id: ORG, status });
    }

    // The other way round: a colleague who sees no run of this agent may start it.
    await setAccess(["org"], { list: ["owner"], data: [`team:${TEAM}`] });
    await expectStarted(producer, COLLEAGUE);
  });

  it.each(["external_agent_message", "agent_builder_in_process"])(
    "%s asks once, and hands that very answer to the launch",
    async (producer) => {
      // The setting changes after the question and before the launch: what was let in keeps its run.
      // An external agent is already at work by then, so there its message makes the change.
      const external = producer === "external_agent_message";
      const change = async () => setAccess(["owner"]);
      let settingAtLaunch: unknown;
      let messagesAtLaunch = -1;
      if (external) standIn.onMessage.mockImplementation(change);
      standIn.atLaunch.mockImplementation(async () => {
        if (!external) await change();
        settingAtLaunch = await storedStartSetting();
        messagesAtLaunch = standIn.onMessage.mock.calls.length;
      });
      await expectStarted(producer, TEAMMATE);
      expect(settingAtLaunch).toEqual(["owner"]);
      expect(messagesAtLaunch).toBe(external ? 1 : 0);
      expect(standIn.onMessage).toHaveBeenCalledTimes(external ? 1 : 0);

      const check = vi.mocked(assertAgentStartAllowed);
      expect(check).toHaveBeenCalledTimes(1);
      const issued = await check.mock.results[0]!.value;
      expect(issued).toEqual({ templateId: agentId, orgId: ORG, userId: TEAMMATE });
      expect(vi.mocked(launchAgentRun).mock.lastCall![0].startPermit).toBe(issued);
      expect((await runsOfTheAgent()).map((run) => run.run_by)).toEqual([TEAMMATE]);

      // The next start is asked again.
      await expectRefused(producer, TEAMMATE);
      expect(await runsOfTheAgent()).toHaveLength(1);
    },
  );

  it.each(["external_agent_message", "agent_builder_in_process"])(
    "%s: the answer to one start opens that start once, and no other",
    async (producer) => {
      // Taken while the agent is open to everybody; the setting names the team only afterwards.
      await db.query(`UPDATE "${SCHEMA}"."agent_templates" SET agent_auth_policy = NULL WHERE id = $1`, [agentId]);
      const start = { templateId: agentId, orgId: ORG, userId: COLLEAGUE };
      const own = await assertAgentStartAllowed(start);
      const ofAnotherStart = [
        await assertAgentStartAllowed({ ...start, userId: TEAMMATE }),
        await assertAgentStartAllowed({ ...start, templateId: `t_${randomUUID()}` }),
        await assertAgentStartAllowed({ ...start, orgId: "org-another-7007" }),
        { ...start }, // equal, and never issued
      ];
      await setAccess([`team:${TEAM}`]);

      for (const startPermit of ofAnotherStart) {
        await expect(launch(producer, COLLEAGUE, { startPermit })).rejects.toMatchObject(REFUSED);
      }
      expect(await runsOfTheAgent()).toEqual([]);

      await launch(producer, COLLEAGUE, { startPermit: own });
      await expect(launch(producer, COLLEAGUE, { startPermit: own })).rejects.toMatchObject(REFUSED);
      expect((await runsOfTheAgent()).map((run) => run.run_by)).toEqual([COLLEAGUE]);
    },
  );

  // A service account comes with an empty permission list; the list does not decide here.
  it.each([
    { permissions: "no permission", tokenScopes: [] },
    { permissions: "a permission to execute", tokenScopes: ["agent.execute"] },
  ])("a call from another system with $permissions starts an agent open to its organization, and no other", async ({ tokenScopes }) => {
    const scopeActor = {
      principalType: "ServiceAccount",
      principalId: "system-7007",
      organizationId: ORG,
      authSource: "a2a",
      policyVersion: "v2",
      tokenScopes,
    };
    await expect(launch("external_a2a_invocation", null, { create: { scopeActor } })).rejects.toMatchObject(REFUSED);
    expect(await runsOfTheAgent()).toEqual([]);
    await setAccess(["workspace"], { list: ["owner"], data: ["owner"] });
    await launch("external_a2a_invocation", null, { create: { scopeActor } });
    expect(await runsOfTheAgent()).toEqual([{ run_by: null, org_id: ORG, status: "queued" }]);
  });

  it("the setting is read at each start", async () => {
    await expectStarted("run_page_create_and_trigger", TEAMMATE);
    await setAccess(["owner"]);
    await expectRefused("run_page_create_and_trigger", TEAMMATE);
    await setAccess(["org"]);
    await expectStarted("run_page_create_and_trigger", COLLEAGUE);
    expect((await runsOfTheAgent()).map((run) => run.run_by).sort()).toEqual([COLLEAGUE, TEAMMATE]);
  });

  it("a platform administrator, and a person with a write role in a project of the agent, start it", async () => {
    await setAccess(["owner"]);
    await expectStarted("run_page_create_and_trigger", ADMINISTRATOR);
    await expectRefused("run_page_create_and_trigger", COLLEAGUE);
    await bindToProjectOf(COLLEAGUE);
    await expectStarted("run_page_create_and_trigger", COLLEAGUE);
    await expectRefused("run_page_create_and_trigger", TEAMMATE);
    expect((await runsOfTheAgent()).map((run) => run.run_by).sort()).toEqual([ADMINISTRATOR, COLLEAGUE]);
  });
});
