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

type Scope = { scopeKind: string; scopeId: string };
type Run = { id: string; org: string; proof: Record<string, string> };

let admin: Client;
let serde: typeof import("../agent-run-serde");
let dbMod: typeof import("../db");
let mint: typeof import("@/lib/org-write/run-authority-mint");
let boundary: typeof import("@/lib/authz/mcp-boundary");
let store: typeof import("@/lib/agent-run-write-consent-store");
let registry: typeof import("@/lib/extension-capabilities-registry");
let snapshots: typeof import("../assignment-scope-snapshot");
const owners = new Map<string, object>();

/** A running run with its bound flow and the scopes it recorded when it was created. */
async function seedRun(over: { org?: string; projectId?: string; teamIds?: string[]; person?: string; snapshot?: string | null } = {}): Promise<Run> {
  const org = over.org ?? ORG;
  const [id, ctx, attempt] = [`run-${randomUUID()}`, `ctx-${randomUUID()}`, randomUUID()];
  const snapshot = over.snapshot !== undefined ? over.snapshot : snapshots.serializeAssignmentScopeSnapshot(
    snapshots.buildAssignmentScopeSnapshot({ orgId: org, projectId: over.projectId, teamIds: over.teamIds ?? [],
      originatingHumanUserId: over.person ?? PERSON } as never));
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id,
      a2a_context_id, execution_deadline_at, assignment_scope_snapshot)
    VALUES ($1, 'tpl-6433', $2, 'running', '{}', $3, $4, $5, now() + interval '1 hour', $6::jsonb)`,
  [id, org, PERSON, attempt, ctx, snapshot]);
  const policy = serde.createRunStepToolPolicy({ contextId: ctx, rawSource: FLOW });
  await serde.bindRunStepToolPolicy({ orgId: org, runId: id, executionAttemptId: attempt, policy, authority: dispatchOf(org) });
  return { id, org, proof: { contextId: ctx, stepId: WRITE, executionAttemptId: attempt, sourceSha256: policy.sourceSha256,
    executedSourceSha256: policy.executedSourceSha256, declarationSourceSha256: policy.declarationSourceSha256 } };
}

/** One write of the run through the real boundary: "admitted", or the refusal's own code. */
async function write(run: Run, over: { connector?: string; stepId?: string; tool?: string; owner?: object } = {}): Promise<string> {
  const stepId = over.stepId ?? WRITE;
  const authority = await mint.mintRunWriteAuthorityForMcp({ runId: run.id, orgId: run.org, executionAttemptId: run.proof.executionAttemptId! });
  const decision = await boundary.enforceMcpBoundary({
    primitiveName: over.tool ?? TOOL, delegatedRestricted: false, declaresOutward: true,
    outwardOwner: over.owner ?? owners.get(over.connector ?? CONNECTOR), toolArguments: {},
    ctx: { runId: run.id, orgId: run.org, userId: PERSON, verifiedStepId: stepId,
      verifiedExecutedSource: { ...run.proof, stepId }, orgWriteAuthority: authority },
  } as never);
  return decision.allowed ? "admitted" : (decision as { reason: string }).reason.replace(`${REFUSED}:`, "");
}

async function give(run: Run, scope: Scope, person = PERSON, connectorPackage = CONNECTOR) {
  const given = await store.giveWriteConsent({ runId: run.id, orgId: run.org, scope, connectorPackage, person });
  if (!given.ok) throw new Error(`not given: ${given.reason}`);
  return given.consent;
}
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
    await give(await seedRun({ projectId: scope.scopeId }), scope);
    expect(await write(await seedRun({ projectId: scope.scopeId, person: COLLEAGUE }))).toBe("admitted");
  });

  it("is asked for again through another connector, and in another scope", async () => {
    const scope = project();
    const run = await seedRun({ projectId: scope.scopeId });
    await give(run, scope);
    expect(await write(run, { connector: OTHER_CONNECTOR })).toBe(NOT_ASKED);
    expect(await write(await seedRun({ projectId: project().scopeId }))).toBe(NOT_ASKED);
    expect(await write(await seedRun())).toBe(NOT_ASKED);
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
    const find = () => store.findWriteConsentForRun({ runId: run.id, orgId: ORG, connectorPackage: CONNECTOR });
    await give(run, team);
    expect((await find())?.scope).toEqual(team);
    await give(run, scope);
    expect((await find())?.scope).toEqual(scope);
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
    const authority = await mint.mintRunWriteAuthorityForMcp({ runId: run.id, orgId: run.org, executionAttemptId: run.proof.executionAttemptId! });
    expect(authority).toBeDefined();
    await admin.query(`UPDATE ${S}."agent_runs" SET status = 'stopped' WHERE id = $1`, [run.id]);
    expect(await write(run)).not.toBe("admitted");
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

  it("a run without a record of its scopes has its organization and the workspace only", async () => {
    const run = await seedRun({ snapshot: null });
    expect(await ask(run, { scopeKind: "user", scopeId: PERSON }, PERSON)).toEqual({ ok: false, reason: "scope_not_of_run" });
    const organization = { scopeKind: "organization", scopeId: ORG };
    const given = await give(run, organization, PERSON, OTHER_CONNECTOR);
    expect(await write(run, { connector: OTHER_CONNECTOR })).toBe("admitted");
    expect(await write(await seedRun({ org: OTHER_ORG, snapshot: null }), { connector: OTHER_CONNECTOR })).toBe(NOT_ASKED);
    await store.endWriteConsent({ id: given.id, orgId: ORG, scope: organization, person: PERSON });
    await give(run, { scopeKind: "workspace", scopeId: WORKSPACE_SCOPE_SENTINEL }, PERSON, OTHER_CONNECTOR);
    expect(await write(await seedRun({ org: OTHER_ORG, snapshot: null }), { connector: OTHER_CONNECTOR })).toBe("admitted");
  });
});
