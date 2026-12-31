/**
 * cinatra#7468 — A PERSON CORRECTS AN ITEM WHILE ITS PUBLISH CARD WAITS.
 *
 * A card with exactly one items row shows the version a person saved on the artifact's page after the review, when every later version was saved
 * that way; Allow sends exactly the versions the card showed; an answer given never moves to another version; a version
 * written by an agent's run, or by any other writer, is never shown. Driven on a real database through the card's own
 * roads: its read, its island, its answer and the call that sends.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration publish-person-edit-7468
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));
// The bytes of a revision are not under test: the reader answers a text that names the revision it was asked for.
vi.mock("@/lib/artifacts/artifact-representation-text", () => ({
  readArtifactRepresentationText: vi.fn(async (input: { artifactId: string; representationRevisionId: string }) => ({
    artifactId: input.artifactId, representationRevisionId: input.representationRevisionId,
    text: `body of ${input.representationRevisionId}`, truncated: false,
  })),
}));
// What the registration of the step's tool states: the host reads the text it sends from the released revision.
const tool = vi.hoisted(() => ({ sendsReleasedText: true }));
vi.mock("@/lib/extension-self-mcp", async (original) => ({ ...(await original<object>()),
  readRunToolStatements: async () => ({ onlyReads: false, declaredOutward: { subject: { artifactId: "itemId", representationRevisionId: "revisionId" },
    ...(tool.sendsReleasedText ? { bind: { fromRow: { heading: { input: "title" } }, revisionText: "body" } } : {}) } }) }));

const TEST_SCHEMA = "cinatra_test_person_edit_7468";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const PRIOR_SECRET = process.env.BETTER_AUTH_SECRET;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const ORG = "org-7468";
const USER = "user-7468";
const TOOL = "example_mail_send";
const STEP = "send_mail";
const dispatchOf = (orgId: string) => ({ orgId, can: (c: string) => c === "run.execute" || c === "run.complete" }) as never;

const FLOW = JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", id: "flow", name: "flow",
  start_node: { $component_ref: "start" }, nodes: ["start", STEP, "end"].map((id) => ({ $component_ref: id })),
  control_flow_connections: [], data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    [STEP]: { component_type: "ApiNode", id: STEP, name: STEP, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {},
      metadata: { cinatra: { publishes: true, tools: [TOOL] } } },
    end: { component_type: "EndNode", id: "end", name: "end" } } });
const OUTWARD = { subject: { artifactId: "itemId", representationRevisionId: "revisionId" },
  bind: { fromRow: { heading: { input: "title" } }, revisionText: "body" } } as const;
const rows = [{ label: "Title", input: "title" }, { label: "Email", kind: "artifacts", input: "emailBodies" }] as const;

let admin: Client;
let serde: typeof import("../agent-run-serde");
let decisions: typeof import("../publish-decision-store");
let store: typeof import("../store");
let core: typeof import("../publish-decision-card-core");
let island: typeof import("@/lib/lifecycle/publish-decision-island");
let representations: typeof import("@/lib/artifacts/representation-store");
let audit: typeof import("@/lib/artifacts/artifact-edit-audit");
let refs: typeof import("@/lib/lifecycle/lifecycle-card-ref");
let dbMod: typeof import("../db");
let host: typeof import("@/lib/extension-host-context");
let mint: typeof import("@/lib/org-write/run-authority-mint");
let context: typeof import("@cinatra-ai/mcp-server");
let OWNER: never;

const WHO = {
  actor: { actorType: "human" as const, source: "ui" as const, userId: USER },
  roleHints: { orgRole: "member" as const, actorOrganizationId: ORG },
};

type Run = {
  id: string; decision: string; gateTask: string; proof: Record<string, string>;
  item: { itemId: string; revisionId: string }; resourceId: string;
};

/** One mail body the run made. */
async function seedItem(runId: string): Promise<Pick<Run, "item" | "resourceId">> {
  const [itemId, revisionId, resourceId] = [`art-${randomUUID()}`, `rev-${randomUUID()}`, `res-${randomUUID()}`];
  await admin.query(`INSERT INTO ${S}."objects" (id, type, data, org_id) VALUES ($1, '@cinatra-ai/artifact:object', '{}'::jsonb, $2)`, [itemId, ORG]);
  await admin.query(`INSERT INTO ${S}."resource" (id, org_id, kind, substance_key, mime, size_bytes, created_by, metadata)
    VALUES ($1, $2, 'blob', $3, 'text/plain', 1, NULL, '{}'::jsonb)`, [resourceId, ORG, `blob:${itemId}`]);
  await admin.query(`INSERT INTO ${S}."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by_run_id)
    VALUES ($1, $2, $3, $4, 1, 'file', $5)`, [revisionId, ORG, itemId, resourceId, runId]);
  return { item: { itemId, revisionId }, resourceId };
}

/** A run held at its publish card, over one mail body it made and a person approved. */
async function seedRun(): Promise<Run> {
  const [id, ctx, attempt, gateTask] = [`run-${randomUUID()}`, `ctx-${randomUUID()}`, randomUUID(), `task-${randomUUID()}`];
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, execution_deadline_at, pause_generation)
    VALUES ($1, 'tpl-7468', $2, 'running', '{}', $3, $4, $5, now() + interval '1 hour', 0)`, [id, ORG, USER, attempt, ctx]);
  const policy = serde.createRunStepToolPolicy({ contextId: ctx, rawSource: FLOW });
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: id, executionAttemptId: attempt, policy, authority: dispatchOf(ORG) });
  // The park the runtime's stop writes, with its gate task and the human-wait time of the attempt.
  await (await import("../store")).transitionRunStatus(id, "running", "pending_approval", { pauseTaskId: gateTask }, dispatchOf(ORG));
  const { item: { itemId, revisionId }, resourceId } = await seedItem(id);
  const { decision } = await decisions.insertParkedDecision({ orgId: ORG, runId: id, nodeId: STEP, gateTaskId: gateTask, a2aContextId: ctx,
    declaredRows: rows, surfacedValues: { title: "A title", emailBodies: [{ artifactId: itemId, representationRevisionId: revisionId }] } });
  return { id, decision: decision.id, gateTask, item: { itemId, revisionId }, resourceId,
    proof: { contextId: ctx, stepId: STEP, executionAttemptId: attempt, sourceSha256: policy.sourceSha256,
      executedSourceSha256: policy.executedSourceSha256, declarationSourceSha256: policy.declarationSourceSha256 } };
}

async function latest(run: Run): Promise<{ id: string; revision: number }> {
  const found = await admin.query(`SELECT id, revision FROM ${S}."representation" WHERE artifact_id = $1 ORDER BY revision DESC LIMIT 1`, [run.item.itemId]);
  return found.rows[0] as { id: string; revision: number };
}

/** The artifact page's own save: the append on the version the person opened, with the page's edit record. */
async function personSaves(run: Run, actor = "person-7468"): Promise<string> {
  const base = await latest(run);
  const saved = await representations.appendRepresentationWithExpectedBase({
    orgId: ORG, artifactId: run.item.itemId, baseRevisionId: base.id, resourceId: run.resourceId, form: "file", createdBy: actor,
    additionalOps: (representationRevisionId) => [audit.buildArtifactEditAuditOp(TEST_SCHEMA, {
      orgId: ORG, artifactId: run.item.itemId, representationRevisionId, baseRepresentationRevisionId: base.id,
      baseRevision: base.revision, revision: base.revision + 1, actor,
    })],
  });
  if (saved.kind !== "appended") throw new Error(saved.kind);
  return saved.record.id;
}

/** A later version written by a run, or by a writer that is not a run and not the page. */
async function writes(run: Run, createdByRunId: string | null): Promise<string> {
  const base = await latest(run);
  const id = `rev-${randomUUID()}`;
  await admin.query(`INSERT INTO ${S}."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by, created_by_run_id)
    VALUES ($1, $2, $3, $4, $5, 'file', $6, $7)`, [id, ORG, run.item.itemId, run.resourceId, base.revision + 1, USER, createdByRunId]);
  return id;
}

/** The card as its reader reads it now, and the ref of its mail row. */
async function card(run: Run) {
  const record = (await store.readAgentRunById(run.id))!;
  const state = await core.publishDecisionCardStateForRun(record, WHO);
  if (state.state === "none") throw new Error("no card");
  const row = state.rows.find((r) => r.kind === "artifacts");
  if (!row || row.kind !== "artifacts" || row.ref === null) throw new Error("no items row");
  return { state, ref: row.ref };
}

/** The revisions the card's own island draws for the ref it was handed, or null when it draws nothing. The island's
 *  loader runs with its real reads; only the drawing of the proven items is replaced. */
async function drawn(run: Run, ref: string): Promise<string[] | null> {
  const named = refs.decodePublishDecisionIslandRef(ref)!;
  let begun: string[] | null = null;
  const surface = await island.loadPublishDecisionIslandSurfaceWith({ ...named, actorCtx: { ...WHO, orgId: ORG } }, {
    ...island.PUBLISH_DECISION_ISLAND_PORTS,
    begin: async ({ targets }) => {
      begun = targets.map((t) => t.representationRevisionId);
      return { ok: true, targets: [] };
    },
    stream: () => [],
  });
  return surface.kind === "ready" && named.runId === run.id ? begun : null;
}

const allow = (run: Run, ref: string) =>
  core.decidePublishDecisionCardForActor({ runId: run.id, decisionId: run.decision, answer: "approve", shown: [ref] }, WHO);

/** The send of the mail row's item, as the run's step calls it: the host fills the body from the released decision. */
async function send(run: Run, used?: (recordOutcome: () => Promise<void>) => void): Promise<{ answer: string; revisionId?: string; body?: string }> {
  const authority = await mint.mintRunWriteAuthorityForMcp({ runId: run.id, orgId: ORG, executionAttemptId: run.proof.executionAttemptId! });
  const frame = { runId: run.id, orgId: ORG, userId: USER, verifiedStepId: STEP, verifiedExecutedSource: run.proof,
    verifiedPublishDecisionId: run.decision, orgWriteAuthority: authority };
  try {
    return await context.mcpRequestContextStorage.run(frame as never, async () => {
      const args = (await host.prepareDeclaredRunToolArguments(TOOL, run.item, { outward: OUTWARD as never })) as Record<string, string>;
      const { recordOutcome } = await host.consumeOutwardRunAction(host.checkOutwardRunAction({ frame, toolName: TOOL, owner: OWNER, subject: OUTWARD.subject, args }));
      used?.(recordOutcome);
      return { answer: "sent", revisionId: args.revisionId, body: args.body };
    });
  } catch (err) {
    const code = host.runActionRefusalClassCode(err);
    if (code === null) throw err;
    return { answer: code };
  }
}

const statusOf = async (run: Run) => (await decisions.readLatestDecisionForRun(run.id))!.status;
const sends = async (run: Run) => (await admin.query(`SELECT gate_id FROM ${S}."artifact_review_action_consumptions" WHERE run_id = $1`, [run.id])).rowCount;

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  process.env.BETTER_AUTH_SECRET = "secret-of-test-7468";
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
  await admin.query(`CREATE SCHEMA ${S}`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  // The person who answers is a member of the organization: the read of a corrected item runs as that person.
  await admin.query(`INSERT INTO public."user" (id, name, email, "emailVerified") VALUES ($1, $1, $2, true) ON CONFLICT (id) DO NOTHING`, [USER, `${USER}@example.test`]);
  await admin.query(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'member', now()) ON CONFLICT (id) DO NOTHING`, [`member-${USER}`, ORG, USER]);
  await admin.query(`INSERT INTO ${S}.agent_templates
    (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, publish_rows)
    VALUES ('tpl-7468', $1, 'organization', $1, 'seed', 'seed', '[]', '{}', '{}', '@example/mail', $2)`,
    [ORG, JSON.stringify({ [STEP]: rows })]);
  serde = await import("../agent-run-serde");
  decisions = await import("../publish-decision-store");
  store = await import("../store");
  core = await import("../publish-decision-card-core");
  island = await import("@/lib/lifecycle/publish-decision-island");
  representations = await import("@/lib/artifacts/representation-store");
  audit = await import("@/lib/artifacts/artifact-edit-audit");
  refs = await import("@/lib/lifecycle/lifecycle-card-ref");
  dbMod = await import("../db");
  host = await import("@/lib/extension-host-context");
  mint = await import("@/lib/org-write/run-authority-mint");
  context = await import("@cinatra-ai/mcp-server");
  const plan = await import("@cinatra-ai/mcp-server/capability-plan");
  OWNER = { kind: "host", packageName: plan.HOST_PRIMITIVE_OWNER_PACKAGE, version: plan.HOST_PRIMITIVE_RELEASE_VERSION } as never;
  // The attempt has one review a person approved; no produced output waits. The read of the items is the real one.
  const { releaserMayReadArtifacts } = await import("../artifact-review-gate-seam");
  (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam = {
    hasPendingProducedReview: async () => false,
    listReviewsOfRevisions: async () => [],
    releaserMayReadArtifacts,
    listReviews: async () => [{ id: "review", status: "resolved", disposition: "approve", runGeneration: 0,
      fingerprint: "e".repeat(64), resolvedBy: "reviewer", successorGateId: null, createdAt: new Date() }],
  };
  // No flow runtime runs here: the resume is prepared and sent nowhere.
  const resume = await import("../review-task-actions");
  vi.spyOn(resume, "prepareWayflowResume").mockResolvedValue({} as never);
  vi.spyOn(resume, "sendWayflowResume").mockResolvedValue(undefined as never);
  vi.spyOn(serde, "assertAgentRunDispatchAuthorized").mockResolvedValue(undefined);
  vi.spyOn(await import("../wayflow-url"), "resolveWayflowUrl").mockReturnValue("http://wayflow.test");
  vi.spyOn(await import("@cinatra-ai/a2a"), "resolveLatestWayflowGateTaskId").mockResolvedValue(null);
  vi.spyOn(await import("@/lib/auth-session"), "resolveOrgRoleForUser").mockResolvedValue("member");
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  delete (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam;
  if (PRIOR_SECRET === undefined) delete process.env.BETTER_AUTH_SECRET; else process.env.BETTER_AUTH_SECRET = PRIOR_SECRET;
  vi.restoreAllMocks();
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});

describe.skipIf(!HAS_DB)("an edit made before the answer", () => {
  it("is shown on the card, and Allow sends the version the card showed", async () => {
    const run = await seedRun();
    const before = await card(run);
    const corrected = await personSaves(run);
    const after = await card(run);
    expect(after.ref).not.toBe(before.ref);
    expect(await drawn(run, after.ref)).toEqual([corrected]);
    expect(await allow(run, after.ref)).toBe("decided");
    expect(await statusOf(run)).toBe("released");
    // The released card still shows the released version.
    expect(await drawn(run, (await card(run)).ref)).toEqual([corrected]);
    // The call names the item the run holds; the host reads the released version's body.
    expect(await send(run)).toEqual({ answer: "sent", revisionId: run.item.revisionId, body: `body of ${corrected}` });
    expect(await sends(run)).toBe(1);
  }, 30_000);

  it("does not let two recorded revisions of one item end on one revision", async () => {
    const run = await seedRun();
    const second = await personSaves(run);
    // The card records both revisions of the item, each approved in an earlier run; the attempt raised no review.
    await admin.query(`UPDATE ${S}."agent_run_publish_decisions" SET surfaced_values = $2 WHERE id = $1`, [run.decision,
      JSON.stringify({ title: "A title", emailBodies: [run.item.revisionId, second].map(
        (representationRevisionId) => ({ artifactId: run.item.itemId, representationRevisionId })) })]);
    const slot = globalThis as { __cinatraArtifactReviewGateSeam?: Record<string, unknown> };
    const bound = slot.__cinatraArtifactReviewGateSeam!;
    slot.__cinatraArtifactReviewGateSeam = { ...bound,
      listReviews: async () => [],
      listReviewsOfRevisions: async ({ targets }: { targets: object[] }) => targets.map((target) => ({ ...target,
        reviews: [{ runId: "an-earlier-run", status: "resolved", disposition: "approve", fingerprint: "e".repeat(64), resolvedBy: "reviewer" }] })),
      releaserMayReadArtifacts: async () => true,
    };
    try {
      expect(await allow(run, (await card(run)).ref)).toBe("reread");
      expect(await statusOf(run)).toBe("parked");
      expect(await sends(run)).toBe(0);
    } finally {
      slot.__cinatraArtifactReviewGateSeam = bound;
    }
  }, 30_000);

  // The call refuses an item the decision lists twice, so its correction is not shown and no Allow releases it.
  it.each<[string, (item: object) => { declaredRows: object[]; values: object }]>([
    ["twice in one row", (item) => ({ declaredRows: [...rows], values: { title: "A title", emailBodies: [item, item] } })],
    ["in two rows", (item) => ({ declaredRows: [...rows, { label: "Copy", kind: "artifacts", input: "copies" }], values: { title: "A title", emailBodies: [item], copies: [item] } })],
  ])("is not shown for an item listed %s, and cannot be allowed", async (_name, listed) => {
    const run = await seedRun();
    const { declaredRows, values } = listed({ artifactId: run.item.itemId, representationRevisionId: run.item.revisionId });
    await admin.query(`UPDATE ${S}."agent_run_publish_decisions" SET surfaced_values = $2, declared_rows = $3 WHERE id = $1`,
      [run.decision, JSON.stringify(values), JSON.stringify(declaredRows)]);
    await personSaves(run);
    const shown = await card(run);
    expect(await drawn(run, shown.ref)).toBeNull();
    const refsShown = shown.state.rows.flatMap((r) => (r.kind === "artifacts" && r.ref !== null ? [r.ref] : []));
    expect(await core.decidePublishDecisionCardForActor({ runId: run.id, decisionId: run.decision, answer: "approve", shown: refsShown }, WHO)).toBe("reread");
    expect(await statusOf(run)).toBe("parked");
    expect(await sends(run)).toBe(0);
  }, 30_000);

  it("does not release the correction of an item the person answering may not read", async () => {
    const run = await seedRun();
    await personSaves(run);
    const shown = await card(run);
    // The item becomes another person's own, private one.
    await admin.query(`UPDATE ${S}."objects" SET owner_level = 'user', owner_id = 'person-7468', visibility = 'private' WHERE id = $1`, [run.item.itemId]);
    expect(await allow(run, shown.ref)).toBe("reread");
    expect(await statusOf(run)).toBe("parked");
    expect(await sends(run)).toBe(0);
  }, 30_000);

  it("names an item's version from what the reader may open", async () => {
    const run = await seedRun();
    await admin.query(`UPDATE ${S}."objects" SET owner_level = 'user', owner_id = 'person-7468', visibility = 'private' WHERE id = $1`, [run.item.itemId]);
    const before = await card(run);
    await personSaves(run);
    expect((await card(run)).ref).toBe(before.ref);
    await personSaves(run);
    const after = await card(run);
    expect(after.state).toEqual(before.state);
    expect(await allow(run, after.ref)).toBe("reread");
    expect(await statusOf(run)).toBe("parked");
  }, 30_000);

  it("is not shown once the item is deleted, and cannot be allowed", async () => {
    const run = await seedRun();
    await personSaves(run);
    await admin.query(`UPDATE ${S}."objects" SET deleted_at = now() WHERE id = $1`, [run.item.itemId]);
    const shown = await card(run);
    expect(await drawn(run, shown.ref)).toBeNull();
    expect(await allow(run, shown.ref)).toBe("reread");
    expect(await statusOf(run)).toBe("parked");
  }, 30_000);

  it("is shown after several saves of a person, the newest one", async () => {
    const run = await seedRun();
    await personSaves(run);
    const newest = await personSaves(run, "other-person");
    const shown = await card(run);
    expect(await drawn(run, shown.ref)).toEqual([newest]);
    expect(await allow(run, shown.ref)).toBe("decided");
    expect((await send(run)).body).toBe(`body of ${newest}`);
  }, 30_000);
});

// The correction is shown on a card with exactly one items row; every other card stays as one whole at what it recorded.
describe.skipIf(!HAS_DB)("an edit on a card with two items rows", () => {
  /** A run whose card draws a second items row, over another item it made. */
  async function seedTwoRows() {
    const run = await seedRun();
    const other: Run = { ...run, ...(await seedItem(run.id)) };
    await admin.query(`UPDATE ${S}."agent_run_publish_decisions" SET surfaced_values = $2, declared_rows = $3 WHERE id = $1`, [run.decision,
      JSON.stringify({ title: "A title", emailBodies: [{ artifactId: run.item.itemId, representationRevisionId: run.item.revisionId }],
        more: [{ artifactId: other.item.itemId, representationRevisionId: other.item.revisionId }] }),
      JSON.stringify([...rows, { label: "More", kind: "artifacts", input: "more" }])]);
    return { run, other };
  }
  const refsOf = async (run: Run) => (await card(run)).state.rows.flatMap((r) => (r.kind === "artifacts" && r.ref !== null ? [r.ref] : []));
  const allowBoth = async (run: Run) => core.decidePublishDecisionCardForActor(
    { runId: run.id, decisionId: run.decision, answer: "approve", shown: await refsOf(run) }, WHO);

  it.each([
    ["and nothing else changed", async () => undefined],
    ["and an agent replaced the item of the other row", async (other: Run) => { await writes(other, other.id); }],
    ["and a person corrected the item of the other row too", async (other: Run) => { await personSaves(other); }],
  ])("is not shown, %s: both rows stay at the recorded versions, and nothing can be allowed", async (_name, change) => {
    const { run, other } = await seedTwoRows();
    const before = await refsOf(run);
    expect(before).toHaveLength(2);
    expect(await drawn(run, before[0]!)).toEqual([run.item.revisionId]);
    expect(await drawn(run, before[1]!)).toEqual([other.item.revisionId]);
    await personSaves(run);
    await change(other);
    expect(await refsOf(run)).toEqual(before);
    expect(await drawn(run, before[0]!)).toBeNull();
    expect(await allowBoth(run)).toBe("reread");
    expect(await statusOf(run)).toBe("parked");
    expect(await sends(run)).toBe(0);
  }, 30_000);
});

describe.skipIf(!HAS_DB)("an edit of one of two items of one row", () => {
  /** A run whose one items row lists two items it made. */
  async function seedTwoItems() {
    const run = await seedRun();
    const other: Run = { ...run, ...(await seedItem(run.id)) };
    await admin.query(`UPDATE ${S}."agent_run_publish_decisions" SET surfaced_values = $2 WHERE id = $1`, [run.decision,
      JSON.stringify({ title: "A title", emailBodies: [run, other].map(({ item }) => ({ artifactId: item.itemId, representationRevisionId: item.revisionId })) })]);
    return { run, other };
  }

  it("is shown beside the item that stayed as it was, and each call sends its own", async () => {
    const { run, other } = await seedTwoItems();
    const corrected = await personSaves(run);
    const shown = await card(run);
    expect(await drawn(run, shown.ref)).toEqual([corrected, other.item.revisionId]);
    expect(await allow(run, shown.ref)).toBe("decided");
    expect((await send(run)).body).toBe(`body of ${corrected}`);
    expect((await send(other)).body).toBe(`body of ${other.item.revisionId}`);
  }, 30_000);

  it("is not shown when an agent replaced the other item", async () => {
    const { run, other } = await seedTwoItems();
    const before = await card(run);
    await personSaves(run);
    await writes(other, other.id);
    const after = await card(run);
    expect(after.ref).toBe(before.ref);
    expect(await drawn(run, after.ref)).toBeNull();
    expect(await allow(run, after.ref)).toBe("reread");
  }, 30_000);
});

describe.skipIf(!HAS_DB)("an edit under a step that does not send the text of the released revision", () => {
  it("is not shown, and no Allow releases it", async () => {
    const run = await seedRun();
    const before = await card(run);
    const corrected = await personSaves(run);
    tool.sendsReleasedText = false;
    try {
      const after = await card(run);
      expect(after.ref).toBe(before.ref);
      expect(await drawn(run, after.ref)).toBeNull();
      expect(await allow(run, after.ref)).toBe("reread");
      // Also not one that names the correction itself.
      const named = refs.encodePublishDecisionIslandRef({ runId: run.id, decisionId: run.decision, input: "emailBodies",
        versions: refs.publishItemVersionsKey([{ artifactId: run.item.itemId, representationRevisionId: corrected }]) })!;
      expect(await allow(run, named)).toBe("reread");
      expect(await statusOf(run)).toBe("parked");
      expect(await sends(run)).toBe(0);
    } finally {
      tool.sendsReleasedText = true;
    }
  }, 30_000);
});

describe.skipIf(!HAS_DB)("an edit made between showing and pressing", () => {
  it("refuses the Allow, and the card read again shows the newer version", async () => {
    const run = await seedRun();
    const shown = await card(run);
    const corrected = await personSaves(run);
    expect(await allow(run, shown.ref)).toBe("reread");
    expect(await statusOf(run)).toBe("parked");
    expect(await drawn(run, shown.ref)).toBeNull();
    const again = await card(run);
    expect(await drawn(run, again.ref)).toEqual([corrected]);
    expect(await allow(run, again.ref)).toBe("decided");
    expect((await send(run)).body).toBe(`body of ${corrected}`);
  }, 30_000);

  it("refuses an Allow that names no shown version when the item moved", async () => {
    const run = await seedRun();
    await personSaves(run);
    const outcome = await core.decidePublishDecisionCardForActor(
      { runId: run.id, decisionId: run.decision, answer: "approve" }, WHO);
    expect(outcome).toBe("reread");
    expect(await statusOf(run)).toBe("parked");
  }, 30_000);
});

describe.skipIf(!HAS_DB)("an edit made after the answer", () => {
  // red-first-pin: moves nothing: the replaced version is not sent and the newer one is not
  it("moves nothing: the replaced version is not sent and the newer one is not", async () => {
    const run = await seedRun();
    expect(await allow(run, (await card(run)).ref)).toBe("decided");
    await personSaves(run);
    expect((await send(run)).answer).toBe("action_bound_item_not_drawn");
    expect(await sends(run)).toBe(0);
  }, 30_000);

  it("moves nothing when the answer was given on a corrected version", async () => {
    const run = await seedRun();
    await personSaves(run);
    expect(await allow(run, (await card(run)).ref)).toBe("decided");
    await personSaves(run);
    expect((await send(run)).answer).toBe("action_bound_item_not_drawn");
    expect(await sends(run)).toBe(0);
  }, 30_000);
});

describe.skipIf(!HAS_DB)("an answer whose run did not go on (Allow again)", () => {
  /** An Allow whose resume fails before it starts: the decision is released and the run still waits. */
  async function allowedButWaiting(run: Run): Promise<void> {
    const resume = await import("../review-task-actions");
    vi.mocked(resume.prepareWayflowResume).mockRejectedValueOnce(new Error("no runtime"));
    expect(await allow(run, (await card(run)).ref)).toBe("failed");
    expect(await statusOf(run)).toBe("released");
  }

  it("shows the released version again, and sends that one", async () => {
    const run = await seedRun();
    const corrected = await personSaves(run);
    await allowedButWaiting(run);
    const again = await card(run);
    expect(again.state).toMatchObject({ state: "pending", resumeOnly: true });
    expect(await drawn(run, again.ref)).toEqual([corrected]);
    expect(await allow(run, again.ref)).toBe("decided");
    expect((await send(run)).body).toBe(`body of ${corrected}`);
  }, 30_000);

  it("never moves to a later save", async () => {
    const run = await seedRun();
    await allowedButWaiting(run);
    await personSaves(run);
    const again = await card(run);
    expect(await drawn(run, again.ref)).toBeNull();
    expect(await allow(run, again.ref)).toBe("reread");
    expect(await sends(run)).toBe(0);
  }, 30_000);
});

describe.skipIf(!HAS_DB)("a later version no person saved", () => {
  it.each([
    ["an agent's run", (run: Run) => writes(run, run.id)],
    ["another run", (run: Run) => writes(run, `run-${randomUUID()}`)],
    ["a writer that is no run and not the page", (run: Run) => writes(run, null)],
    ["an agent's run under a person's later save", async (run: Run) => { await writes(run, run.id); await personSaves(run); }],
    ["a run over a person's save", async (run: Run) => { await personSaves(run); await writes(run, run.id); }],
  ])("is not shown and cannot be allowed: %s", async (_name, change) => {
    const run = await seedRun();
    await change(run);
    const shown = await card(run);
    expect(await drawn(run, shown.ref)).toBeNull();
    expect(await allow(run, shown.ref)).toBe("reread");
    expect(await statusOf(run)).toBe("parked");
  }, 30_000);
});

// cinatra#7272: an item sent before a person retried the failed run is not sent again, and the version that counts is the
// one that was sent. The card stays whole: its other items can still be allowed and sent.
describe.skipIf(!HAS_DB)("a corrected item after a person retried the failed run", () => {
  type Target = { artifactId: string; representationRevisionId: string };
  /** The run fails, a person retries it, and its new attempt stops at a new publish card over `targets`. */
  async function retried(run: Run, targets: Target[]): Promise<Run> {
    await store.transitionRunStatus(run.id, "running", "failed", { error: "no answer" }, dispatchOf(ORG));
    await store.transitionRunStatus(run.id, "failed", "pending_input", { resetGeneration: 0 }, dispatchOf(ORG));
    const [ctx, attempt, gateTask] = [run.proof.contextId!, randomUUID(), `task-${randomUUID()}`];
    await admin.query(`UPDATE ${S}."agent_runs" SET status = 'running', execution_attempt_id = $2,
      execution_deadline_at = now() + interval '1 hour' WHERE id = $1`, [run.id, attempt]);
    const policy = serde.createRunStepToolPolicy({ contextId: ctx, rawSource: FLOW });
    await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.id, executionAttemptId: attempt, policy, authority: dispatchOf(ORG) });
    await store.transitionRunStatus(run.id, "running", "pending_approval", { pauseTaskId: gateTask }, dispatchOf(ORG));
    const { decision } = await decisions.insertParkedDecision({ orgId: ORG, runId: run.id, nodeId: STEP, gateTaskId: gateTask, a2aContextId: ctx,
      declaredRows: rows, surfacedValues: { title: "A title", emailBodies: targets } });
    return { ...run, decision: decision.id, gateTask, proof: { ...run.proof, executionAttemptId: attempt } };
  }
  const target = (run: Run, representationRevisionId = run.item.revisionId): Target => ({ artifactId: run.item.itemId, representationRevisionId });
  /** Runs `act` while the store of reviews answers that every item was approved in an earlier run. */
  async function approvedEarlier<T>(act: () => Promise<T>): Promise<T> {
    const slot = globalThis as { __cinatraArtifactReviewGateSeam?: Record<string, unknown> };
    const bound = slot.__cinatraArtifactReviewGateSeam!;
    slot.__cinatraArtifactReviewGateSeam = { ...bound,
      listReviews: async () => [],
      listReviewsOfRevisions: async ({ targets }: { targets: object[] }) => targets.map((t) => ({ ...t,
        reviews: [{ runId: "an-earlier-run", status: "resolved", disposition: "approve", fingerprint: "e".repeat(64), resolvedBy: "reviewer" }] })),
      releaserMayReadArtifacts: async () => true,
    };
    try { return await act(); } finally { slot.__cinatraArtifactReviewGateSeam = bound; }
  }
  /** A run that listed two items and sent the first, as a person had corrected it, before it failed. */
  async function sentCorrected() {
    const run = await seedRun();
    const other: Run = { ...run, ...(await seedItem(run.id)) };
    await admin.query(`UPDATE ${S}."agent_run_publish_decisions" SET surfaced_values = $2 WHERE id = $1`, [run.decision,
      JSON.stringify({ title: "A title", emailBodies: [target(run), target(other)] })]);
    const corrected = await personSaves(run);
    expect(await allow(run, (await card(run)).ref)).toBe("decided");
    expect((await send(run)).body).toBe(`body of ${corrected}`);
    return { run, other, corrected };
  }

  it("is refused at the version that was sent, and the card still releases the item that was not", () => approvedEarlier(async () => {
    const { run, other, corrected } = await sentCorrected();
    const again = await retried(run, [target(run), target(other)]);
    const shown = await card(again);
    expect(await drawn(again, shown.ref)).toEqual([corrected, other.item.revisionId]);
    expect(await allow(again, shown.ref)).toBe("decided");
    expect(await send(again)).toEqual({ answer: "action_already_used_in_run" });
    expect((await send({ ...again, item: other.item })).body).toBe(`body of ${other.item.revisionId}`);
    const used = await (await import("../run-action-decision-consumption")).readRunDecisionItemsUsed({ orgId: ORG, runId: run.id, stepId: STEP });
    expect(used.items.map((item) => item.used)).toEqual([true, true]);
  }), 30_000);

  it("is refused when the version that was sent is now the recorded one", () => approvedEarlier(async () => {
    const { run, other, corrected } = await sentCorrected();
    const again = await retried(run, [target(run, corrected), target(other)]);
    expect(await allow(again, (await card(again)).ref)).toBe("decided");
    expect(await send({ ...again, item: { ...run.item, revisionId: corrected } })).toEqual({ answer: "action_already_used_in_run" });
    expect(await sends(run)).toBe(1);
  }), 30_000);

  it("is sent after the retry when the first call was refused before the tool ran, which is recorded once", () => approvedEarlier(async () => {
    const run = await seedRun();
    expect(await allow(run, (await card(run)).ref)).toBe("decided");
    let recordOutcome = async () => {};
    await send(run, (record) => { recordOutcome = record; });
    await recordOutcome();
    await expect(recordOutcome()).rejects.toThrow("publish_outcome_not_recorded");
    const { rows: used } = await admin.query(`SELECT outcome FROM ${S}."artifact_review_action_consumptions" WHERE run_id = $1`, [run.id]);
    expect(used).toEqual([{ outcome: "refused_before_run" }]);
    const again = await retried(run, [target(run)]);
    expect(await allow(again, (await card(again)).ref)).toBe("decided");
    expect((await send(again)).answer).toBe("sent");
  }), 30_000);

  it("is sent at a later correction than the one that was sent", () => approvedEarlier(async () => {
    const { run, other } = await sentCorrected();
    const again = await retried(run, [target(run), target(other)]);
    const later = await personSaves(run);
    expect(await allow(again, (await card(again)).ref)).toBe("decided");
    expect((await send(again)).body).toBe(`body of ${later}`);
  }), 30_000);
});
