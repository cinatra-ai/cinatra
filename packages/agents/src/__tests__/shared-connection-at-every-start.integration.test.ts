/**
 * Every way to start asks for the same connection as the run itself, on a real
 * database (cinatra#7883).
 *
 * An agent that needs a LinkedIn account is started in four ways: by a one-time
 * schedule, by a repeated one, right after its setup, and through `agent_run`. Driven
 * for real: the runs, the schedules and the release job, the `agent_run` handler, the
 * install records, the saved connections with their sharing, and the rule that decides
 * who may use one. Stand-ins: the session, the runtime probe, the execution queue, and
 * the store and the service that hold the accounts themselves.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { getConnectorDescriptorBySlug } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

type Saved = { connectionId: string; providerConfigKey: string; userId: string };
const h = vi.hoisted(() => ({
  executed: [] as string[],
  saved: [] as { connectionId: string; providerConfigKey: string; userId: string }[],
  /** Accounts that are saved here, and that the service holding them no longer has. */
  gone: [] as string[],
  /** The service that holds the accounts does not answer. */
  down: false,
}));

vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: vi.fn(async () => null),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-run-enqueue")>()),
  enqueueAgentRun: vi.fn(async ({ runId }: { runId: string }) => {
    h.executed.push(runId);
    return { runId, jobId: runId, status: "queued" };
  }),
}));
vi.mock("../wayflow-preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../wayflow-preflight")>()),
  preflightWayflowAgent: vi.fn(async () => ({ code: "OK" })),
}));
vi.mock("@/lib/background-jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/background-jobs")>()),
  getRedisConnection: vi.fn(async () => ({ set: async () => "OK", exists: async () => 0, del: async () => 1 })),
  enqueueBackgroundJob: vi.fn(async () => undefined),
  ensureBackgroundJobRuntime: vi.fn(async () => ({
    queue: { getJob: async () => undefined, removeJobScheduler: async () => undefined, upsertJobScheduler: async () => undefined },
  })),
}));
vi.mock("@/lib/nango-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nango-system")>()),
  getPrimarySavedNangoConnections: ({ userId }: { userId: string }) => ({
    gmail: null,
    googleCalendar: null,
    youtube: null,
    linkedin: h.saved.find((saved) => saved.userId === userId) ?? null,
  }),
  getNangoSystem: () => ({ providerConfigKeys: { linkedin: "cinatra-linkedin" } }),
  listNangoConnectionAddressesForPreflight: async () =>
    h.down ? { state: "unknown", addresses: [] } : { state: "present", addresses: h.saved.filter((saved) => !h.gone.includes(saved.connectionId)) },
}));
vi.mock("@/lib/database-metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/database-metadata")>()),
  readConnectorConfigurationForPreflight: async () => ({ connections: { linkedin: h.saved } }),
}));

const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra";
const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb = typeof dbUrl === "string" && dbUrl.length > 0 && !isPlaceholderDbUrl(dbUrl);
// Core reads this account itself, under the package its catalog names for the slug.
const LINKEDIN = getConnectorDescriptorBySlug("linkedin-connector")?.packageId ?? "";

const orgs: string[] = [];
const people: string[] = [];
const installed: string[] = [];

async function sql(text: string, values: unknown[] = []) {
  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return (await client.query(text, values)).rows;
  } finally {
    await client.end();
  }
}

async function makePerson(org: string): Promise<string> {
  const id = `user-7883-${randomUUID()}`;
  people.push(id);
  await sql(
    `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'Example Person', $2, true, now(), now())`,
    [id, `${id}@example.com`],
  );
  await sql(
    `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'member', now())`,
    [`m-${id}`, org, id],
  );
  return id;
}

async function install(org: string, packageName: string, kind: "agent" | "connector"): Promise<string> {
  const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
  const id = randomUUID();
  await installExtensionManifest(
    {
      id, packageName, kind, organizationId: org, ownerLevel: "organization", ownerId: org,
      source: { type: "verdaccio", registryUrl: "http://localhost:4873", packageName, version: "1.0.0", integrity: "sha512-example" },
      requiredInProd: false, dependencies: [], manifestHash: null,
    } as never,
    { actor: { source: "dispatcher", userId: "u-7883" }, reason: "fixture of this test" },
  );
  installed.push(id);
  return id;
}

/** One saved LinkedIn account; `sharedWith` everybody of the organization, or one person. */
async function account(org: string, owner: string, sharedWith?: "everybody" | string) {
  const connectionId = `c-7883-${randomUUID()}`;
  const [{ id }] = await sql(
    `INSERT INTO "${SCHEMA}"."nango_connection" (organization_id, connector_package_id, connector_key, connection_id, owner_user_id)
     VALUES ($1, $2, 'linkedin', $3, $4) RETURNING id`,
    [org, LINKEDIN, connectionId, owner],
  );
  h.saved.push({ connectionId, providerConfigKey: "cinatra-linkedin", userId: owner } satisfies Saved);
  if (sharedWith === "everybody") {
    await sql(
      `INSERT INTO "${SCHEMA}"."extension_access_policy" (resource_kind, resource_id, policy) VALUES ('connection', $1, $2::jsonb)`,
      [id, JSON.stringify({ allowRunSharing: false, runListVisibility: ["workspace"], runDataVisibility: ["workspace"], runExecuteVisibility: ["workspace"] })],
    );
  } else if (sharedWith) {
    await sql(
      `INSERT INTO "${SCHEMA}"."extension_co_owners" (resource_kind, resource_id, user_id, granted_by) VALUES ('connection', $1, $2, $3)`,
      [id, sharedWith, owner],
    );
  }
}

const CASES = {
  "an own account": { starts: true, page: true, accounts: (org: string, me: string) => account(org, me) },
  "an own account that is saved, and that its provider no longer has": {
    starts: false,
    page: false,
    accounts: async (org: string, me: string) => {
      await account(org, me);
      h.gone.push(...h.saved.map((saved) => saved.connectionId));
    },
  },
  "one shared account": { starts: true, page: true, accounts: async (org: string) => account(org, await makePerson(org), "everybody") },
  "several shared accounts": {
    starts: false,
    page: "AmbiguousSharedConnectionError",
    accounts: async (org: string) => {
      await account(org, await makePerson(org), "everybody");
      await account(org, await makePerson(org), "everybody");
    },
  },
  "an account shared with somebody else": {
    starts: false,
    page: false,
    accounts: async (org: string) => account(org, await makePerson(org), await makePerson(org)),
  },
  "no account": { starts: false, page: false, accounts: async () => undefined },
} as const;

/** What the card of an agent that needs LinkedIn asks with. */
const CARD = {
  kind: "agent" as const,
  packageName: "@example-org/card",
  dependencies: [{ packageName: LINKEDIN, kind: "connector", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "*" }, requirement: "required" }] as never,
};

/** An organization of its own, with a person, their agent that needs LinkedIn, and the accounts. */
async function scene(accounts: (org: string, me: string) => Promise<unknown>) {
  const org = `org-7883-${randomUUID()}`;
  orgs.push(org);
  h.saved.length = 0;
  h.gone.length = 0;
  h.executed.length = 0;
  h.down = false;
  (await import("@/lib/authz/audit"))._resetDeniedCooldownForTests();
  await sql(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [org]);
  const me = await makePerson(org);
  const packageName = `@example-org/needs-linkedin-${randomUUID().slice(0, 8)}`;
  const connector = await install(org, LINKEDIN, "connector");
  const agent = await install(org, packageName, "agent");
  await sql(
    `INSERT INTO "${SCHEMA}"."extension_dependency_edge"
       (id, dependent_install_id, declared_package_name, declared_kind, edge_type, requirement, version_constraint, resolved_install_id)
     VALUES ($1, $2, $3, 'connector', 'runtime', 'required', '{"kind":"semver-range","range":"*"}', $4)`,
    [randomUUID(), agent, LINKEDIN, connector],
  );
  const { createAgentTemplate, createAgentRunPendingInput, readAgentRunById, transitionRunStatus } = await import("../store");
  const authority = { orgId: org, can: () => true } as never;
  const templateId = `t_${randomUUID()}`;
  await createAgentTemplate({
    id: templateId, name: packageName, packageName, sourceNl: "test", compiledPlan: [], inputSchema: {},
    approvalPolicy: { steps: [] }, orgId: org, creatorId: me,
  } as never);
  await accounts(org, me);

  const makeRun = async () => {
    const made = await createAgentRunPendingInput({ templateId, inputParams: {}, orgId: org, runBy: me } as never, authority);
    return (made as unknown as { id: string }).id;
  };
  const release = async (row: object) => {
    const { createOrUpdateRunTrigger } = await import("../trigger-store");
    const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
    const runId = await makeRun();
    await transitionRunStatus(runId, "pending_input", "armed", {}, authority);
    await createOrUpdateRunTrigger({ runId, timezone: "UTC", enabled: true, jobSchedulerId: `trigger-release-${runId}`, ...row } as never);
    const before = h.executed.length;
    await runAgentRunTriggerReleaseJob({ runId }, "stub-job-id");
    return { runId, started: h.executed.length > before, status: (await readAgentRunById(runId))?.status };
  };
  return {
    org,
    me,
    oneTime: () => release({ triggerType: "scheduled", scheduledAt: new Date(Date.now() - 1000) }),
    repeated: () => release({ triggerType: "recurring", cronExpression: "0 9 * * MON" }),
    rightAfterSetup: async () => {
      const { setRunTriggerForActor } = await import("../trigger-service");
      const before = h.executed.length;
      const answer = await setRunTriggerForActor({ userId: me, source: "ui" } as never, { runId: await makeRun(), triggerType: "immediate" } as never);
      return { started: h.executed.length > before, answer };
    },
    agentRun: async () => {
      const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
      const before = h.executed.length;
      const answer = await createAgentBuilderPrimitiveHandlers().agent_run({
        primitiveName: "agent_run",
        input: { packageName },
        actor: { actorType: "human", source: "ui", userId: me, orgId: org, platformRole: "member", orgRole: "member", orgWriteAuthority: authority } as never,
        mode: "deterministic",
      });
      return { started: h.executed.length > before, answer };
    },
    /** Why a schedule did not start its run, as the audit record says it. */
    whyNotStarted: (runId: string) =>
      vi.waitFor(async () => {
        // The release does not wait for the record. The same refusal of a person is then
        // held back for a minute; that is cleared here, for the next schedule.
        const audit = await import("@/lib/authz/audit");
        expect(audit._deniedCooldownSizesForTests().base).toBe(1);
        audit._resetDeniedCooldownForTests();
        const rows = await sql(
          `SELECT metadata FROM "${SCHEMA}"."audit_events" WHERE resource_type = 'agent_run' AND resource_id = $1 AND decision = 'denied'`,
          [runId],
        );
        return rows.map((row) => row.metadata as unknown);
      }, 10_000),
    refusals: async () =>
      Number((await sql(
        `SELECT count(*) AS n FROM "${SCHEMA}"."audit_events" WHERE organization_id = $1 AND resource_type = 'connection' AND decision = 'denied'`,
        [org],
      ))[0].n),
  };
}

beforeAll(async () => {
  // The app registers the connectors' readings when it starts.
  await import("@/lib/connector-readiness.server");
  if (process.env.CINATRA_TEST_DB_URL && !hasDb) throw new Error("the database of this suite is not reachable from the test");
});

afterAll(async () => {
  if (!hasDb) return;
  await sql(`DELETE FROM "${SCHEMA}"."agent_run_triggers" WHERE run_id IN (SELECT id FROM "${SCHEMA}"."agent_runs" WHERE org_id = ANY($1))`, [orgs]);
  await sql(`DELETE FROM "${SCHEMA}"."agent_runs" WHERE org_id = ANY($1)`, [orgs]);
  await sql(`DELETE FROM "${SCHEMA}"."agent_templates" WHERE org_id = ANY($1)`, [orgs]);
  await sql(`DELETE FROM "${SCHEMA}"."extension_dependency_edge" WHERE dependent_install_id = ANY($1)`, [installed]);
  const { deleteScopedCanonicalRow } = await import("@cinatra-ai/extensions/lifecycle-primitive");
  for (const id of installed) await deleteScopedCanonicalRow(id);
  for (const table of ["extension_access_policy", "extension_co_owners"]) {
    await sql(`DELETE FROM "${SCHEMA}"."${table}" WHERE resource_kind = 'connection' AND resource_id IN (SELECT id::text FROM "${SCHEMA}"."nango_connection" WHERE organization_id = ANY($1))`, [orgs]);
  }
  await sql(`DELETE FROM "${SCHEMA}"."nango_connection" WHERE organization_id = ANY($1)`, [orgs]);
  await sql(`DELETE FROM "${SCHEMA}"."notifications" WHERE user_id = ANY($1)`, [people]);
  await sql(`DELETE FROM public."organization" WHERE id = ANY($1)`, [orgs]);
  await sql(`DELETE FROM public."user" WHERE id = ANY($1)`, [people]);
});

describe.skipIf(!hasDb)("every way to start accepts the connection the run would use (cinatra#7883)", () => {
  it.each(Object.entries(CASES))("%s #7883", async (_name, { starts, page, accounts }) => {
    const s = await scene(accounts);

    // A schedule that does not start must say that this connection is the reason.
    const missingAccount = [{ via: "trigger-fire", reason: "AGENT_REQUIRED_CONNECTORS_UNCONFIGURED", connectors: [LINKEDIN] }];
    const oneTime = await s.oneTime();
    expect(oneTime).toMatchObject({ started: starts, status: starts ? "queued" : "armed" });
    if (!starts) expect(await s.whyNotStarted(oneTime.runId)).toEqual(missingAccount);
    const repeated = await s.repeated();
    expect(repeated.started).toBe(starts);
    if (!starts) expect(await s.whyNotStarted(repeated.runId)).toEqual(missingAccount);

    const setup = await s.rightAfterSetup();
    expect(setup).toMatchObject({ started: starts, answer: { ok: starts } });
    if (!starts) expect(setup.answer).toMatchObject({ error: expect.stringContaining("LinkedIn") });

    const tool = await s.agentRun();
    expect(tool.started).toBe(starts);
    if (!starts) expect(tool.answer).toMatchObject({ code: "AGENT_REQUIRED_CONNECTORS_UNCONFIGURED", unconfiguredConnectors: [{ packageName: LINKEDIN }] });

    // Asking is no use of a connection: it leaves no refusal behind.
    expect(await s.refusals()).toBe(0);

    // The start on the page of the agent gives the same answer. Several accounts are
    // refused by name; any other error is a failure of the test.
    const { AmbiguousSharedConnectionError, hasRequiredConnectorConnectionForUse } = await import("@/lib/connection-use-gate");
    const { buildActorContextFromRun } = await import("@/lib/authz/build-actor-context-from-run");
    const actor = await buildActorContextFromRun({ id: "page", runBy: s.me, orgId: s.org });
    const answer = await hasRequiredConnectorConnectionForUse({ packageId: LINKEDIN, actor }).catch((error: unknown) => {
      if (error instanceof AmbiguousSharedConnectionError) return "AmbiguousSharedConnectionError";
      throw error;
    });
    expect(answer).toBe(page);
  }, 60_000);

  it("a shared account that cannot be read is not reported as missing #7883", async () => {
    const s = await scene(CASES["one shared account"].accounts);
    h.down = true;
    expect((await s.oneTime()).started).toBe(true);
  }, 60_000);

  it("a notice of one organization is not taken for one of another whose id looks alike #7883", async () => {
    const s = await scene(async () => undefined);
    const { syncAgentConfigurationNeedsNotifications } = await import("@/lib/agent-configuration-needs-notifications");
    const gatedAgents = [{
      agentPackageName: "@example-org/needs-linkedin", agentDisplayName: "Example Agent",
      connectors: [{ displayName: "LinkedIn", packageName: LINKEDIN, settingsHref: "/connectors" }],
    }];
    const notices = async () =>
      (await sql(`SELECT dedupe_key FROM "${SCHEMA}"."notifications" WHERE user_id = $1 ORDER BY dedupe_key`, [s.me])).map((row) => row.dedupe_key);
    const [mine, other] = ["org_1", "orgX1"].map((org) => `agent-config-needs:${org}:@example-org/needs-linkedin`);

    // An underscore stands for any character in a pattern, so "org_1" would match "orgX1".
    await syncAgentConfigurationNeedsNotifications({ userId: s.me, organizationId: "orgX1", gatedAgents });
    await syncAgentConfigurationNeedsNotifications({ userId: s.me, organizationId: "org_1", gatedAgents });
    expect((await notices()).sort()).toEqual([mine, other].sort());
    await syncAgentConfigurationNeedsNotifications({ userId: s.me, organizationId: "org_1", gatedAgents: [] });
    expect(await notices()).toEqual([other]);
  }, 60_000);

  it("a card of an agent stays clear with an own account that cannot be read #7883", async () => {
    const s = await scene(CASES["an own account"].accounts);
    h.down = true;
    const { resolveConfigurationNeedsForAgents } = await import("@/lib/configuration-needs.server");
    expect(await resolveConfigurationNeedsForAgents([CARD], { userId: s.me, runOrganizationId: s.org })).toEqual({});
    expect((await s.oneTime()).started).toBe(true);
  }, 60_000);

  it("a card of an agent is clear with a shared account, and the Connectors page still says not connected #7883", async () => {
    const s = await scene(CASES["one shared account"].accounts);
    const { resolveConfigurationNeedsForAgents } = await import("@/lib/configuration-needs.server");
    const { resolveConnectorBadgeState } = await import("@/lib/connectors-registry.server");
    expect(await resolveConfigurationNeedsForAgents([CARD], { userId: s.me, runOrganizationId: s.org })).toEqual({});
    expect(await resolveConnectorBadgeState(LINKEDIN, { userId: s.me })).toEqual({ connected: false });
  }, 60_000);
});
