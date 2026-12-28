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
 * Every person holds the standing that the name says, and nothing else. A start counts when it made
 * one new launch and one new row of that person; a refusal counts when it left the rows as they were.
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
// The real launch, with a record of what each road hands to it.
vi.mock("../lifecycle-coordinator", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lifecycle-coordinator")>();
  return { ...real, launchAgentRun: vi.fn(real.launchAgentRun) };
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
const OTHER_TEAM = "other-team-start-access-7007";
const PROJECT = "project-start-access-7007";
const OTHER_PROJECT = "other-project-start-access-7007";
// Every person is a plain member of the organization; the name says what else, and nothing is left unsaid.
const MEMBER = "member-7007";
const TEAMMATE = "teammate-7007";
const OTHER_TEAM_ADMIN = "other-team-admin-7007";
const CREATOR = "creator-7007";
const PROJECT_WRITER = "project-writer-7007";
const PROJECT_READER = "project-reader-7007";
const OTHER_PROJECT_ADMIN = "other-project-admin-7007";
/** Reads in the project of the agent and administers the other one. */
const READER_AND_OTHER_ADMIN = "reader-and-other-admin-7007";
/** Owns the two projects; starts nothing here. */
const PROJECT_OWNER = "project-owner-7007";
const PLATFORM_ADMIN = "platform-admin-7007";
/** These two have that role in the organization instead of the plain one. */
const ORG_ADMIN = "org-admin-7007";
const ORG_OWNER = "org-owner-7007";
const PEOPLE = [
  MEMBER,
  TEAMMATE,
  OTHER_TEAM_ADMIN,
  CREATOR,
  PROJECT_WRITER,
  PROJECT_READER,
  OTHER_PROJECT_ADMIN,
  READER_AND_OTHER_ADMIN,
  PROJECT_OWNER,
  PLATFORM_ADMIN,
  ORG_ADMIN,
  ORG_OWNER,
];
const EVERYBODY_IN_THE_ORG = [`org:${ORG}`];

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
    user: { id: person, role: person === PLATFORM_ADMIN ? "admin" : "user" },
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
/** The start of a conversation; the origin in its frame says that the person is present. */
const chat = (person: string, origin: { launchOrigin?: "chat" }) => {
  const frame = { actorType: "human", source: "mcp", userId: person, ...origin };
  return launch("chat_or_widget_dispatch", person, { frame, caller: frame, dispatch: enqueue });
};
const LAUNCHES: Record<string, Start> = {
  chat_or_widget_dispatch: (person) => chat(person, { launchOrigin: "chat" }),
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

const runsOfTheAgent = async () =>
  (await db.query(`SELECT id, run_by, org_id, status FROM "${SCHEMA}"."agent_runs" WHERE template_id = $1 ORDER BY id`, [agentId])).rows;

/** This start is refused, and it leaves the runs of the agent as they were. */
async function expectNoRun(start: () => Promise<unknown>, answers: boolean): Promise<void> {
  const before = await runsOfTheAgent();
  if (answers) expect(await start()).toMatchObject(REFUSED_ANSWER);
  else await expect(start()).rejects.toMatchObject(REFUSED);
  expect(await runsOfTheAgent()).toEqual(before);
}
const expectRefused = (producer: string, person: string) => expectNoRun(() => STARTS[producer]!(person), producer in ACTIONS);

/** This start makes one launch, by this producer, and one new run: the one it answers with, of this person. */
async function expectNewRun(producer: string, person: string | null, start: () => Promise<unknown>): Promise<void> {
  const before = await runsOfTheAgent();
  vi.mocked(launchAgentRun).mockClear();
  const answer = (await start()) as { ok?: boolean; runId?: string; carrier?: { run?: { id: string } } };
  const id = answer.ok === true ? answer.runId : answer.carrier?.run?.id;
  expect(id).toBeTruthy();
  expect(vi.mocked(launchAgentRun).mock.calls.map(([input]) => input.producer)).toEqual([producer]);
  const known = new Set(before.map((run) => run.id));
  const after = await runsOfTheAgent();
  const status = WAITS.includes(producer) ? "pending_input" : "queued";
  expect(after.filter((run) => !known.has(run.id))).toEqual([{ id, run_by: person, org_id: ORG, status }]);
  expect(after.filter((run) => known.has(run.id))).toEqual(before);
}
const expectStarted = (producer: string, person: string) => expectNewRun(producer, person, () => STARTS[producer]!(person));

/** Who starts the agent. Who sees its runs, and who sees their data, are two other selections each time. */
async function setAccess(start: string[], see: { list: string[]; data: string[] } = { list: ["workspace"], data: EVERYBODY_IN_THE_ORG }) {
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

/** Two projects; the agent is bound to the first one only. */
async function seedProjects(): Promise<void> {
  for (const id of [PROJECT, OTHER_PROJECT]) {
    await db.query(
      `INSERT INTO "${SCHEMA}"."projects" (id, name, slug, organization_id, owner_level, owner_id) VALUES ($1, $1, $1, $2, 'user', $3)`,
      [id, ORG, PROJECT_OWNER],
    );
  }
  await db.query(
    `INSERT INTO "${SCHEMA}"."project_agent_template_bindings" (project_id, agent_template_id, created_by) VALUES ($1, $2, $3)`,
    [PROJECT, agentId, PROJECT_OWNER],
  );
}

/** This person has this role in this project. */
async function setProjectRole(project: string, person: string, role: "read" | "write" | "admin"): Promise<void> {
  await db.query(
    `INSERT INTO "${SCHEMA}"."project_access" (project_id, principal_level, principal_id, role, granted_by) VALUES ($1, 'user', $2, $3, $4)`,
    [project, person, role, PROJECT_OWNER],
  );
}

async function removeProjects(): Promise<void> {
  await db.query(`DELETE FROM "${SCHEMA}"."project_agent_template_bindings" WHERE project_id = ANY($1)`, [[PROJECT, OTHER_PROJECT]]);
  await db.query(`DELETE FROM "${SCHEMA}"."projects" WHERE id = ANY($1)`, [[PROJECT, OTHER_PROJECT]]);
}

async function removeSeed(): Promise<void> {
  await db.query(`DELETE FROM "${SCHEMA}"."agent_runs" WHERE org_id = $1`, [ORG]);
  await removeProjects();
  await db.query(`DELETE FROM "${SCHEMA}"."agent_templates" WHERE org_id = $1`, [ORG]);
  await db.query(`DELETE FROM public."teamMember" WHERE "teamId" = ANY($1)`, [[TEAM, OTHER_TEAM]]);
  await db.query(`DELETE FROM public."team" WHERE id = ANY($1)`, [[TEAM, OTHER_TEAM]]);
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
    for (const id of [TEAM, OTHER_TEAM]) {
      await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [id, ORG]);
    }
    for (const id of PEOPLE) {
      await db.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role) VALUES ($1, $1, $1 || '@example.test', false, $2)`,
        [id, id === PLATFORM_ADMIN ? "admin" : "user"],
      );
      await db.query(
        `INSERT INTO public."member" (id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $1, now(), $3)`,
        [id, ORG, id === ORG_OWNER ? "owner" : id === ORG_ADMIN ? "admin" : "member"],
      );
    }
    for (const [person, team, role] of [
      [TEAMMATE, TEAM, "member"],
      [OTHER_TEAM_ADMIN, OTHER_TEAM, "admin"],
    ]) {
      await db.query(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt", role) VALUES ($1, $2, $1, now(), $3)`, [person, team, role]);
    }
  }, 60_000);

  afterAll(async () => {
    await removeSeed();
    await db.end();
  });

  beforeEach(async () => {
    await removeProjects();
    standIn.session = null;
    standIn.onMessage.mockReset();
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
      creatorId: CREATOR,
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
    // They may see the runs of this agent and their data; none of them may start it.
    for (const person of [MEMBER, OTHER_TEAM_ADMIN, ORG_ADMIN, ORG_OWNER]) await expectRefused(producer, person);
    expect(standIn.onMessage).not.toHaveBeenCalled();
    for (const person of [TEAMMATE, CREATOR]) await expectStarted(producer, person);

    // The other way round: a member who sees no run of this agent may start it.
    await setAccess(EVERYBODY_IN_THE_ORG, { list: ["owner"], data: [`team:${TEAM}`] });
    await expectStarted(producer, MEMBER);
  });

  it.each(["external_agent_message", "agent_builder_in_process"])(
    "%s: the answer to one start opens that start once, and no other",
    async (producer) => {
      // Taken while the agent is open to everybody; the setting names the team only afterwards.
      await db.query(`UPDATE "${SCHEMA}"."agent_templates" SET agent_auth_policy = NULL WHERE id = $1`, [agentId]);
      const start = { templateId: agentId, orgId: ORG, userId: MEMBER };
      const own = await assertAgentStartAllowed(start);
      const ofAnotherStart = [
        await assertAgentStartAllowed({ ...start, userId: TEAMMATE }),
        await assertAgentStartAllowed({ ...start, templateId: `t_${randomUUID()}` }),
        await assertAgentStartAllowed({ ...start, orgId: "org-another-7007" }),
        { ...start }, // equal, and never issued
      ];
      await setAccess([`team:${TEAM}`]);

      const launchWith = (startPermit: object) => () => launch(producer, MEMBER, { startPermit });
      for (const permit of ofAnotherStart) await expectNoRun(launchWith(permit), false);
      await expectNewRun(producer, MEMBER, launchWith(own));
      await expectNoRun(launchWith(own), false);
    },
  );

  it("the same call without a present person is asked too", async () => {
    await expectNoRun(() => chat(OTHER_TEAM_ADMIN, {}), false);
    await expectNewRun("chat_or_widget_dispatch", TEAMMATE, () => chat(TEAMMATE, {}));
  });

  // A service account comes with an empty permission list; the list does not decide here.
  it.each([
    { permissions: "no permission", tokenScopes: [] },
    { permissions: "a permission to execute", tokenScopes: ["agent.execute"] },
  ])("a call from another system with $permissions starts an agent open to its organization, and no other", async ({ tokenScopes }) => {
    const call = (organizationId: string) => () =>
      launch("external_a2a_invocation", null, {
        create: {
          scopeActor: {
            principalType: "ServiceAccount",
            principalId: "system-7007",
            organizationId,
            authSource: "a2a",
            policyVersion: "v2",
            tokenScopes,
          },
        },
      });
    await expectNoRun(call(ORG), false);
    // The widest setting there is does not open the agent to a system of another organization.
    await setAccess(["workspace"], { list: ["owner"], data: [`team:${TEAM}`] });
    await expectNoRun(call("org-another-7007"), false);
    await setAccess(EVERYBODY_IN_THE_ORG, { list: ["owner"], data: [`team:${TEAM}`] });
    await expectNewRun("external_a2a_invocation", null, call(ORG));
  });

  it("the setting is read at each start", async () => {
    await expectStarted("run_page_create_and_trigger", TEAMMATE);
    await setAccess(["owner"]);
    await expectRefused("run_page_create_and_trigger", TEAMMATE);
    await setAccess(EVERYBODY_IN_THE_ORG, { list: ["owner"], data: [`team:${TEAM}`] });
    await expectStarted("run_page_create_and_trigger", MEMBER);
  });

  it("a platform administrator starts an agent that only its creator may start, an owner of the organization does not", async () => {
    await setAccess(["owner"]);
    await expectRefused("run_page_create_and_trigger", ORG_OWNER);
    await expectStarted("run_page_create_and_trigger", PLATFORM_ADMIN);
  });

  it("a role to write in a project of the agent is enough to start it, a role to read is not", async () => {
    await setAccess(["owner"]);
    await seedProjects();
    await setProjectRole(PROJECT, PROJECT_WRITER, "write");
    await setProjectRole(PROJECT, PROJECT_READER, "read");
    await setProjectRole(OTHER_PROJECT, OTHER_PROJECT_ADMIN, "admin");
    await setProjectRole(PROJECT, READER_AND_OTHER_ADMIN, "read");
    await setProjectRole(OTHER_PROJECT, READER_AND_OTHER_ADMIN, "admin");
    for (const person of [MEMBER, PROJECT_READER, OTHER_PROJECT_ADMIN, READER_AND_OTHER_ADMIN]) {
      await expectRefused("run_page_create_and_trigger", person);
    }
    await expectStarted("run_page_create_and_trigger", PROJECT_WRITER);
  });
});
