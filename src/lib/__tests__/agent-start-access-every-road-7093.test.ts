/**
 * cinatra#7093: the access a person sets on an agent decides who starts it, on every way of
 * starting it, and a refused start leaves nothing behind.
 *
 * Real: the actions behind the run page, the registry, the messages to an agent, the tool of a
 * published agent and the agent_run tool; the launch every run is created by; the access decision;
 * the agent store. Doubles: the database, the memberships, the signed-in person, the job queue,
 * the install and readiness checks, and the other side of a message. All people are made up.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "aaaaaaaa-0000-4000-8000-0000000000a1";
const OTHER_ORG = "bbbbbbbb-0000-4000-8000-0000000000b1";
const TEAM = "cccccccc-0000-4000-8000-0000000000c1";
const PROJECT = "dddddddd-0000-4000-8000-0000000000d1";

const AGENT_ID = "tpl-agent";
const PACKAGE = "@example/agent-7093";

type Person = { org: string; orgRole: "org_admin" | "member"; teams: string[]; projects: string[] };
const PEOPLE: Record<string, Person> = {
  "platform administrator": { org: ORG, orgRole: "member", teams: [], projects: [] },
  owner: { org: ORG, orgRole: "member", teams: [], projects: [] },
  teammate: { org: ORG, orgRole: "member", teams: [TEAM], projects: [] },
  "project member": { org: ORG, orgRole: "member", teams: [], projects: [PROJECT] },
  "organization admin": { org: ORG, orgRole: "org_admin", teams: [], projects: [] },
  "organization member": { org: ORG, orgRole: "member", teams: [], projects: [] },
  outsider: { org: OTHER_ORG, orgRole: "member", teams: [], projects: [] },
};

type Row = Record<string, unknown>;
const { tables, signedIn, jobs, events, finishes, sent, reach, meanwhile, account, organization, down } = vi.hoisted(() => {
  // The canonical store opens its own connection; the driver under it is a double.
  process.env.SUPABASE_DB_URL = "postgres://made-up.invalid/none";
  process.env.BETTER_AUTH_SECRET = "a made-up secret of this test";
  return {
    tables: { agent_runs: [], agent_templates: [] } as Record<string, Record<string, unknown>[]>,
    signedIn: { id: "" },
    jobs: [] as { name: unknown; data: unknown }[],
    finishes: { now: false },
    sent: [] as string[],
    // The projects the agent is bound to, and the role a project member has in them now.
    reach: { projects: [] as string[], role: "write" as "read" | "write" | "admin" | "owner" },
    // What happens while a message is on its way.
    meanwhile: { run: () => undefined as void },
    // The service account that calls: its organization and the permissions it is configured with.
    account: { orgId: "", scopes: "" },
    // The state of the organization, and who is no longer in it.
    organization: { archivedAt: null as string | null, readable: true, left: "" },
    events: [] as { runId: string; event: Record<string, unknown> }[],
    // The facts whose read fails now.
    down: new Set<string>(),
  };
});

const teamsOf = (id: string) => PEOPLE[id]!.teams.map((t) => ({ id: t }));
const projectsOf = (id: string) => PEOPLE[id]!.projects.map((p) => ({ projectId: p, effectiveRole: reach.role, accessSource: "user" }));
const roleIn = (org: string, id: string) => (PEOPLE[id]?.org === org && organization.left !== id ? PEOPLE[id]!.orgRole : undefined);

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("pg", () => {
  class Pool {
    on() {}
    listenerCount() { return 0; }
    // The projects the agent is bound to. Who reaches it through one is decided by the real resolver.
    async query(asked: { text?: string } | string) {
      const text = typeof asked === "string" ? asked : (asked.text ?? "");
      const rows = text.includes("project_agent_template_bindings") ? reach.projects.map((id) => ({ project_id: id, visibility: "visible" })) : [];
      return { rows, rowCount: rows.length };
    }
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
  betterAuthDb: {
    execute: async () => {
      if (!organization.readable) throw new Error("no answer");
      return { rows: [{ organizationId: ORG, archivedAt: organization.archivedAt }] };
    },
  },
  readTeamsForUser: async (id: string) => teamsOf(id),
  readProjectGrantsForUser: async (id: string) => projectsOf(id),
  readOrgsWithTeamsForUser: async (id: string) => [{ id: PEOPLE[id]!.org, teams: teamsOf(id) }],
  readUserIsPlatformAdmin: async (id: string) => !down.has("account") && id === "platform administrator",
  readUserIsPlatformAdminStrict: async (id: string) => {
    if (down.has("account")) throw new Error("connection lost");
    return id === "platform administrator";
  },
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
    resolveActorGrantsForUserInOrg: async (id: string, org: string, _tx?: unknown, _grants?: unknown, opts: { throwOnReadError?: boolean } = {}) => {
      if (down.has("memberships") && opts.throwOnReadError) throw new Error("connection lost");
      return roleIn(org, id) && !down.has("memberships")
        ? { orgRole: roleIn(org, id), teamIds: PEOPLE[id]!.teams, projectGrants: projectsOf(id) }
        : { teamIds: [], projectGrants: [] };
    },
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
    // The tool that starts an agent waits for its run: this one ends at once.
    const run = tables.agent_runs!.find((one) => one.id === (data as { runId?: string }).runId);
    if (run && finishes.now) run.status = "completed";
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
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  redirect: (to: string) => {
    throw new Error(`moved to ${to}`);
  },
}));
// The agent is installed and ready, and nothing is recommended for its start.
vi.mock("../../../packages/agents/src/runtime-install-gate", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  assertAgentPackageRunnable: async () => null,
}));
vi.mock("@/lib/agent-run-readiness", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  assertAgentRunReadyByPackage: async () => null,
}));
vi.mock("../../../packages/agents/src/recommendation-hold", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  maybeHoldRunForRecommendation: async () => ({ held: false }),
  readRecommendationParkForRun: async () => null,
}));
// The double of the database reads a value as equal to a column: the list of the published agents asks for more than that.
vi.mock("../../../packages/agents/src/store", async (importOriginal) => {
  const store = await importOriginal<typeof import("../../../packages/agents/src/store")>();
  const whenUp = <A extends unknown[], R>(read: (...asked: A) => Promise<R>) => async (...asked: A): Promise<R> => {
    if (down.has("agent")) throw new Error("connection lost");
    return read(...asked);
  };
  return {
    ...store,
    readAgentTemplateById: whenUp(store.readAgentTemplateById),
    readAgentTemplateByPackageName: whenUp(store.readAgentTemplateByPackageName),
    readAgentTemplateBySlug: whenUp(store.readAgentTemplateBySlug),
    readPublishedAgentTemplates: async () => [await store.readAgentTemplateById(AGENT_ID)],
  };
});
vi.mock("@cinatra-ai/extensions/permissions-store", async (importOriginal) => {
  const records = await importOriginal<typeof import("@cinatra-ai/extensions/permissions-store")>();
  return {
    ...records,
    readExtensionInstalledBy: async (...asked: Parameters<typeof records.readExtensionInstalledBy>) => {
      if (down.has("installer")) throw new Error("connection lost");
      return records.readExtensionInstalledBy(...asked);
    },
  };
});
// A service account of another system: its row, and a token whose signature is good. The verifier itself is real.
vi.mock("@/lib/service-accounts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readServiceAccountByClientId: async (clientId: string) => ({ id: "account", name: "Account", clientId, revokedAt: null, ...account }),
}));
vi.mock("better-auth/client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createAuthClient: () => ({ verifyAccessToken: async () => undefined }),
}));
vi.mock("@better-auth/oauth-provider/resource-client", () => ({ oauthProviderResourceClient: () => ({}) }));
// The other side of a message to an agent: what reaches it is kept.
vi.mock("@/lib/nango-system", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getNangoConnection: async () => null, listSavedNangoConnections: () => [{ providerConfigKey: "peer", connectionId: "peer", metadata: { baseUrl: "https://agent.invalid" } }],
}));
vi.mock("@/lib/a2a-server", () => ({ getA2AMount: async () => ({ handle: async () => ({}) }) }));
vi.mock("@cinatra-ai/a2a", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createExternalA2AClient: async () => ({
    streamTask: async function* (text: string) {
      sent.push(text);
      meanwhile.run();
      yield { kind: "status-update", id: "task-elsewhere", status: { state: "completed" } };
    },
  }),
  // The executor here creates the run through the contract it is given, as the real one does.
  createInProcessA2AClient: async (config: { createRunWithAuthority: (input: unknown) => Promise<unknown>; enqueueJob: (name: string, data: unknown) => Promise<void> }) => ({
    sendMessage: async () => {
      meanwhile.run();
      await config.createRunWithAuthority({ id: "run-here", templateId: AGENT_ID, orgId: PEOPLE[signedIn.id]!.org, runBy: signedIn.id, inputParams: {} });
      tables.agent_runs!.find((one) => one.id === "run-here")!.a2aTaskId = "task-here";
      await config.enqueueJob("run", { runId: "run-here" });
      return { id: "task-here" };
    },
  }),
  startExternalSseProxyFromStream: async () => undefined,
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
    // The guard of a write locks the organization and reads whether it is archived.
    execute: async () => ({ rows: [{ archivedAt: organization.archivedAt, archiveEpoch: 0 }] }),
    transaction: async <R,>(work: (tx: unknown) => Promise<R>) => work(db),
  };
  return { db };
});

import { withActorContext } from "@cinatra-ai/llm/actor-context";
import { logAuditEvent } from "@/lib/authz";
import { resolveA2AActorContext } from "@/app/api/a2a/actor-context-resolver";
import { verifyA2AAccessToken } from "@/lib/a2a-auth";
import { resolveRunCreationAuthority } from "@/lib/org-write/run-creation-authority";
import { AGENT_TEMPLATE_SCOPE_START_REFUSAL } from "../../../packages/agents/src/auth-policy";
import { sendAgentBuilderMessage } from "../../../packages/agents/src/a2a-actions";
import { runFromRegistry } from "../../../packages/agents/src/actions";
import { launchAgentRun, RUN_PRODUCERS } from "../../../packages/agents/src/lifecycle-coordinator";
import { confirmTriggerScheduleProposal } from "../../../packages/agents/src/trigger-schedule-proposal-service";
import { mintTriggerScheduleProposalToken } from "@/lib/trigger-schedule-proposal-token";
import { registerPublishedAgentTools } from "../../../packages/agents/src/mcp/agent-tools-registry";
import { createAgentBuilderPrimitiveHandlers } from "../../../packages/agents/src/mcp/handlers";
import {
  createAndTriggerRun, createPendingRunForZeroInputTemplate, startDevChildPreviewRun, triggerAgentRun,
} from "../../../packages/agents/src/run-actions";

const REFUSED = AGENT_TEMPLATE_SCOPE_START_REFUSAL;
const policy = (selection: string[]) => JSON.stringify({
  runListVisibility: selection, runDataVisibility: selection, runExecuteVisibility: selection, allowRunSharing: false,
});
const agent = () => tables.agent_templates![0]!;
const runs = () => tables.agent_runs!;
const human = (id: string) => ({ actorType: "human", source: "ui", userId: id, platformRole: "member", organizationId: PEOPLE[id]!.org });
const context = (id: string) => ({
  principalType: "HumanUser" as const, principalId: id, organizationId: PEOPLE[id]!.org, orgRole: PEOPLE[id]!.orgRole,
  teamIds: PEOPLE[id]!.teams, projectGrants: [], authSource: "ui" as const, policyVersion: "v2",
});

/** What a road answers: null for a start, else the sentence the person reads. */
type Road = { start: (person: string) => Promise<string | null>; refusal?: string; leaves?: Left };
/** What one start left behind: the runs it made, the jobs it queued, the messages it sent. */
type Left = { runs: number; jobs: number; sent: number };
const NOTHING: Left = { runs: 0, jobs: 0, sent: 0 };
const QUEUED: Left = { runs: 1, jobs: 1, sent: 0 };
const sentence = (answer: unknown): string | null => {
  const { ok, error } = answer as { ok?: boolean; error?: string };
  return ok === false || (ok === undefined && error) ? String(error) : null;
};
const ROADS: Record<string, Road> = {
  "the Run button on a run that exists": {
    // The run was there before: this start queues it.
    leaves: { runs: 0, jobs: 1, sent: 0 },
    start: async (person) => {
      runs().push({ id: "run-waiting", templateId: AGENT_ID, orgId: ORG, runBy: person, status: "pending_input", inputParams: "{}", authPolicy: null, createdAt: new Date(0) });
      const answer = sentence(await triggerAgentRun({ runId: "run-waiting", templateSlug: AGENT_ID }));
      // The run a person already has stays as it was when the start is refused.
      expect(runs()).toMatchObject([{ id: "run-waiting", status: answer ? "pending_input" : "queued" }]);
      runs().length = 0;
      return answer;
    },
  },
  "the page of a new run": { start: async () => sentence(await createAndTriggerRun({ templateSlug: AGENT_ID })) },
  "a run that waits for the Run button": { leaves: { runs: 1, jobs: 0, sent: 0 }, start: async () => sentence(await createPendingRunForZeroInputTemplate({ templateSlug: AGENT_ID })) },
  "the preview of an agent in development": { start: async () => sentence(await startDevChildPreviewRun(AGENT_ID)) },
  "the registry": {
    start: async () => {
      try {
        await runFromRegistry("entry", {});
      } catch (err) {
        const { message } = err as Error;
        return message === "moved to /agents" ? null : message;
      }
      return "the page did not move on";
    },
  },
  "a message to an agent on another system": {
    leaves: { runs: 1, jobs: 0, sent: 1 },
    start: async () => {
      Object.assign(agent(), { sourceType: "external", agentUrl: "https://agent.invalid" });
      return sentence(await sendAgentBuilderMessage({ packageName: PACKAGE, inputParams: {} }));
    },
  },
  "a message to an agent here": { start: async () => sentence(await sendAgentBuilderMessage({ packageName: PACKAGE, inputParams: {} })) },
  "the tool of a published agent": {
    start: async (person) => {
      finishes.now = true;
      const tools: ((args: unknown) => Promise<{ structuredContent: unknown }>)[] = [];
      await registerPublishedAgentTools({ registerTool: (_n: string, _d: unknown, call: never) => void tools.push(call) } as never);
      expect(tools).toHaveLength(1);
      return sentence((await withActorContext(context(person) as never, () => tools[0]!({}))).structuredContent);
    },
  },
  "the confirmation of a schedule": {
    leaves: { runs: 1, jobs: 0, sent: 0 },
    refusal: "This agent's scope does not include you, so it can't be scheduled from here.",
    start: async (person) => {
      const schedule = { kind: "scheduled" as const, runAt: "2099-01-01T09:00", timezone: "UTC" };
      const minted = mintTriggerScheduleProposalToken({ templateId: AGENT_ID, userId: person, orgId: ORG, schedule });
      return sentence(await confirmTriggerScheduleProposal({ userId: person, orgId: ORG }, minted!.token));
    },
  },
  "the agent_run tool": {
    // This way has an answer of its own.
    refusal: "Run access denied.",
    start: async (person) => sentence(await createAgentBuilderPrimitiveHandlers()["agent_run"]!({
      input: { templateId: AGENT_ID, inputParams: "{}" }, actor: human(person), mode: "agentic",
    } as never)),
  },
};

const UNREADABLE = "Who may start this agent could not be read. Nothing was started. Try again.";
/** The confirmation of a schedule has a sentence of its own for every start that may be tried again. */
const tryAgain = (road: string) =>
  road === "the confirmation of a schedule" ? "The schedule could not be armed just now — please try again." : UNREADABLE;

/** One start, from a clean table: the answer, and what THIS start left behind. */
async function start(road: string, person: string): Promise<{ answer: string | null; left: Left }> {
  signedIn.id = person;
  runs().length = 0;
  jobs.length = 0;
  sent.length = 0;
  const answer = await ROADS[road]!.start(person);
  return { answer, left: { runs: runs().length, jobs: jobs.length, sent: sent.length } };
}

/** The launch itself, for one way of starting an agent. */
async function launch(producer: string, person: string | null, more: Record<string, unknown> = {}, asked: Record<string, unknown> = {}): Promise<string> {
  runs().length = 0;
  signedIn.id = person ?? "owner";
  try {
    await launchAgentRun({
      producer, frame: null, authority: await resolveRunCreationAuthority(ORG, { userId: "owner" }),
      dispatch: { kind: "caller_dispatches", why: "the test looks at the creation" },
      create: { kind: "full", input: { id: "run-launched", templateId: AGENT_ID, orgId: ORG, inputParams: {}, ...(person ? { runBy: person } : {}), ...more } },
      ...asked,
    } as never);
  } catch (err) {
    expect(runs()).toEqual([]);
    return String((err as { code?: string }).code ?? err);
  }
  expect(runs()).toHaveLength(1);
  return "started";
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  finishes.now = false;
  down.clear();
  vi.mocked(logAuditEvent).mockClear();
  meanwhile.run = () => undefined;
  Object.assign(reach, { projects: [], role: "write" });
  Object.assign(organization, { archivedAt: null, readable: true, left: "" });
  tables.trigger_schedule_proposal_consumes = [];
  tables.agent_templates = [{
    id: AGENT_ID, name: "Agent", packageName: PACKAGE, packageVersion: "1.0.0", type: "leaf", status: "published", orgId: ORG,
    ownerLevel: "organization", ownerId: ORG, creatorId: "owner", sourceType: "internal", agentUrl: null, agentAuthPolicy: null,
    approvalPolicy: '{"steps":[]}', inputSchema: '{"type":"object","properties":{}}', outputSchema: null, compiledPlan: "[]", createdAt: new Date(0),
  }];
  tables.agent_registry_entries = [{ id: "entry", templateId: AGENT_ID, versionId: "version-1", toolAccess: "[]" }];
  tables.agent_share_bindings = [{ registryEntryId: "entry", subjectType: "org", subjectId: ORG, canRun: true }];
});

describe("the access set on an agent decides who starts it (cinatra#7093)", () => {
  // red-first-pin: the agent_run tool
  it.each(Object.keys(ROADS))("%s", async (road) => {
    // An agent with no access set starts as before.
    expect(await start(road, "organization member")).toEqual({ answer: null, left: ROADS[road]!.leaves ?? QUEUED });

    const answer = ROADS[road]!.refusal ?? REFUSED;
    agent().agentAuthPolicy = policy([`team:${TEAM}`]);
    expect(await start(road, "organization member")).toEqual({ answer, left: NOTHING });
    // An administrator of the organization is not in the team either.
    expect(await start(road, "organization admin")).toEqual({ answer, left: NOTHING });
    for (const person of ["teammate", "owner"]) {
      expect({ person, ...(await start(road, person)) }).toEqual({ person, answer: null, left: ROADS[road]!.leaves ?? QUEUED });
    }
  });

  it.each(Object.keys(ROADS))("%s says that the access could not be read, and the next try starts", async (road) => {
    agent().agentAuthPolicy = "{";
    expect(await start(road, "teammate")).toEqual({ answer: tryAgain(road), left: NOTHING });
    agent().agentAuthPolicy = policy([`team:${TEAM}`]);
    expect(await start(road, "teammate")).toEqual({ answer: null, left: ROADS[road]!.leaves ?? QUEUED });
  });

  it("the Run button asks for the access as it is now, not as it was when the run was created", async () => {
    agent().agentAuthPolicy = policy(["workspace"]);
    expect(await start("a run that waits for the Run button", "organization member")).toMatchObject({ answer: null });
    const runId = String(runs()[0]!.id);
    agent().agentAuthPolicy = policy(["owner"]);
    expect(await triggerAgentRun({ runId, templateSlug: AGENT_ID })).toEqual({ ok: false, error: REFUSED, code: "AGENT_TEMPLATE_SCOPE_DENIED" });
    // A run that another run started belongs to the start of that run.
    runs()[0]!.parentRunId = "run-parent";
    expect(await triggerAgentRun({ runId, templateSlug: AGENT_ID })).toMatchObject({ ok: true });
  });
});

describe("a fact that cannot be read, on the ways that look before the launch", () => {
  const NAMES: Record<string, object> = { "by its id": { templateId: AGENT_ID }, "by its package name": { packageName: PACKAGE } };
  /** The agent_run tool: what it answers, and how many runs are there after it. */
  const tool = async (person: string, envelope: object = {}, named: object = { templateId: AGENT_ID }) => {
    signedIn.id = person;
    runs().length = 0;
    const answer = await Promise.resolve(createAgentBuilderPrimitiveHandlers()["agent_run"]!({
      input: { ...named, inputParams: "{}" }, mode: "agentic", actor: { ...human(person), ...envelope },
    } as never)).then(sentence, (err) => String(err));
    return { answer, runs: runs().length };
  };
  const denials = () => vi.mocked(logAuditEvent).mock.calls.filter(([event]) => event.decision === "denied").length;

  it.each(Object.keys(NAMES))("the agent_run tool: the agent itself, named %s", async (name) => {
    down.add("agent");
    expect(await tool("teammate", {}, NAMES[name])).toEqual({ answer: UNREADABLE, runs: 0 });
    down.clear();
    expect(await tool("teammate", {}, NAMES[name])).toEqual({ answer: null, runs: 1 });
  });

  it.each(Object.keys(ROADS))("the agent itself: %s", async (road) => {
    const attempt = () => start(road, "teammate").catch((err) => ({ answer: String(err), left: null }));
    down.add("agent");
    expect(await attempt()).toEqual({ answer: tryAgain(road), left: NOTHING });
    expect(denials()).toBe(0);
    down.clear();
    expect(await attempt()).toEqual({ answer: null, left: ROADS[road]!.leaves ?? QUEUED });
  });

  it("the same card of a schedule can be confirmed again", async () => {
    signedIn.id = "teammate";
    runs().length = 0;
    const schedule = { kind: "scheduled" as const, runAt: "2099-01-01T09:00", timezone: "UTC" };
    const { token } = mintTriggerScheduleProposalToken({ templateId: AGENT_ID, userId: "teammate", orgId: ORG, schedule })!;
    const confirm = () => confirmTriggerScheduleProposal({ userId: "teammate", orgId: ORG }, token).then((answer) => sentence(answer), (err) => String(err));
    const again = tryAgain("the confirmation of a schedule");
    down.add("agent");
    expect([await confirm(), runs().length]).toEqual([again, 0]);
    down.clear();
    agent().agentAuthPolicy = "{";
    expect([await confirm(), runs().length]).toEqual([again, 0]);
    agent().agentAuthPolicy = policy([`team:${TEAM}`]);
    expect([await confirm(), runs().length]).toEqual([null, 1]);
  });

  it("the agent_run tool: the account of an administrator who states no role", async () => {
    agent().agentAuthPolicy = policy(["owner"]);
    const noRole = { platformRole: undefined };
    down.add("account");
    expect(await tool("platform administrator", noRole)).toEqual({ answer: UNREADABLE, runs: 0 });
    expect(denials()).toBe(0);
    down.clear();
    expect(await tool("platform administrator", noRole)).toEqual({ answer: null, runs: 1 });
    expect(denials()).toBe(0);
    // A call made on the administrator's behalf has only the role it states.
    const onBehalf = { ...noRole, orgId: ORG, oboCeiling: [{ tier: "organization", id: ORG }] };
    expect(await tool("platform administrator", onBehalf)).toEqual({ answer: "Run access denied.", runs: 0 });
    expect(denials()).toBe(1);
  });

  // red-first-pin: the agent_run tool: an agent without a setting starts, whatever cannot be read about people
  it("the agent_run tool: an agent without a setting starts, whatever cannot be read about people", async () => {
    for (const fact of ["memberships", "installer", "account"]) down.add(fact);
    expect(await tool("organization member")).toEqual({ answer: null, runs: 1 });
    expect(await tool("organization member", { platformRole: undefined })).toEqual({ answer: null, runs: 1 });
    // The limits of the credential still count.
    expect(await tool("organization member", { tokenScopes: ["run.read"] })).toMatchObject({ runs: 0 });
  });
});

describe("a message to an agent is one start, decided before it is sent", () => {
  it.each(["a message to an agent on another system", "a message to an agent here"])("%s", async (road) => {
    agent().agentAuthPolicy = policy([`team:${TEAM}`]);
    // The access changes while the message is on its way: the start keeps the answer it got, and its run.
    meanwhile.run = () => void (agent().agentAuthPolicy = policy(["owner"]));
    expect(await start(road, "teammate")).toEqual({ answer: null, left: ROADS[road]!.leaves ?? QUEUED });
    // The next one is asked anew.
    expect(await start(road, "teammate")).toEqual({ answer: REFUSED, left: NOTHING });
  });

  it("an agent installed for a team is asked for that before a message leaves", async () => {
    Object.assign(agent(), { ownerLevel: "team", ownerId: TEAM });
    const road = "a message to an agent on another system";
    expect(await start(road, "organization member")).toEqual({ answer: REFUSED, left: NOTHING });
    expect(await start(road, "teammate")).toMatchObject({ answer: null });
  });

  it("the answer to a start counts once, and for that start only", async () => {
    // Imported here and by a variable: without the decision only this test fails, not the file.
    const file = "../../../packages/agents/src/agent-start-access";
    const decision: typeof import("../../../packages/agents/src/agent-start-access") | null = await import(/* @vite-ignore */ file).catch(() => null);
    expect(decision).not.toBeNull();
    const { assertAgentStartAllowed } = decision!;
    agent().agentAuthPolicy = policy(["workspace"]);
    const permit = () => assertAgentStartAllowed({ templateId: AGENT_ID, orgId: ORG, userId: "teammate" });
    const [first, second] = [await permit(), await permit()];
    agent().agentAuthPolicy = policy(["owner"]);
    expect(await launch("external_agent_message", "teammate", {}, { startPermit: first })).toBe("started");
    expect(await launch("external_agent_message", "teammate", {}, { startPermit: first })).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
    expect(await launch("external_agent_message", "organization member", {}, { startPermit: second })).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
    expect(await launch("external_agent_message", "teammate", {}, { startPermit: { ...first } })).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
  });
});

describe("a start is refused in words, with nothing left behind", () => {
  // The other ways ask for the membership where they read the signed-in person.
  // red-first-pin: a person who is not in the organization: a message to an agent here
  it.each(Object.keys(ROADS).filter((road) => road !== "the agent_run tool" && road !== "the tool of a published agent"))("a person who is not in the organization: %s", async (road) => {
    organization.left = "teammate";
    const answer = road === "the confirmation of a schedule" ? ROADS[road]!.refusal : "no run-creation authority for this organization";
    expect(await start(road, "teammate")).toEqual({ answer, left: NOTHING });
  });

  it("an organization that is archived, or whose state cannot be read, sends no message", async () => {
    const road = "a message to an agent on another system";
    organization.archivedAt = "2026-01-01T00:00:00Z";
    expect(await start(road, "teammate")).toEqual({ answer: "This organization is archived — agents cannot start new work.", left: NOTHING });
    Object.assign(organization, { archivedAt: null, readable: false });
    expect(await start(road, "teammate")).toEqual({ answer: "The state of this organization could not be read. Try again.", left: NOTHING });
  });
});

describe("the launch every run is created by", () => {
  // They go on with something already let in: a run that is repaired, a schedule already set.
  const NOT_ASKED = ["lifecycle_repair", "recurring_trigger_tick"];

  it("every way of starting an agent is asked, but for two", async () => {
    expect(RUN_PRODUCERS.filter((one) => one.startAccess !== "asked").map((one) => one.key).sort()).toEqual(NOT_ASKED);
    agent().agentAuthPolicy = policy(["owner"]);
    for (const producer of NOT_ASKED) expect(await launch(producer, "organization member")).toBe("started");
  });

  it.each(RUN_PRODUCERS.filter((one) => one.startAccess === "asked").map((one) => one.key))("%s", async (producer) => {
    agent().agentAuthPolicy = policy([`team:${TEAM}`]);
    expect(await launch(producer, "organization member")).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
    expect(await launch(producer, "teammate")).toBe("started");
  });

  it("the child run of a running agent starts", async () => {
    agent().agentAuthPolicy = policy(["owner"]);
    const parentOboCeiling = [{ tier: "organization", id: ORG }];
    expect(await launch("agent_as_tool", "organization member", { parentOboCeiling: [] })).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
    expect(await launch("agent_as_tool", "organization member", { parentOboCeiling })).toBe("started");
  });

  it("a platform administrator and a member of a project the agent is bound to start it", async () => {
    agent().agentAuthPolicy = policy(["owner"]);
    expect(await launch("run_page_create_and_trigger", "platform administrator")).toBe("started");
    expect(await launch("run_page_create_and_trigger", "project member")).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
    reach.projects = [PROJECT];
    expect(await launch("run_page_create_and_trigger", "project member")).toBe("started");
    expect(await launch("run_page_create_and_trigger", "organization member")).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
  });

  it("another system starts an agent that is open to its organization, and no other", async () => {
    /** The call as the route takes it: the token is verified and the actor built by the route's own code. */
    const call = async (orgId: string, scopes: string) => {
      Object.assign(account, { orgId, scopes });
      const token = ["head", Buffer.from(JSON.stringify({ azp: "client", scope: "a2a:connect" })).toString("base64url"), "signature"].join(".");
      const authResult = await verifyA2AAccessToken(new Request("https://cinatra.invalid/api/a2a", { headers: { authorization: `Bearer ${token}` } }));
      const resolved = await resolveA2AActorContext({ authResult, env: {}, deps: {} as never });
      expect(resolved).toMatchObject({ kind: "ok", actorContext: { principalType: "ServiceAccount", principalId: "account", organizationId: orgId } });
      return launch("external_a2a_invocation", null, { scopeActor: (resolved as { actorContext: unknown }).actorContext });
    };
    // Whatever permissions the account is configured with: its token states a connect scope only.
    for (const scopes of ["run.read agent.execute", "run.read", ""]) {
      agent().agentAuthPolicy = null;
      expect(await call(ORG, scopes)).toBe("started");
      for (const [setting, answer] of [
        ["workspace", "started"], [`org:${ORG}`, "started"],
        [`org:${OTHER_ORG}`, "AGENT_TEMPLATE_SCOPE_DENIED"], [`team:${TEAM}`, "AGENT_TEMPLATE_SCOPE_DENIED"],
        [`project:${PROJECT}`, "AGENT_TEMPLATE_SCOPE_DENIED"], ["admin", "AGENT_TEMPLATE_SCOPE_DENIED"], ["owner", "AGENT_TEMPLATE_SCOPE_DENIED"],
      ] as const) {
        agent().agentAuthPolicy = policy([setting]);
        expect({ scopes, setting, answer: await call(ORG, scopes) }).toEqual({ scopes, setting, answer });
      }
      agent().agentAuthPolicy = policy(["workspace"]);
      expect(await call(OTHER_ORG, scopes)).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
    }
  });

  it("a start keeps to what its credential may do", async () => {
    reach.projects = [PROJECT];
    agent().agentAuthPolicy = policy([`team:${TEAM}`]);
    const by = (person: string, tokenScopes: string[]) => ({ scopeActor: { ...context(person), projectGrants: projectsOf(person), tokenScopes } });
    for (const person of ["teammate", "owner", "project member"]) {
      expect(await launch("external_a2a_invocation", person, by(person, ["run.read"]))).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
      expect(await launch("external_a2a_invocation", person, by(person, ["run.read", "run.resume"]))).toBe("started");
    }
    // The envelope a road hands on beside its launch counts the same.
    const caller = { ...human("project member"), projectGrants: projectsOf("project member"), tokenScopes: ["run.read"] };
    expect(await launch("chat_or_widget_dispatch", "project member", {}, { caller })).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
    expect(await launch("chat_or_widget_dispatch", "project member", {}, { caller: { ...caller, tokenScopes: ["run.resume"] } })).toBe("started");
  });

  /** The agent_run tool itself, called by a person with an envelope of its own. */
  const tool = async (person: string, envelope: object) => {
    signedIn.id = person;
    runs().length = 0;
    const answer = sentence(await createAgentBuilderPrimitiveHandlers()["agent_run"]!({
      input: { templateId: AGENT_ID, inputParams: "{}" }, mode: "agentic", actor: { ...human(person), ...envelope },
    } as never));
    return answer === ROADS["the agent_run tool"]!.refusal ? "AGENT_TEMPLATE_SCOPE_DENIED" : runs().length === 1 ? "started" : answer;
  };

  it("a project counts by the role the person has in it now", async () => {
    reach.projects = [PROJECT];
    agent().agentAuthPolicy = policy(["owner"]);
    // The credential was made while the person could write in the project.
    const credential = { projectGrants: projectsOf("project member"), tokenScopes: ["run.read", "run.resume"] };
    const answers = async () => [
      await launch("run_page_create_and_trigger", "project member"),
      await launch("chat_or_widget_dispatch", "project member", {}, { caller: { ...human("project member"), ...credential } }),
      await launch("external_a2a_invocation", "project member", { scopeActor: { ...context("project member"), ...credential } }),
      await tool("project member", credential),
    ];
    for (const role of ["write", "admin", "owner"] as const) {
      reach.role = role;
      expect(await answers()).toEqual(Array(4).fill("started"));
    }
    reach.role = "read";
    expect(await answers()).toEqual(Array(4).fill("AGENT_TEMPLATE_SCOPE_DENIED"));
  });

  it("a run that acts for a person starts an agent inside its own ceiling", async () => {
    const other = "eeeeeeee-0000-4000-8000-0000000000e1";
    const ceiling = (tier: string, id: string) => ({ orgId: ORG, oboCeiling: [{ tier: "organization", id: ORG }, { tier, id }] });
    const ask = (person: string, envelope: object) => launch("chat_or_widget_dispatch", person, {}, { caller: { ...human(person), ...envelope } });
    const kinds: [string, string, object[], object][] = [
      ["teammate", `team:${TEAM}`, [ceiling("team", TEAM), ceiling("project", other)], ceiling("team", other)],
      ["project member", `project:${PROJECT}`, [ceiling("project", PROJECT), ceiling("team", other)], ceiling("project", other)],
    ];
    for (const [person, named, inside, outside] of kinds) {
      agent().agentAuthPolicy = policy([named]);
      for (const envelope of inside) expect([await ask(person, envelope), await tool(person, envelope)]).toEqual(["started", "started"]);
      expect([await ask(person, outside), await tool(person, outside)]).toEqual(["AGENT_TEMPLATE_SCOPE_DENIED", "AGENT_TEMPLATE_SCOPE_DENIED"]);
    }
    // A project the agent is bound to, for a run that states no project grants.
    reach.projects = [PROJECT];
    agent().agentAuthPolicy = policy(["owner"]);
    expect(await ask("project member", ceiling("project", PROJECT))).toBe("started");
    expect(await ask("project member", ceiling("project", other))).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
    // A credential counts in its own organization.
    agent().agentAuthPolicy = policy(["workspace"]);
    expect(await ask("organization member", { ...ceiling("organization", ORG), orgId: OTHER_ORG })).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
  });

  it("an administrator who starts under a member's role is asked as a member", async () => {
    agent().agentAuthPolicy = policy(["owner"]);
    const caller = human("platform administrator");
    expect(await launch("widget_content_edit", "platform administrator")).toBe("started");
    expect(await launch("widget_content_edit", "platform administrator", {}, { caller })).toBe("AGENT_TEMPLATE_SCOPE_DENIED");
  });

  it("a project does not add to what the credential may do", async () => {
    signedIn.id = "project member";
    runs().length = 0;
    reach.projects = [PROJECT];
    agent().agentAuthPolicy = policy(["owner"]);
    const call = (tokenScopes: string[]) => createAgentBuilderPrimitiveHandlers()["agent_run"]!({
      input: { templateId: AGENT_ID, inputParams: "{}" }, mode: "agentic",
      actor: { ...human("project member"), projectGrants: projectsOf("project member"), tokenScopes },
    } as never);
    expect(await call(["run.read"])).toMatchObject({ error: expect.stringContaining("Run access denied") });
    expect(runs()).toEqual([]);
    expect(await call(["run.resume"])).toMatchObject({ status: "queued" });
    expect(runs()).toHaveLength(1);
  });
});
