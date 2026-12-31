/**
 * The place that a new run stores, on every road that makes a run (cinatra#7659), on a real database.
 *
 * A run works for a place: a person, a team, a project, the organization or the workspace. The place
 * is read back from the row here, for every producer that `RUN_PRODUCERS` names; a producer without a
 * row in this file fails the first test. The agent belongs to a team, and the person is in that team.
 *
 * - No run above: the new run stores the place of its agent.
 * - A run above: the new run stores the narrower place, and with it the wider one of its agent.
 * - The next run of a repeating schedule stores the place of its agent, as the schedule's own run does
 *   when a person starts it.
 *
 * The run pages, the two agent messages and the schedule run through their own code. The other
 * producers start at `launchAgentRun` with the fields that their road passes on about the run above; an
 * agent as a tool and the agent-to-agent protocol pass a place on when their caller gives one. The real
 * roads of a start by a run, of a later start and of a repair are in
 * a-run-starts-a-run-over-the-tool-route-7660, start-at-a-later-time-6834 and lifecycle-repair-dispatch.
 *
 * Stand-ins: the session of the browser, the job queues, and the system an external agent runs on.
 * All people are made up. DB-gated: skips when SUPABASE_DB_URL is unset.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { runPlaceHoldsAgent, type OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const standIn = vi.hoisted(() => ({
  session: null as null | { user: { id: string; role: string }; session: { activeOrganizationId: string } },
  /** What the scope check refused the last start with; an action answers only a sentence. */
  refusal: undefined as unknown,
}));
// The real check, with its refusal kept for the test.
vi.mock("../agent-run-serde", async (importOriginal) => {
  const real = await importOriginal<typeof import("../agent-run-serde")>();
  return {
    ...real,
    assertAgentRunScopeAuthorized: async (input: Parameters<typeof real.assertAgentRunScopeAuthorized>[0]) => {
      try {
        return await real.assertAgentRunScopeAuthorized(input);
      } catch (error) {
        standIn.refusal = error;
        throw error;
      }
    },
  };
});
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
vi.mock("@/lib/background-jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/background-jobs")>()),
  enqueueBackgroundJob: vi.fn(async () => {}),
  getRedisConnection: async () => ({ set: async () => "OK" }),
}));
vi.mock("@/lib/nango-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nango-system")>()),
  listSavedNangoConnections: () => [
    { providerConfigKey: "a2a", connectionId: "other-7659", metadata: { baseUrl: "https://other.example.test" } },
  ],
  getNangoConnection: async () => null,
}));
vi.mock("@cinatra-ai/a2a", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/a2a")>()),
  createExternalA2AClient: async () => ({
    streamTask: async function* () {
      yield { kind: "status-update", id: `task_${randomUUID()}`, status: { state: "completed" } };
    },
  }),
  startExternalSseProxyFromStream: async () => {},
}));

import { sendAgentBuilderMessage } from "../a2a-actions";
import { starterRunCeiling } from "../agent-run-serde";
import { AGENT_TEMPLATE_SCOPE_START_REFUSAL } from "../auth-policy";
import { launchAgentRun, RUN_PRODUCERS } from "../lifecycle-coordinator";
import { createAndTriggerRun, createPendingRunForZeroInputTemplate, startDevChildPreviewRun } from "../run-actions";
import { createAgentTemplate } from "../store";
import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";
import { createOrUpdateRunTrigger } from "../trigger-store";

const SCHEMA = (process.env.SUPABASE_SCHEMA ?? "cinatra").replaceAll('"', '""');
const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb = typeof dbUrl === "string" && dbUrl.length > 0 && !isPlaceholderDbUrl(dbUrl);

// Ids unique to this file, seeded and removed here.
const ORG = "org-place-7659";
const TEAM = "team-place-7659";
const OTHER_TEAM = "other-team-place-7659";
/** In the team of the agent. */
const PERSON = "person-place-7659";
/** In the organization, and in no team. */
const OUTSIDER = "outsider-place-7659";

const ORGANIZATION = { tier: "organization", id: ORG } as const;
const OF_THE_AGENT: OboCeilingChain = [{ tier: "team", id: TEAM }, ORGANIZATION];
const OF_THE_PERSON: OboCeilingChain = [{ tier: "user", id: PERSON }, ORGANIZATION];
/** Values that are no valid place, by what is wrong with them. */
const NOT_VALID: [string, unknown][] = [
  ["no chain at all", { tier: "user", id: PERSON }],
  ["an empty chain", []],
  ["an unknown kind of place", [{ tier: "galaxy", id: "g" }, ORGANIZATION]],
  ["a place within one that is not wider", [{ tier: "user", id: PERSON, within: [{ tier: "project", id: "p" }] }, ORGANIZATION]],
  ["a wider place that names a further one", [{ tier: "user", id: PERSON, within: [{ tier: "team", id: TEAM, within: [{ tier: "workspace", id: "w" }] }] }, ORGANIZATION]],
];
/** The place of the person, narrowed from the place of the agent. */
const NARROWED: OboCeilingChain = [{ tier: "user", id: PERSON, within: [{ tier: "team", id: TEAM }] }, ORGANIZATION];

let db: Client;
let agentId: string;
/** An agent of the person. */
let ownAgentId: string;
let packageName: string;

/** One start at `launchAgentRun`; `more` is what the road hands over beside the run itself. */
const launch = (producer: string, person: string, more: object = {}, kind: "full" | "pre_dispatch" = "full") =>
  launchAgentRun({
    producer,
    frame: null,
    authority: { orgId: ORG, can: () => true },
    dispatch: { kind: kind === "full" ? "caller_dispatches" : "await_trigger", why: "the test looks at the creation" },
    create: {
      kind,
      input: { ...(kind === "full" ? { id: `r_${randomUUID()}` } : {}), templateId: agentId, orgId: ORG, inputParams: {}, runBy: person, ...more },
    },
  } as never);

/** A start through the action of its page or message, with this person signed in; it throws what the scope check refused it with. */
const action = (press: () => Promise<{ ok: boolean }>, sentence: string = AGENT_TEMPLATE_SCOPE_START_REFUSAL) => async (person: string) => {
  standIn.refusal = undefined;
  standIn.session = { user: { id: person, role: "user" }, session: { activeOrganizationId: ORG } };
  const answer = await press();
  if (answer.ok) return;
  expect(answer).toMatchObject({ error: sentence });
  throw standIn.refusal ?? new Error("another check than the scope check refused the start");
};
const message = () => sendAgentBuilderMessage({ packageName, inputParams: {} });

/** Every start that names no run above. */
const BY_A_PERSON: Record<string, (person: string) => Promise<unknown>> = {
  run_page_pending: action(() => createPendingRunForZeroInputTemplate({ templateSlug: agentId })),
  run_page_create_and_trigger: action(() => createAndTriggerRun({ templateSlug: agentId })),
  run_page_dev_preview: action(() => startDevChildPreviewRun(packageName)),
  external_agent_message: action(async () => {
    await db.query(`UPDATE "${SCHEMA}"."agent_templates" SET source_type = 'external', agent_url = 'https://other.example.test' WHERE id = $1`, [agentId]);
    try {
      return await message();
    } finally {
      await db.query(`UPDATE "${SCHEMA}"."agent_templates" SET source_type = 'internal', agent_url = NULL WHERE id = $1`, [agentId]);
    }
  }),
  // The executor meets the refusal; this action answers that it found no run.
  agent_builder_in_process: action(message, "run created but bridge missing"),
  registry_run_action: (person) => launch("registry_run_action", person),
  schedule_confirm: (person) => launch("schedule_confirm", person, {}, "pre_dispatch"),
  chat_or_widget_dispatch: (person) => launch("chat_or_widget_dispatch", person, { startedByRunId: null, parentOboCeiling: null }),
  agent_as_tool: (person) => launch("agent_as_tool", person, { parentOboCeiling: null }),
  external_a2a_invocation: (person) => launch("external_a2a_invocation", person, { parentOboCeiling: null }),
};

/** Every start that can say a run above, with the fields its road passes on: that run, or only its place. */
const UNDER_A_RUN: Record<string, (above: string) => Promise<object>> = {
  chat_or_widget_dispatch: async (above) => ({ startedByRunId: above, parentOboCeiling: await starterRunCeiling(above, ORG, null) }),
  agent_as_tool: async (above) => ({ parentOboCeiling: await storedPlace(above) }),
  external_a2a_invocation: async (above) => ({ parentOboCeiling: await storedPlace(above) }),
  lifecycle_repair: async (above) => ({ parentRunId: above, parentOboCeiling: await storedPlace(above) }),
};
/** A copy of a run whose schedule repeats; it names no run above. */
const COPIES = ["recurring_trigger_tick"];

const storedPlace = async (id: string): Promise<OboCeilingChain | null> => {
  const { rows } = await db.query(`SELECT obo_ceiling FROM "${SCHEMA}"."agent_runs" WHERE id = $1`, [id]);
  expect(rows).toHaveLength(1);
  return rows[0].obo_ceiling === null ? null : JSON.parse(rows[0].obo_ceiling);
};
/** The order in a stored place says nothing. */
const inOrder = (place: OboCeilingChain | null) => [...(place ?? [])].sort((a, b) => a.tier.localeCompare(b.tier));
const runs = async () =>
  (await db.query(`SELECT id, launch_producer FROM "${SCHEMA}"."agent_runs" WHERE org_id = $1`, [ORG])).rows as { id: string; launch_producer: string }[];

/** The place of the one run that this start makes, by this producer. */
async function placeBy(producer: string, start: () => Promise<unknown>): Promise<OboCeilingChain | null> {
  const before = new Set((await runs()).map((run) => run.id));
  await start();
  const made = (await runs()).filter((run) => !before.has(run.id));
  expect(made.map((run) => run.launch_producer)).toEqual([producer]);
  return storedPlace(made[0]!.id);
}
/** The refusal of a start by a person who is not in the team of the agent. */
const notInTheTeam = () => ({ code: "AGENT_TEMPLATE_SCOPE_DENIED", reason: "not_team_member", level: "team", templateId: agentId });
/** This start is refused with this error, and it makes no run. */
async function expectNoRun(start: () => Promise<unknown>, refusal: object): Promise<void> {
  const before = await runs();
  await expect(start()).rejects.toMatchObject(refusal);
  expect(await runs()).toEqual(before);
}

/** A running run with this stored place, or with none. */
async function runAbove(place: unknown, person = PERSON): Promise<string> {
  const id = `above_${randomUUID()}`;
  await db.query(
    `INSERT INTO "${SCHEMA}"."agent_runs" (id, template_id, org_id, run_by, input_params, status, obo_ceiling) VALUES ($1, $2, $3, $4, '{}', 'running', $5)`,
    [id, agentId, ORG, person, place === null ? null : JSON.stringify(place)],
  );
  return id;
}

/** A run that a personal run really started, over the start of a conversation: it names that run, and its place is narrowed. */
async function startedByAPersonalRun(): Promise<string> {
  const starter = await runAbove(OF_THE_PERSON);
  const before = new Set((await runs()).map((run) => run.id));
  await launch("chat_or_widget_dispatch", PERSON, await UNDER_A_RUN.chat_or_widget_dispatch!(starter));
  const { rows } = await db.query(`SELECT id FROM "${SCHEMA}"."agent_runs" WHERE started_by_run_id = $1`, [starter]);
  expect(rows).toHaveLength(1);
  const id = rows[0].id as string;
  expect(before.has(id)).toBe(false);
  expect(inOrder(await storedPlace(id))).toEqual(inOrder(NARROWED));
  return id;
}

async function removeSeed(): Promise<void> {
  await db.query(`DELETE FROM "${SCHEMA}"."agent_run_triggers" WHERE run_id IN (SELECT id FROM "${SCHEMA}"."agent_runs" WHERE org_id = $1)`, [ORG]);
  await db.query(`DELETE FROM "${SCHEMA}"."agent_runs" WHERE org_id = $1`, [ORG]);
  await db.query(`DELETE FROM "${SCHEMA}"."agent_templates" WHERE org_id = $1`, [ORG]);
  await db.query(`DELETE FROM public."teamMember" WHERE "teamId" = ANY($1)`, [[TEAM, OTHER_TEAM]]);
  await db.query(`DELETE FROM public."team" WHERE id = ANY($1)`, [[TEAM, OTHER_TEAM]]);
  await db.query(`DELETE FROM public."member" WHERE "organizationId" = $1`, [ORG]);
  await db.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
  await db.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [[PERSON, OUTSIDER]]);
}

describe.skipIf(!hasDb)("the place of a new run on every road (cinatra#7659)", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: dbUrl });
    await db.connect();
    await removeSeed();
    await db.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [ORG]);
    for (const id of [TEAM, OTHER_TEAM]) {
      await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [id, ORG]);
    }
    for (const id of [PERSON, OUTSIDER]) {
      await db.query(`INSERT INTO public."user" (id, name, email, "emailVerified", role) VALUES ($1, $1, $1 || '@example.test', false, 'user')`, [id]);
      await db.query(`INSERT INTO public."member" (id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $1, now(), 'member')`, [id, ORG]);
    }
    await db.query(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt", role) VALUES ($1, $1, $2, now(), 'member')`, [TEAM, PERSON]);
    // The real reader of who is in which team.
    await import("@/lib/authz/owner-containment-resolver");
    agentId = `t_${randomUUID()}`;
    packageName = "@test-7659/agent-of-a-team";
    await createAgentTemplate({
      id: agentId, name: "agent of a team", packageName, status: "published", sourceNl: "test", compiledPlan: [], inputSchema: {},
      approvalPolicy: { steps: [] }, orgId: ORG, creatorId: PERSON, ownerLevel: "team", ownerId: TEAM,
    });
    ownAgentId = `t_${randomUUID()}`;
    await createAgentTemplate({
      id: ownAgentId, name: "agent of a person", packageName: "@test-7659/agent-of-a-person", status: "published", sourceNl: "test", compiledPlan: [], inputSchema: {},
      approvalPolicy: { steps: [] }, orgId: ORG, creatorId: PERSON, ownerLevel: "user", ownerId: PERSON,
    });
  }, 60_000);

  afterAll(async () => {
    await removeSeed();
    await db.end();
  });

  it("every road that makes a run has a row here", () => {
    const here = new Set([...Object.keys(BY_A_PERSON), ...Object.keys(UNDER_A_RUN), ...COPIES]);
    expect([...here].sort()).toEqual(RUN_PRODUCERS.map((one) => one.key).sort());
  });

  describe.each(Object.keys(BY_A_PERSON))("%s, no run above", (producer) => {
    it("stores the place of the agent", async () => {
      expect(await placeBy(producer, () => BY_A_PERSON[producer]!(PERSON))).toEqual(OF_THE_AGENT);
    });
    it("a person outside the agent's team starts nothing", async () => {
      await expectNoRun(() => BY_A_PERSON[producer]!(OUTSIDER), notInTheTeam());
    });
  });

  describe.each(Object.keys(UNDER_A_RUN))("%s, under a run", (producer) => {
    const start = async (above: string) => {
      const said = await UNDER_A_RUN[producer]!(above);
      return () => launch(producer, PERSON, said);
    };

    it.each([
      ["a personal run", () => runAbove(OF_THE_PERSON)],
      ["a run that a personal run started", startedByAPersonalRun],
    ])("under %s it stores the person, within the team of its agent, and the checks before it acts find that team", async (_what, above) => {
      const stored = await placeBy(producer, await start(await above()));
      expect(inOrder(stored)).toEqual(inOrder(NARROWED));
      expect(runPlaceHoldsAgent(stored, OF_THE_AGENT)).toBe(true);
    });

    it("under a run in the place of the organization it stores the place of its agent, which is narrower", async () => {
      expect(inOrder(await placeBy(producer, await start(await runAbove([ORGANIZATION]))))).toEqual(inOrder(OF_THE_AGENT));
    });

    it.each([
      ["another team", [{ tier: "team", id: OTHER_TEAM }, ORGANIZATION], "disjoint_axis"],
      ["a person outside the agent's team", [{ tier: "user", id: OUTSIDER }, ORGANIZATION], "unverified_owner_containment"],
      ["another organization", [{ tier: "organization", id: "org-elsewhere-7659" }], "cross_org"],
    ])("under a run in the place of %s nothing starts", async (_what, place, reason) => {
      await expectNoRun(await start(await runAbove(place)), { code: "AGENT_OBO_CEILING_DISJOINT", denial: { reason } });
    });

    // The stated limit of this change: such a run hands on nothing that could narrow the new one.
    it("under a run without a stored place it stores the place of its agent", async () => {
      expect(await placeBy(producer, await start(await runAbove(null)))).toEqual(OF_THE_AGENT);
    });
  });

  // The place that a road hands over, as it is: judged where every new run gets its place, for an agent of the team and one of the person.
  describe.each(["chat_or_widget_dispatch", "agent_as_tool", "external_a2a_invocation", "lifecycle_repair"])("%s, with a place that is not valid", (producer) => {
    it.each(NOT_VALID)("%s starts nothing", async (_what, place) => {
      for (const templateId of [agentId, ownAgentId]) {
        await expectNoRun(() => launch(producer, PERSON, { templateId, parentOboCeiling: place }), { code: "AGENT_OBO_CEILING_DISJOINT", denial: { reason: "invalid_chain" } });
      }
    });
    it("the place of the person starts both agents", async () => {
      for (const [templateId, place] of [[agentId, NARROWED], [ownAgentId, OF_THE_PERSON]] as const) {
        expect(inOrder(await placeBy(producer, () => launch(producer, PERSON, { templateId, parentOboCeiling: OF_THE_PERSON })))).toEqual(inOrder(place));
      }
    });
  });

  it("a start by a run without a stored place is narrowed by the call's own limit", async () => {
    const above = await runAbove(null);
    const said = { startedByRunId: above, parentOboCeiling: await starterRunCeiling(above, ORG, OF_THE_PERSON) };
    const stored = await placeBy("chat_or_widget_dispatch", () => launch("chat_or_widget_dispatch", PERSON, said));
    expect(inOrder(stored)).toEqual(inOrder(NARROWED));
  });

  it.each(NOT_VALID)("a stored place that is %s is refused as the limit of a new run", async (_what, place) => {
    const above = await runAbove(place);
    await expect(starterRunCeiling(above, ORG, OF_THE_PERSON)).rejects.toThrow("stored scope ceiling is not a valid chain");
  });

  describe("recurring_trigger_tick", () => {
    /** The schedule of this run comes due once. */
    const tick = async (runId: string) => {
      await db.query(`UPDATE "${SCHEMA}"."agent_runs" SET status = 'completed' WHERE id = $1`, [runId]);
      const jobSchedulerId = `trigger-release-${runId}`;
      await createOrUpdateRunTrigger({ runId, triggerType: "recurring", cronExpression: "0 9 * * MON", timezone: "UTC", enabled: true, jobSchedulerId });
      return () => runAgentRunTriggerReleaseJob({ runId }, `repeat:${jobSchedulerId}:1000`);
    };

    it("the next run of a schedule stores the place of its agent", async () => {
      expect(await placeBy("recurring_trigger_tick", await tick(await runAbove(OF_THE_AGENT)))).toEqual(OF_THE_AGENT);
    });

    it("so it does when the run that holds the schedule was started by another one", async () => {
      expect(await placeBy("recurring_trigger_tick", await tick(await startedByAPersonalRun()))).toEqual(OF_THE_AGENT);
    });

    it("the schedule of a person outside the agent's team makes no run", async () => {
      await expectNoRun(await tick(await runAbove(OF_THE_AGENT, OUTSIDER)), notInTheTeam());
    });
  });
});
