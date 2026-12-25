/**
 * cinatra#6433: a person's standing consent for the writes of agent runs through one connector in one scope, against a
 * real Postgres and the canonical bootstrap DDL, through the real tool boundary: which run and connector it covers,
 * which it does not, what the record of the write names, and that it ends when it is taken back.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration run-write-consent-6433
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { WORKSPACE_SCOPE_SENTINEL } from "@/lib/assignment-scope";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_run_write_consent_6433";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const [ORG, OTHER_ORG] = ["org-6433", "org-6433-other"];
const [PERSON, COLLEAGUE] = ["person-6433", "colleague-6433"];
const [CONNECTOR, OTHER_CONNECTOR] = ["@acme/made-up-connector", "@acme/other-made-up-connector"];
const TOOL = "made_up_record_update";
const [WRITE, PUBLISH, BARE, BARE_PUBLISH, OPTIONAL] = ["write_step", "publish_step", "bare_step", "bare_publish_step", "optional_step"];
const REFUSED = "outward_effect_requires_recorded_decision";
const dispatchOf = (orgId: string) => ({ orgId, can: (c: string) => c === "run.execute" || c === "run.complete" }) as never;

vi.mock("@/lib/authz/inventory-augment", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  lookupPrimitiveClassification: () => ({ resourceType: "agent_run", action: "execute", status: "enforced" }),
}));

const step = (id: string, cinatra: object) => ({ component_type: "ApiNode", id, name: id,
  url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {}, metadata: { cinatra } });
const FLOW = JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", id: "flow", name: "flow",
  start_node: { $component_ref: "start" }, nodes: ["start", WRITE, PUBLISH, BARE, BARE_PUBLISH, OPTIONAL, "end"].map((id) => ({ $component_ref: id })),
  control_flow_connections: [], data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    [WRITE]: step(WRITE, { tools: [TOOL] }),
    [PUBLISH]: step(PUBLISH, { publishes: true, tools: [TOOL] }),
    // Two steps that declare no tools, one of them publishing, and one that may fail while the run goes on.
    [BARE]: step(BARE, {}),
    [BARE_PUBLISH]: step(BARE_PUBLISH, { publishes: true }),
    [OPTIONAL]: step(OPTIONAL, { tools: [TOOL], optional: { tolerates: ["could_not_run"], defaults: {} } }),
    end: { component_type: "EndNode", id: "end", name: "end" } } });

const NESTED = "nested_step";
const ref = (id: string) => ({ $component_ref: id });
/** A flow whose one model step sits in a subflow of a top-level node, which publishes unless `node` says otherwise. */
function nestedFlow(over: { step?: object; flow?: object; node?: object; byBareId?: object }): string {
  const inner = { component_type: "Flow", id: "write-flow", name: "write-flow", nodes: [ref(NESTED)] };
  return JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", id: "flow", name: "flow",
    start_node: ref("start"), nodes: ["start", "write_node", "end"].map(ref), control_flow_connections: [], data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start" },
      end: { component_type: "EndNode", id: "end", name: "end" },
      write_node: { component_type: "FlowNode", id: "write_node", name: "write_node", subflow: ref("subflow"),
        metadata: { cinatra: over.node ?? { publishes: true } } },
      subflow: { component_type: "Flow", id: "subflow", name: "subflow", nodes: over.byBareId ? ["way"] : [ref(NESTED)],
        metadata: { cinatra: over.flow ?? {} },
        $referenced_components: { [NESTED]: step(NESTED, over.step ?? {}), ...(over.byBareId ? { "write-flow": inner,
          way: { component_type: "FlowNode", id: "way", name: "way", subflow: "write-flow", metadata: { cinatra: over.byBareId } } } : {}) } },
    } });
}

type Scope = { scopeKind: string; scopeId: string };
type Run = { id: string; org: string; person: string; proof: Record<string, string> };

let admin: Client;
let serde: typeof import("../agent-run-serde");
let dbMod: typeof import("../db");
let mint: typeof import("@/lib/org-write/run-authority-mint");
let boundary: typeof import("@/lib/authz/mcp-boundary");
let store: typeof import("@/lib/agent-run-write-consent-store");
let registry: typeof import("@/lib/extension-capabilities-registry");
let snapshots: typeof import("../assignment-scope-snapshot");
const owners = new Map<string, object>();

/** A running run of `person`, with its bound flow and the scopes it recorded when it was created. */
async function seedRun(over: { flow?: string; org?: string; projectId?: string; teamIds?: string[]; person?: string; snapshot?: string | null } = {}): Promise<Run> {
  const [org, person] = [over.org ?? ORG, over.person ?? PERSON];
  const [id, ctx, attempt] = [`run-${randomUUID()}`, `ctx-${randomUUID()}`, randomUUID()];
  const snapshot = over.snapshot !== undefined ? over.snapshot : snapshots.serializeAssignmentScopeSnapshot(
    snapshots.buildAssignmentScopeSnapshot({ orgId: org, projectId: over.projectId, teamIds: over.teamIds ?? [],
      originatingHumanUserId: person } as never));
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id,
      a2a_context_id, execution_deadline_at, assignment_scope_snapshot)
    VALUES ($1, 'tpl-6433', $2, 'running', '{}', $3, $4, $5, now() + interval '1 hour', $6::jsonb)`,
  [id, org, person, attempt, ctx, snapshot]);
  const policy = serde.createRunStepToolPolicy({ contextId: ctx, rawSource: over.flow ?? FLOW });
  await serde.bindRunStepToolPolicy({ orgId: org, runId: id, executionAttemptId: attempt, policy, authority: dispatchOf(org) });
  return { id, org, person, proof: { contextId: ctx, stepId: WRITE, executionAttemptId: attempt, sourceSha256: policy.sourceSha256,
    executedSourceSha256: policy.executedSourceSha256, declarationSourceSha256: policy.declarationSourceSha256 } };
}

const authorityOf = (run: Run) =>
  mint.mintRunWriteAuthorityForMcp({ runId: run.id, orgId: run.org, executionAttemptId: run.proof.executionAttemptId! });

/** One write of the run, by its own person, through the real boundary: "admitted", or the refusal's own code. */
async function write(run: Run, over: { connector?: string; stepId?: string; tool?: string; owner?: object; authority?: unknown } = {}): Promise<string> {
  const stepId = over.stepId ?? WRITE;
  const authority = over.authority ?? await authorityOf(run);
  const decision = await boundary.enforceMcpBoundary({
    primitiveName: over.tool ?? TOOL, delegatedRestricted: false, declaresOutward: true,
    outwardOwner: over.owner ?? owners.get(over.connector ?? CONNECTOR), toolArguments: {},
    ctx: { runId: run.id, orgId: run.org, userId: run.person, verifiedStepId: stepId,
      verifiedExecutedSource: { ...run.proof, stepId }, orgWriteAuthority: authority },
  } as never);
  return decision.allowed ? "admitted" : (decision as { reason: string }).reason.replace(`${REFUSED}:`, "");
}

async function give(run: Run, scope: Scope, person = PERSON, connectorPackage = CONNECTOR) {
  const given = await store.giveWriteConsent({ runId: run.id, orgId: run.org, scope, connectorPackage, person });
  if (!given.ok) throw new Error(`not given: ${given.reason}`);
  return given.consent;
}
/** The consent that covers the run's writes, read as the boundary reads it: in a transaction. */
const find = async (run: Run, connectorPackage = CONNECTOR) => {
  const { rows: [{ snapshot }] } = await admin.query(`SELECT assignment_scope_snapshot AS snapshot FROM ${S}."agent_runs" WHERE id = $1`, [run.id]);
  return dbMod.db.transaction((tx) => store.findWriteConsent(tx, { orgId: run.org, assignmentScopeSnapshot: snapshot, connectorPackage }));
};
const records = async (run: Run) => (await admin.query(
  `SELECT decision, operation, metadata FROM ${S}."audit_events" WHERE run_id = $1 AND metadata->>'via' = 'standing_consent'`, [run.id])).rows;

const project = (scopeId = `project-${randomUUID()}`): Scope => ({ scopeKind: "project", scopeId });
const NOT_ASKED = "action_decision_node_not_publishing";

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
  await admin.query(`CREATE SCHEMA ${S}`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  for (const org of [ORG, OTHER_ORG]) {
    await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [org]);
  }
  serde = await import("../agent-run-serde");
  dbMod = await import("../db");
  snapshots = await import("../assignment-scope-snapshot");
  mint = await import("@/lib/org-write/run-authority-mint");
  boundary = await import("@/lib/authz/mcp-boundary");
  store = await import("@/lib/agent-run-write-consent-store");
  registry = await import("@/lib/extension-capabilities-registry");
  for (const packageName of [CONNECTOR, OTHER_CONNECTOR]) {
    const loadedIdentity = registry.recordLoadedExtensionIdentity({ packageName, version: "1.0.0", installId: `install-${packageName}`, digest: "sha256:abc" });
    owners.set(packageName, { kind: "extension-default", packageName, version: "1.0.0", name: TOOL, loadedIdentity });
  }
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});

describe.skipIf(!HAS_DB)("a write of a run with a standing consent", () => {
  it("is admitted, and its record names the scope, the person and the time of the consent", async () => {
    const scope = project();
    const run = await seedRun({ projectId: scope.scopeId });
    expect(await write(run)).toBe(NOT_ASKED);
    const consent = await give(run, scope);
    expect(await write(run)).toBe("admitted");
    expect(await records(run)).toEqual([{ decision: "allowed", operation: TOOL, metadata: expect.objectContaining({
      connectorPackage: CONNECTOR, consentId: consent.id, consentScopeKind: "project", consentScopeId: scope.scopeId,
      consentGivenBy: PERSON, consentGivenAt: consent.givenAt, stepId: WRITE, stepDeclaresTools: true }) }]);
  });

  it("is admitted in a step that declares no tools, and its record says so", async () => {
    const scope = project();
    const run = await seedRun({ projectId: scope.scopeId });
    expect(await write(run, { stepId: BARE })).toBe("action_decision_step_undeclared");
    await give(run, scope);
    expect(await write(run, { stepId: BARE })).toBe("admitted");
    expect((await records(run)).map((r) => r.metadata)).toEqual([expect.objectContaining({ stepId: BARE, stepDeclaresTools: false })]);
  });

  it("holds for a later run of the same scope, started by another person", async () => {
    const scope = project();
    const consent = await give(await seedRun({ projectId: scope.scopeId }), scope);
    const later = await seedRun({ projectId: scope.scopeId, person: COLLEAGUE });
    expect(await write(later)).toBe("admitted");
    const { rows } = await admin.query(`SELECT r.run_by, a.actor_principal_id, a.metadata->>'consentGivenBy' AS given_by, a.metadata->>'consentId' AS consent
      FROM ${S}."audit_events" a JOIN ${S}."agent_runs" r ON r.id = a.run_id WHERE a.run_id = $1 AND a.metadata->>'via' = 'standing_consent'`, [later.id]);
    expect(rows).toEqual([{ run_by: COLLEAGUE, actor_principal_id: COLLEAGUE, given_by: PERSON, consent: consent.id }]);
  });

  it("is asked for again through another connector, and in another scope", async () => {
    const scope = project();
    const run = await seedRun({ projectId: scope.scopeId });
    await give(run, scope);
    expect(await write(run, { connector: OTHER_CONNECTOR })).toBe(NOT_ASKED);
    expect(await write(await seedRun({ projectId: project().scopeId }))).toBe(NOT_ASKED);
    expect(await write(await seedRun())).toBe(NOT_ASKED);
  });

  it("given for a person's own runs covers no run of another person, not even in the same project", async () => {
    const person = `person-${randomUUID()}`;
    const scope = project();
    const own = await seedRun({ projectId: scope.scopeId, person });
    await give(own, { scopeKind: "user", scopeId: person }, person);
    expect(await write(own)).toBe("admitted");
    expect(await write(await seedRun({ projectId: scope.scopeId, person: COLLEAGUE }))).toBe(NOT_ASKED);
  });

  it("is looked up while the run is held: the run cannot be stopped between that and its admission", async () => {
    const scope = project();
    const run = await seedRun({ projectId: scope.scopeId });
    const [giver, stopper] = [new Client({ connectionString: DB_URL }), new Client({ connectionString: DB_URL })];
    await Promise.all([giver.connect(), stopper.connect()]);
    try {
      const pidOf = async (client: Client) => (await client.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid as number;
      const [giverPid, stopperPid] = [await pidOf(giver), await pidOf(stopper)];
      const blockedBy = async (pid: number) =>
        (await admin.query(`SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`, [pid])).rows.map((r) => r.pid as number);
      // The lookup waits for the table; meanwhile someone stops the run, and only then is the consent given.
      await giver.query("BEGIN");
      await giver.query(`LOCK TABLE ${S}."agent_run_write_consent" IN ACCESS EXCLUSIVE MODE`);
      const authority = await authorityOf(run);
      const writing = write(run, { authority });
      await expect.poll(() => blockedBy(giverPid), { timeout: 10_000 }).toHaveLength(1);
      const [writerPid] = await blockedBy(giverPid);
      let stopped = false;
      const stopping = stopper.query(`UPDATE ${S}."agent_runs" SET status = 'stopped' WHERE id = $1`, [run.id]).then(() => { stopped = true; });
      await expect.poll(async () => stopped || (await blockedBy(writerPid!)).includes(stopperPid), { timeout: 10_000 }).toBe(true);
      expect(stopped).toBe(false);
      await giver.query(`INSERT INTO ${S}."agent_run_write_consent" (id, org_id, scope_kind, scope_id, connector_package, given_by)
        VALUES ($1, $2, 'project', $3, $4, $5)`, [`c-${randomUUID()}`, ORG, scope.scopeId, CONNECTOR, PERSON]);
      await giver.query("COMMIT");
      expect(await writing).toBe("admitted");
      await stopping;
      expect(await write(run, { authority })).toBe("action_run_source_stale");
    } finally {
      await Promise.all([giver.end(), stopper.end()]);
    }
  });

  it("is no longer found when it is being taken back at the moment of the write", async () => {
    const scope = project();
    const run = await seedRun({ projectId: scope.scopeId });
    const consent = await give(run, scope);
    const taker = new Client({ connectionString: DB_URL });
    await taker.connect();
    try {
      const { pid } = (await taker.query(`SELECT pg_backend_pid() AS pid`)).rows[0];
      await taker.query("BEGIN");
      await taker.query(`UPDATE ${S}."agent_run_write_consent" SET ended_by = $2, ended_at = now() WHERE id = $1`, [consent.id, COLLEAGUE]);
      const writing = write(run);
      await expect.poll(async () => (await admin.query(`SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`, [pid])).rowCount,
        { timeout: 10_000 }).toBe(1);
      await taker.query("COMMIT");
      expect(await writing).toBe(NOT_ASKED);
    } finally {
      await taker.end();
    }
  });

  it("is asked for again once the consent was taken back; a new consent is a new record", async () => {
    const scope = project();
    const run = await seedRun({ projectId: scope.scopeId });
    const consent = await give(run, scope);
    expect(await store.endWriteConsent({ id: consent.id, orgId: ORG, scope: project(), person: COLLEAGUE })).toBe(false);
    expect(await write(run)).toBe("admitted");
    expect(await store.endWriteConsent({ id: consent.id, orgId: ORG, scope, person: COLLEAGUE })).toBe(true);
    expect(await write(run)).toBe(NOT_ASKED);
    expect(await store.endWriteConsent({ id: consent.id, orgId: ORG, scope, person: COLLEAGUE })).toBe(false);
    expect((await give(run, scope)).id).not.toBe(consent.id);
    const { rows } = await admin.query(`SELECT given_by, ended_by, ended_at FROM ${S}."agent_run_write_consent" WHERE id = $1`, [consent.id]);
    expect(rows).toEqual([{ given_by: PERSON, ended_by: COLLEAGUE, ended_at: expect.any(Date) }]);
  });

  it("names the finest scope of the run that has a consent", async () => {
    const scope = project();
    const team = { scopeKind: "team", scopeId: `team-${randomUUID()}` };
    const run = await seedRun({ projectId: scope.scopeId, teamIds: [team.scopeId] });
    await give(run, team);
    expect((await find(run))?.scope).toEqual(team);
    await give(run, scope);
    expect((await find(run))?.scope).toEqual(scope);
  });
});

describe.skipIf(!HAS_DB)("a standing consent never stands in for", () => {
  /** A run whose connector has a consent in its project. */
  async function covered(): Promise<Run> {
    const scope = project();
    const run = await seedRun({ projectId: scope.scopeId });
    await give(run, scope);
    return run;
  }

  it("the decision of a publishing step", async () => {
    const run = await covered();
    expect(await write(run, { stepId: PUBLISH })).toBe("action_person_decision_missing");
    // A publishing step that lists no tools has a decision of its own all the same.
    expect(await write(run, { stepId: BARE_PUBLISH })).toBe("action_decision_step_undeclared");
  });

  it("the decision of a publishing node around the step, whatever the step or a node on the way declares", async () => {
    const optional = { tolerates: ["could_not_run"], defaults: {} };
    const cases: Array<[string, string, string]> = [
      ["the step lists its tool", nestedFlow({ step: { tools: [TOOL] } }), "action_person_decision_missing"],
      ["the step lists no tools", nestedFlow({}), "action_decision_step_undeclared"],
      ["the step is optional", nestedFlow({ step: { tools: [TOOL], optional } }), NOT_ASKED],
      ["the flow around the step is optional", nestedFlow({ step: { tools: [TOOL] }, flow: { optional } }), NOT_ASKED],
      ["the publishing node is optional", nestedFlow({ step: { tools: [TOOL] }, node: { publishes: true, optional } }), NOT_ASKED],
      ["an optional node by a bare id is on the way", nestedFlow({ step: { tools: [TOOL] }, byBareId: { optional } }), NOT_ASKED],
    ];
    for (const [where, flow, refusal] of cases) {
      const scope = project();
      const run = await seedRun({ projectId: scope.scopeId, flow });
      await give(run, scope);
      expect(await write(run, { stepId: NESTED }), where).toBe(refusal);
      expect(await records(run), where).toEqual([]);
    }
    // The same step inside a node that does not publish is covered.
    const scope = project();
    const run = await seedRun({ projectId: scope.scopeId, flow: nestedFlow({ step: { tools: [TOOL] }, node: {} }) });
    await give(run, scope);
    expect(await write(run, { stepId: NESTED })).toBe("admitted");
  });

  it("the refusal of a step that may fail while the run goes on", async () => {
    expect(await write(await covered(), { stepId: OPTIONAL })).toBe(NOT_ASKED);
  });

  it("a tool that a run is never given", async () => {
    const run = await covered();
    for (const tool of ["agent_run_resume", "approvals_decide", "agent_creation_request_decide", "permissions_members_invite"]) {
      expect(await write(run, { tool }), tool).toBe(REFUSED);
    }
  });

  it("a tool the step does not list, and a run that no longer runs", async () => {
    const run = await covered();
    expect(await write(run, { tool: "made_up_other_update" })).toBe("step_tool_not_declared");
    const authority = await authorityOf(run);
    expect(authority).toBeDefined();
    expect(await write(run, { authority })).toBe("admitted");
    await admin.query(`UPDATE ${S}."agent_runs" SET status = 'stopped' WHERE id = $1`, [run.id]);
    // The authority the run was given while it ran writes nothing any more, and a new one is not given.
    expect(await write(run, { authority })).toBe("action_run_source_stale");
    expect(await authorityOf(run)).toBeUndefined();
    expect(await write(run)).toBe("action_write_authority_missing");
  });

  it("a tool of the host itself", async () => {
    const plan = await import("@cinatra-ai/mcp-server/capability-plan");
    const run = await seedRun();
    await admin.query(`INSERT INTO ${S}."agent_run_write_consent" (id, org_id, scope_kind, scope_id, connector_package, given_by)
      VALUES ($1, $2, 'user', $3, $4, $3)`, [`c-${randomUUID()}`, ORG, PERSON, plan.HOST_PRIMITIVE_OWNER_PACKAGE]);
    expect(await write(run, { owner: { kind: "host", packageName: plan.HOST_PRIMITIVE_OWNER_PACKAGE, version: plan.HOST_PRIMITIVE_RELEASE_VERSION } }))
      .toBe(NOT_ASKED);
  });

  it("the record of the write: no record, no write", async () => {
    const run = await covered();
    await admin.query(`ALTER TABLE ${S}."audit_events" RENAME TO "audit_events_away"`);
    try {
      expect(await write(run)).not.toBe("admitted");
    } finally {
      await admin.query(`ALTER TABLE ${S}."audit_events_away" RENAME TO "audit_events"`);
    }
    expect(await write(run)).toBe("admitted");
  });
});

describe.skipIf(!HAS_DB)("who may give a standing consent, and where", () => {
  const ask = (run: Run, scope: Scope, person: string, orgId = run.org) =>
    store.giveWriteConsent({ runId: run.id, orgId, scope, connectorPackage: OTHER_CONNECTOR, person });

  it("only in a scope the run recorded", async () => {
    const run = await seedRun();
    expect(await ask(run, project(), PERSON)).toEqual({ ok: false, reason: "scope_not_of_run" });
    expect(await ask(run, { scopeKind: "organization", scopeId: OTHER_ORG }, PERSON)).toEqual({ ok: false, reason: "scope_not_of_run" });
    expect(await ask(run, { scopeKind: "organization", scopeId: ORG }, PERSON, OTHER_ORG)).toEqual({ ok: false, reason: "run_not_found" });
  });

  it("in a personal scope only its own person", async () => {
    const person = `person-${randomUUID()}`;
    const run = await seedRun({ person });
    const scope = { scopeKind: "user", scopeId: person };
    expect(await ask(run, scope, COLLEAGUE)).toEqual({ ok: false, reason: "scope_of_another_person" });
    expect((await ask(run, scope, person)).ok).toBe(true);
    expect(await write(run, { connector: OTHER_CONNECTOR })).toBe("admitted");
  });

  it("once: the same consent from two people at the same time is one record", async () => {
    const scope = project();
    const run = await seedRun({ projectId: scope.scopeId });
    const both = await Promise.all([give(run, scope, PERSON), give(run, scope, COLLEAGUE)]);
    expect(both[0]).toEqual(both[1]);
    expect(await store.listWriteConsents({ orgId: ORG, scope })).toEqual([both[0]]);
    expect(await store.listWriteConsents({ orgId: OTHER_ORG, scope })).toEqual([]);
  });

  it("once for the whole workspace: two organizations give one consent there, and either takes it back for both", async () => {
    const scope = { scopeKind: "workspace", scopeId: WORKSPACE_SCOPE_SENTINEL };
    const connectorPackage = "@acme/third-made-up-connector";
    const [here, there] = [await seedRun(), await seedRun({ org: OTHER_ORG, person: COLLEAGUE })];
    const both = await Promise.all([give(here, scope, PERSON, connectorPackage), give(there, scope, COLLEAGUE, connectorPackage)]);
    expect(both[0]).toEqual(both[1]);
    const found = (run: Run) => find(run, connectorPackage);
    expect([await found(here), await found(there)]).toEqual([both[0], both[0]]);
    for (const orgId of [ORG, OTHER_ORG]) {
      expect((await store.listWriteConsents({ orgId, scope })).filter((c) => c.connectorPackage === connectorPackage)).toEqual([both[0]]);
    }
    // The organization that did not give it takes it back.
    const orgId = both[0].orgId === ORG ? OTHER_ORG : ORG;
    expect(await store.endWriteConsent({ id: both[0].id, orgId, scope, person: PERSON })).toBe(true);
    expect([await found(here), await found(there)]).toEqual([null, null]);
  });

  it.each(["user", "project", "team"])("per organization in a %s scope: given, found, listed and taken back there only", async (scopeKind) => {
    const scope = { scopeKind, scopeId: scopeKind === "user" ? PERSON : `${scopeKind}-${randomUUID()}` };
    const connectorPackage = `@acme/made-up-connector-of-a-${scopeKind}`;
    const at = scopeKind === "project" ? { projectId: scope.scopeId } : scopeKind === "team" ? { teamIds: [scope.scopeId] } : {};
    const [here, there] = [await seedRun(at), await seedRun({ ...at, org: OTHER_ORG })];
    const found = (run: Run) => find(run, connectorPackage);
    const listed = async (orgId: string) =>
      (await store.listWriteConsents({ orgId, scope })).filter((c) => c.connectorPackage === connectorPackage);
    const mine = await give(here, scope, PERSON, connectorPackage);
    expect(await found(there)).toBeNull();
    const theirs = await give(there, scope, PERSON, connectorPackage);
    expect([await listed(ORG), await listed(OTHER_ORG)]).toEqual([[mine], [theirs]]);
    expect(await store.endWriteConsent({ id: mine.id, orgId: OTHER_ORG, scope, person: PERSON })).toBe(false);
    expect(await store.endWriteConsent({ id: mine.id, orgId: ORG, scope, person: PERSON })).toBe(true);
    expect([await found(here), await found(there)]).toEqual([null, theirs]);
  });

  it("a run whose record of its scopes cannot be read has none: no consent is given in it or covers it", async () => {
    const organization = { scopeKind: "organization", scopeId: ORG };
    const workspace = { scopeKind: "workspace", scopeId: WORKSPACE_SCOPE_SENTINEL };
    const recorded = await seedRun();
    await give(recorded, organization, PERSON, OTHER_CONNECTOR);
    await give(recorded, workspace, PERSON, OTHER_CONNECTOR);
    expect(await write(recorded, { connector: OTHER_CONNECTOR })).toBe("admitted");
    for (const snapshot of [null, JSON.stringify({ version: 99, orgId: ORG })]) {
      const run = await seedRun({ snapshot });
      expect(await ask(run, organization, PERSON)).toEqual({ ok: false, reason: "scope_not_of_run" });
      expect(await write(run, { connector: OTHER_CONNECTOR })).toBe(NOT_ASKED);
    }
    // A workspace consent covers the runs of every organization, an organization's own only its runs.
    const elsewhere = await seedRun({ org: OTHER_ORG });
    expect(await write(elsewhere, { connector: OTHER_CONNECTOR })).toBe("admitted");
    const [open] = (await store.listWriteConsents({ orgId: ORG, scope: workspace })).filter((c) => c.connectorPackage === OTHER_CONNECTOR);
    await store.endWriteConsent({ id: open.id, orgId: ORG, scope: workspace, person: PERSON });
    expect(await write(elsewhere, { connector: OTHER_CONNECTOR })).toBe(NOT_ASKED);
    expect(await write(recorded, { connector: OTHER_CONNECTOR })).toBe("admitted");
  });
});
