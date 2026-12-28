/**
 * cinatra#3745 — A FLOW STEP CALLS A CONNECTOR'S TOOL WITHOUT A MODEL, ON A REAL DATABASE.
 *
 * A made-up connector registers one tool declared `passthroughStep: "read"` and one declared "publishing"; a made-up
 * agent's flow calls them from its own steps. The whole road is real: the passthrough route, the run and its bound
 * flow, the signed step proof, the publish check and its claim, the released decision, the argument check, the MCP
 * boundary and the single-use consumption. Doubles: the bridge token check, the actor builder and the person's role (they read
 * the sign-in tables), the job queue, the artifact access check, the revision reader, the audit writer, and the host's tool map, which holds only the made-up connector's registrations, recorded
 * by the host's own recording server.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration passthrough-declared-step-3745
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { Client } from "pg";
import { z } from "zod";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_passthrough_step_3745";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const ORG = "org-3745-step";
const OTHER_ORG = "org-3745-step-other";
const USER = "user-3745-step";
const KEY = "step-attest-key-under-test";
const AUTHORITY = { orgId: ORG, can: () => true } as never;

const h = vi.hoisted(() => ({ calls: [] as Array<{ tool: string; input: unknown }>, fail: false }));

vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/background-jobs", async (orig) => ({ ...(await orig<object>()), enqueueBackgroundJob: vi.fn(async () => undefined) }));
vi.mock("@/lib/auth-session", async (orig) => ({ ...(await orig<object>()), resolveOrgRoleForUser: vi.fn(async () => "member") }));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async (run: { orgId: string }) => ({ principalType: "HumanUser",
    principalId: "user-3745-step", organizationId: run.orgId, platformRole: "member", authSource: "a2a", policyVersion: "current" })),
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => "member"),
}));
vi.mock("@/lib/mcp-server", () => ({
  buildHostSelfPrimitiveHandlers: async () => {
    const { createSelfPrimitiveRecordingServer } = await import("@/lib/extension-mcp-registry");
    const handlers = new Map() as Parameters<typeof createSelfPrimitiveRecordingServer>[0];
    const server = createSelfPrimitiveRecordingServer(handlers);
    const register = (name: string, config: object) =>
      (server.registerTool as (...a: unknown[]) => unknown)(name, config, async (input: unknown) => {
        h.calls.push({ tool: name, input });
        if (h.fail) throw new Error("the page service is down under test");
        return { structuredContent: { ok: true, tool: name } };
      });
    const write = z.object({ site: z.string().min(1), page: z.string(), fieldsJson: z.string(), kind: z.string().optional() });
    register("example_page_read", { passthroughStep: "read", inputSchema: z.object({ site: z.string() }) });
    register("example_page_write", { passthroughStep: "publishing", inputSchema: write });
    register("example_page_publish", { passthroughStep: "publishing", destinationArgument: "site", outward: {}, inputSchema: write });
    register("example_page_bound", { passthroughStep: "publishing", inputSchema: write,
      outward: { subject: { artifactId: "site", representationRevisionId: "page" }, bind: { revisionText: "fieldsJson", fromRow: {} } } });
    register("example_page_silent", { inputSchema: write });
    register("example_outward_read", { passthroughStep: "read", outward: {} });
    for (const [name, value] of [["example_bad_true", true], ["example_bad_case", "Read"], ["example_bad_object", { kind: "read" }],
      ["example_bad_list", ["read"]]] as const) register(name, { passthroughStep: value });
    register("example_bad_throwing", Object.defineProperty({}, "passthroughStep", { get: () => { throw new Error("no"); } }));
    return handlers;
  },
}));

const PASSTHROUGH = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const step = (id: string, tool: string, input: unknown, extra: Record<string, unknown> = {}) => ({ component_type: "ApiNode",
  id, name: id, url: PASSTHROUGH, http_method: "POST", data: { tool, input, agent_run_id: "{{ agent_run_id }}" }, ...extra });
const publishes = { metadata: { cinatra: { publishes: true } } };
const READ = { site: "{{ site }}" };
// The form the flows write: a comment that names the input, then the value as JSON text.
const WRITE = { site: "{{ site }}", page: "{{ page }}",
  fieldsJson: "{# input hint (do not remove): {{ fields }} {{ snapshot }} #}{{ fields | tojson }}" };
const edge = (from: string, output: string, to: string, input: string) => ({ component_type: "DataFlowEdge", name: `${from}-${to}-${input}`,
  source_node: { $component_ref: from }, source_output: output, destination_node: { $component_ref: to }, destination_input: input });
const WRITING: Record<string, { tool: string; input: unknown; fieldsFrom: string }> = {
  write_page: { tool: "example_page_write", input: WRITE, fieldsFrom: "read_reviewed" },
  publish_page: { tool: "example_page_publish", input: WRITE, fieldsFrom: "read_reviewed" },
  write_bound: { tool: "example_page_bound", input: WRITE, fieldsFrom: "read_reviewed" },
  write_model: { tool: "example_page_write", input: WRITE, fieldsFrom: "ask_model" },
  write_echo: { tool: "example_page_write", input: WRITE, fieldsFrom: "echo" },
  write_condition: { tool: "example_page_write", fieldsFrom: "read_reviewed",
    input: { ...WRITE, fieldsJson: "{% if page %}{{ fields | tojson }}{% endif %}" } },
  write_fixed: { tool: "example_page_write", fieldsFrom: "read_reviewed",
    input: { ...WRITE, kind: "draft", fieldsJson: '{"page": {{ page | tojson }}, "fields": {{ fields | tojson }}}' } },
};
const NODES: Record<string, object> = {
  start: { component_type: "StartNode", id: "start", name: "start" },
  ask_model: { component_type: "ApiNode", id: "ask_model", name: "ask_model", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: {} },
  read_page: step("read_page", "example_page_read", READ),
  read_reviewed: step("read_reviewed", "extension_tool", { name: "example" }),
  echo: step("echo", "extension_tool", { name: "example" }, { data: { tool: "extension_tool", input: {}, result_input_passthrough: true } }),
  silent: step("silent", "example_page_silent", WRITE),
  outward_read: step("outward_read", "example_outward_read", READ),
  unreviewed_write: step("unreviewed_write", "example_page_write", WRITE),
  ...Object.fromEntries(["true", "case", "object", "list", "throwing"].map((k) => [`bad_${k}`, step(`bad_${k}`, `example_bad_${k}`, READ)])),
  ...Object.fromEntries(Object.entries(WRITING).map(([id, w]) => [id, step(id, w.tool, w.input, publishes)])),
  end: { component_type: "EndNode", id: "end", name: "end" },
};
const FLOW = JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", id: "flow", name: "flow",
  start_node: { $component_ref: "start" }, nodes: Object.keys(NODES).map((id) => ({ $component_ref: id })),
  control_flow_connections: [], data_flow_connections: Object.entries(WRITING).flatMap(([id, w]) => [
    edge("read_page", "site", id, "site"), edge("read_page", "page", id, "page"),
    edge(w.fieldsFrom, "fields", id, "fields"), edge("read_reviewed", "snapshot", id, "snapshot")]),
  $referenced_components: NODES });

const FIELDS = { title: "A new title", body: "<p>It's reviewed</p>", tags: [1, 2] };
/** The text the flow service renders for `{{ fields | tojson }}`: other spaces, and html escapes. */
const rendered = (value: unknown) => JSON.stringify(value, null, 1).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("'", "\\u0027");
const SENT = { site: "site-1", page: "7", fieldsJson: rendered(FIELDS) };
const REACHED = { site: "site-1", page: "7", fieldsJson: JSON.stringify(FIELDS) };
const ROWS = [{ label: "Site", input: "site" }, { label: "Page", input: "page" }, { label: "Change", kind: "artifacts", input: "snapshot" }];

let admin: Client;
let serde: typeof import("../agent-run-serde");
let decisions: typeof import("../publish-decision-store");
let gates: typeof import("../artifact-review-gate-store");
let dbMod: typeof import("../db");
let POST: (req: Request) => Promise<Response>;

type Run = { id: string; ctx: string; attempt: string };
async function seedRun(flow = FLOW): Promise<Run> {
  const run = { id: `run-${randomUUID()}`, ctx: `ctx-${randomUUID()}`, attempt: randomUUID() };
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, execution_deadline_at)
    VALUES ($1, 'tpl-3745-step', $2, 'running', '{}', $3, $4, $5, now() + interval '1 hour')`, [run.id, ORG, USER, run.attempt, run.ctx]);
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.id, executionAttemptId: run.attempt, authority: AUTHORITY,
    policy: serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: flow }) });
  // The review a person approved earlier in this attempt: every external write needs one (cinatra#4762).
  const { gateId } = await gates.emitArtifactReviewGate({ runId: run.id, orgId: ORG, reviewTaskId: `review-${randomUUID()}`, runGeneration: 0,
    targets: [{ artifactId: `art-${randomUUID()}`, representationRevisionId: `rev-${randomUUID()}` }] });
  await admin.query(`UPDATE ${S}."artifact_review_gates" SET status = 'resolved', disposition = 'approve', fingerprint = $2,
    resolved_by = 'person-1', resolved_at = now() WHERE id = $1`, [gateId, createHmac("sha256", KEY).update(gateId).digest("hex")]);
  return run;
}

type Revision = { artifactId: string; text: string; truncated?: boolean };
const revisions = new Map<string, Revision>();
const readRevisionText = vi.fn(async (input: { orgId: string; artifactId: string; representationRevisionId: string }) => {
  const revision = revisions.get(input.representationRevisionId);
  if (input.orgId !== ORG || !revision || revision.artifactId !== input.artifactId || revision.truncated) return null;
  return { text: revision.text };
});

/** An item the run made, as the review row of the card shows it. */
async function seedItem(runId: string, cinatraCall: object = { fields: FIELDS }): Promise<Array<{ artifactId: string; representationRevisionId: string }>> {
  const [artifactId, revisionId, resourceId] = [`art-${randomUUID()}`, `rev-${randomUUID()}`, `res-${randomUUID()}`];
  await admin.query(`INSERT INTO ${S}."objects" (id, type, data, org_id) VALUES ($1, '@example/page:snapshot', '{}'::jsonb, $2)`, [artifactId, ORG]);
  await admin.query(`INSERT INTO ${S}."resource" (id, org_id, kind, substance_key, mime, size_bytes, created_by, metadata)
    VALUES ($1, $2, 'blob', $3, 'application/json', 1, NULL, '{}'::jsonb)`, [resourceId, ORG, `blob:${artifactId}`]);
  await admin.query(`INSERT INTO ${S}."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by_run_id)
    VALUES ($1, $2, $3, $4, 1, 'file', $5)`, [revisionId, ORG, artifactId, resourceId, runId]);
  revisions.set(revisionId, { artifactId, text: JSON.stringify({ cinatraCall }) });
  return [{ artifactId, representationRevisionId: revisionId }];
}

/** The card in front of a publishing step, answered by a person (or left open). */
async function card(run: Run, nodeId: string, over: { to?: "released" | "declined" | null; rows?: unknown; surfaced?: Record<string, unknown> } = {}) {
  const { decision } = await decisions.insertParkedDecision({ orgId: ORG, runId: run.id, nodeId, gateTaskId: `task-${randomUUID()}`,
    a2aContextId: run.ctx, declaredRows: (over.rows ?? ROWS) as never,
    surfacedValues: { site: "site-1", page: "7", fields: FIELDS, snapshot: over.surfaced?.snapshot ?? await seedItem(run.id), ...over.surfaced } });
  const to = over.to === undefined ? "released" : over.to;
  if (to) await decisions.decide(decision.id, { from: "parked", to, actor: "person-1" } as never);
  return decision.id;
}

type Call = { step: string; tool: string; input?: unknown; decision?: string; flow?: string; sign?: "step-only" | "none"; attempt?: string };
async function call(run: Run, c: Call): Promise<{ status: number; body: Record<string, unknown> }> {
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const mac = (text: string) => createHmac("sha256", KEY).update(text).digest("hex");
  const policy = serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: c.flow ?? FLOW });
  const attempt = c.attempt ?? run.attempt;
  const proof = `${run.ctx}\n${c.step}\n${attempt}\n${policy.sourceSha256}\n${policy.executedSourceSha256}\n${policy.declarationSourceSha256}`;
  const s2 = mac(`s2\n${proof}\n${expiry}`);
  const headers: Record<string, string> = { "content-type": "application/json", "x-cinatra-a2a-context-id": run.ctx,
    ...(c.sign === "none" ? {} : c.sign === "step-only"
      ? { "x-cinatra-step-node": c.step, "x-cinatra-step-attestation": `s1:${expiry}:${mac(`s1\n${run.ctx}\n${c.step}\n${expiry}`)}` }
      : { "x-cinatra-step-node": c.step, "x-cinatra-step-attestation": `s2:${expiry}:${s2}`, "x-cinatra-execution-attempt": attempt,
        "x-cinatra-raw-source": policy.sourceSha256, "x-cinatra-executed-source": policy.executedSourceSha256,
        "x-cinatra-declaration-source": policy.declarationSourceSha256,
        ...(c.decision ? { "x-cinatra-publish-decision": c.decision,
          "x-cinatra-publish-decision-attestation": `s3:${expiry}:${mac(`s3\n${proof}\n${c.decision}\n${s2}\n${expiry}`)}` } : {}) }) };
  const res = await POST(new Request("http://localhost:3000/api/agents/passthrough", { method: "POST", headers,
    body: JSON.stringify({ tool: c.tool, input: c.input ?? SENT, agent_run_id: run.id }) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const uses = async (runId: string) =>
  (await admin.query(`SELECT gate_id, step_id, tool_identity FROM ${S}."artifact_review_action_consumptions" WHERE run_id = $1`, [runId])).rows as
    Array<{ gate_id: string; step_id: string; tool_identity: Record<string, unknown> }>;
/** The answer is a refusal a person can read, with this code; no tool ran and no release was used. */
async function expectRefused(run: Run, answer: { status: number; body: Record<string, unknown> }, code: string) {
  expect(answer).toEqual({ status: 403, body: { error: expect.stringMatching(/^[A-Z][^_]{20,}\.$/), code } });
  expect(h.calls).toEqual([]);
  expect(await uses(run.id)).toEqual([]);
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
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
  await admin.query(`INSERT INTO ${S}."agent_templates" (id, name, package_name, source_nl, compiled_plan, input_schema, output_schema, approval_policy, org_id, publishing_steps, owner_level, owner_id)
    VALUES ('tpl-3745-step', 'Example page agent', '@example/page-agent', '', '[]', '{}', '{}', '{}', $1, $2, 'organization', $1)`, [ORG, JSON.stringify(Object.keys(WRITING))]);
  serde = await import("../agent-run-serde");
  decisions = await import("../publish-decision-store");
  gates = await import("../artifact-review-gate-store");
  dbMod = await import("../db");
  (await import("../artifact-review-gate-seam")).bindArtifactReviewGateSeam();
  type Seam = import("../artifact-review-gate-seam").ArtifactReviewGateSeam;
  const seam = (globalThis as { __cinatraArtifactReviewGateSeam?: Seam }).__cinatraArtifactReviewGateSeam!;
  seam.releaserMayReadArtifacts = async ({ orgId, userId }) => orgId === ORG && userId === "person-1";
  seam.readRevisionText = readRevisionText;
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});
beforeEach(() => {
  h.calls.length = 0;
  h.fail = false;
  revisions.clear();
  readRevisionText.mockClear();
});

describe.skipIf(!HAS_DB)("a tool declared \"read\"", () => {
  it("is served to the step of the running agent that calls it, and uses no decision", async () => {
    const run = await seedRun();
    const answer = await call(run, { step: "read_page", tool: "example_page_read", input: { site: "site-1" } });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ ok: true, tool: "example_page_read" });
    expect(h.calls).toEqual([{ tool: "example_page_read", input: { site: "site-1" } }]);
    expect(await uses(run.id)).toEqual([]);
  });

  it("is refused to a step whose call names another tool, and to a step id no flow step has", async () => {
    const run = await seedRun();
    await expectRefused(run, await call(run, { step: "read_reviewed", tool: "example_page_read" }), "passthrough_step_tool_not_listed");
    expect((await call(run, { step: "not_a_step", tool: "example_page_read" })).status).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it("is refused without a proof of the dispatched flow: a step id alone, or no signature", async () => {
    const run = await seedRun();
    await expectRefused(run, await call(run, { step: "read_page", tool: "example_page_read", sign: "step-only" }), "passthrough_step_unverified");
    expect((await call(run, { step: "read_page", tool: "example_page_read", sign: "none" })).status).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it("is refused when its arguments do not fit its input schema, and when it also declares that it acts outward", async () => {
    const run = await seedRun();
    await expectRefused(run, await call(run, { step: "read_page", tool: "example_page_read", input: { site: 1 } }), "passthrough_step_arguments_invalid");
    await expectRefused(run, await call(run, { step: "outward_read", tool: "example_outward_read" }), "passthrough_step_declaration_refused");
  });
});

describe.skipIf(!HAS_DB)("a tool that opens no such road", () => {
  // red-first-pin: a tool that declares nothing, or anything but the two exact values, keeps the allowlist answer
  it("a tool that declares nothing, or anything but the two exact values, keeps the allowlist answer", async () => {
    const run = await seedRun();
    for (const [id, tool] of [["silent", "example_page_silent"], ["read_page", "not_a_tool"],
      ...["true", "case", "object", "list", "throwing"].map((k) => [`bad_${k}`, `example_bad_${k}`])]) {
      const answer = await call(run, { step: id!, tool: tool! });
      expect(answer.status, tool).toBe(403);
      expect(answer.body, tool).toEqual({ error: expect.stringContaining(`Tool "${tool}" is not on the deterministic-passthrough allowlist.`) });
    }
    expect(h.calls).toEqual([]);
  });
});

describe.skipIf(!HAS_DB)("a tool declared \"publishing\"", () => {
  it("calls the connection a person answered in the setup form, and no other", async () => {
    const step = "publish_page";
    const tool = "example_page_publish";
    const doc = JSON.parse(FLOW);
    doc.inputs = doc.$referenced_components.start.inputs = [{ title: "chosen", type: "string" }];
    doc.data_flow_connections = doc.data_flow_connections.map((e: ReturnType<typeof edge>) =>
      e.destination_node.$component_ref === step && e.destination_input === "site" ? edge("start", "chosen", step, "site") : e);
    const flow = JSON.stringify(doc);
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    const { updateAgentRunInputParams } = await import("../store");
    const one = { chosen: SENT.site }, other = { chosen: "site-2" };
    const GROUPED = { type: "string", "x-renderer": "@cinatra-ai/agent-builder:grouped-setup-form" };
    const text = { type: "string" };
    const alone = { properties: { chosen: text, words: text }, required: ["chosen", "words"] };
    const wordsFirst = { ...alone, required: ["words", "chosen"] };
    const together = { properties: { chosen: text, words: GROUPED, more: text }, required: ["chosen", "words"] };
    const optional = { properties: { chosen: text, words: GROUPED, more: text }, required: ["words", "more"] };
    const hidden = { properties: { chosen: { ...text, "x-hidden": true }, words: text }, required: ["words"] };
    // Each submission: what came in, under which field name, and whether a person gave it. "corrected": a write before a start.
    type Submission = [submitted: object, fieldName: string | undefined, person: boolean | "corrected"];
    const cases: Array<[name: string, schema: object, start: object, submissions: Submission[], later: string | null, served: boolean]> = [
      ["a person's answer", alone, {}, [[one, "chosen", true]], null, true],
      ["a person's answer over a blank start value", alone, { chosen: "" }, [[one, "chosen", true]], null, true],
      ["a person's answer in a grouped form", together, {}, [[{ words: "w", ...one }, undefined, true]], null, true],
      ["a person's answer to an optional field of a grouped form", optional, {}, [[{ words: "w", more: "m", ...one }, undefined, true]], null, true],
      ["a person's answer and then another field", alone, {}, [[one, "chosen", true], [{ words: "w" }, "words", true]], null, true],
      ["a person's answer that is submitted twice", alone, {}, [[one, "chosen", true], [one, "chosen", true]], null, true],
      ["a start that brings the value", alone, one, [], null, false],
      ["a start value sent as the answer to another field", alone, one, [[one, "chosen", true]], null, false],
      ["a start value that a grouped form sends back", optional, one, [[{ words: "w", more: "m", ...one }, undefined, true]], null, false],
      ["a field that is not asked yet", wordsFirst, {}, [[one, "chosen", true]], null, false],
      ["a field that is not asked yet, sent beside the one that is", wordsFirst, {}, [[{ words: "w", ...one }, undefined, true]], null, false],
      ["a hidden field", hidden, {}, [[{ words: "w", ...one }, undefined, true]], null, false],
      ["an answer that no person gave", alone, {}, [[one, "chosen", false]], null, false],
      ["an answer that no person gave, submitted again by a person", alone, {}, [[one, "chosen", false], [one, "chosen", true]], null, false],
      ["a person's other answer over a start value", alone, one, [[other, "chosen", true]], null, false],
      ["a later answer that no person gave", alone, {}, [[other, "chosen", true], [one, "chosen", false]], null, false],
      ["a person's answer that two later answers change and change back", alone, {},
        [[one, "chosen", true], [{ words: "w", ...other }, undefined, false], [{ words: "w", ...one }, undefined, false]], null, false],
      ["a person's answer that a write before a start changes and changes back", alone, {},
        [[one, "chosen", true], [other, undefined, "corrected"], [one, undefined, "corrected"]], null, false],
      ["a person's answer again after another road emptied it", alone, {},
        [[one, "chosen", true], [{ chosen: "" }, undefined, "corrected"], [one, "chosen", true]], null, true],
      ["a person's answer that the other roads leave as it is", alone, {},
        [[one, "chosen", true], [{ words: "w" }, undefined, false], [{ words: "x" }, undefined, "corrected"]], null, true],
      ["a change after the release", alone, {}, [[one, "chosen", true]], "site-2", false],
    ];
    for (const [name, schema, start, submissions, later, served] of cases) {
      h.calls.length = 0;
      const run = await seedRun(flow);
      const set = (columns: string, ...values: unknown[]) => admin.query(`UPDATE ${S}."agent_runs" SET ${columns} WHERE id = $1`, [run.id, ...values]);
      await set("input_params = $2", JSON.stringify(start));
      await admin.query(`UPDATE ${S}."agent_templates" SET input_schema = $1 WHERE id = 'tpl-3745-step'`, [JSON.stringify({ type: "object", ...schema })]);
      for (const [submitted, fieldName, person] of submissions) {
        if (person === "corrected") {
          await updateAgentRunInputParams(run.id, submitted as Record<string, unknown>);
          continue;
        }
        await set("status = 'pending_approval'");
        await approveReviewTaskInternal(`setup-${run.id}`, USER, submitted, fieldName, null, undefined, undefined, person ? "person" : undefined);
      }
      await set("status = 'running'");
      // The decision and the call have the value of the run, so a refusal is never about two values that differ. Only the change after the decision differs, on purpose.
      const site = submissions.at(-1)?.[0] === other ? other.chosen : SENT.site;
      const { rows: [{ input_params: stored }] } = await admin.query(`SELECT input_params FROM ${S}."agent_runs" WHERE id = $1`, [run.id]);
      expect(JSON.parse(stored).chosen, name).toBe(site);
      const decision = await card(run, step, { rows: ROWS.slice(1), surfaced: { site } });
      if (later) await set("input_params = $2", JSON.stringify({ chosen: later }));
      const answer = await call(run, { step, tool, decision, flow, input: { ...SENT, site } });
      if (served) {
        expect(answer.status, name).toBe(200);
        expect(h.calls, name).toEqual([{ tool, input: REACHED }]);
      } else {
        await expectRefused(run, answer, "passthrough_step_argument_not_shown");
      }
    }
  });

  it("is served once under the release of its own step, with the arguments the host built from the released values", async () => {
    for (const [id, tool] of [["write_page", "example_page_write"], ["publish_page", "example_page_publish"]] as const) {
      h.calls.length = 0;
      const run = await seedRun();
      const decision = await card(run, id);
      const first = await call(run, { step: id, tool, decision });
      expect(first.status, id).toBe(200);
      expect(h.calls).toEqual([{ tool, input: REACHED }]);
      expect(await uses(run.id)).toEqual([{ gate_id: `publish_decision:${decision}`, step_id: id,
        tool_identity: expect.objectContaining({ toolName: tool, decisionNodeId: id, passthroughStep: true }) }]);
      const second = await call(run, { step: id, tool, decision });
      expect(second).toEqual({ status: 403, body: { error: expect.stringContaining("already used"), code: "action_person_decision_already_consumed" } });
      expect(h.calls).toHaveLength(1);
    }
  });

  it("two calls at once under one release: one runs", async () => {
    const run = await seedRun();
    const decision = await card(run, "write_page");
    const answers = await Promise.all([1, 2].map(() => call(run, { step: "write_page", tool: "example_page_write", decision })));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 403]);
    expect(h.calls).toHaveLength(1);
    expect(await uses(run.id)).toHaveLength(1);
  });

  it("a tool that fails leaves the release used", async () => {
    const run = await seedRun();
    const decision = await card(run, "write_page");
    h.fail = true;
    expect((await call(run, { step: "write_page", tool: "example_page_write", decision })).status).toBe(500);
    h.fail = false;
    expect((await call(run, { step: "write_page", tool: "example_page_write", decision })).body.code).toBe("action_person_decision_already_consumed");
    expect(await uses(run.id)).toHaveLength(1);
  });

  // red-first-pin: is refused while the card is open, after a decline, with no card, and with no signed decision
  it("is refused while the card is open, after a decline, with no card, and with no signed decision", async () => {
    for (const to of [null, "declined"] as const) {
      const run = await seedRun();
      const decision = await card(run, "write_page", { to });
      expect((await call(run, { step: "write_page", tool: "example_page_write", decision })).status, String(to)).toBe(403);
    }
    const run = await seedRun();
    expect((await call(run, { step: "write_page", tool: "example_page_write" })).status).toBe(403);
    await card(run, "write_page");
    expect((await call(run, { step: "write_page", tool: "example_page_write" })).status).toBe(403);
    expect(h.calls).toEqual([]);
    expect(await uses(run.id)).toEqual([]);
  });

  it("is refused to a step that is no publishing step, and to a publishing step that calls another tool", async () => {
    const run = await seedRun();
    await expectRefused(run, await call(run, { step: "unreviewed_write", tool: "example_page_write" }), "passthrough_step_not_publishing");
    const decision = await card(run, "write_page");
    await expectRefused(run, await call(run, { step: "write_page", tool: "example_page_publish", decision }), "passthrough_step_tool_not_listed");
  });

  it("refuses every argument that is not the released one, and keeps the release for the right call", async () => {
    const run = await seedRun();
    const decision = await card(run, "write_page");
    const { page: _page, ...missing } = SENT;
    for (const input of [{ ...SENT, site: "site-2" }, { ...SENT, fieldsJson: rendered({ ...FIELDS, body: "changed" }) },
      { ...SENT, fieldsJson: "not json" }, { ...SENT, kind: "extra" }, missing, {}]) {
      await expectRefused(run, await call(run, { step: "write_page", tool: "example_page_write", decision, input }), "passthrough_step_argument_not_released");
    }
    expect((await call(run, { step: "write_page", tool: "example_page_write", decision })).status).toBe(200);
  });

  it("serves a fixed text and one JSON text written around the released values", async () => {
    const run = await seedRun();
    const decision = await card(run, "write_fixed");
    const sent = { ...SENT, kind: "draft", fieldsJson: `{"page": "7", "fields": ${rendered(FIELDS)}}` };
    expect((await call(run, { step: "write_fixed", tool: "example_page_write", decision, input: sent })).status).toBe(200);
    expect(h.calls[0]!.input).toEqual({ ...REACHED, kind: "draft", fieldsJson: JSON.stringify({ page: "7", fields: FIELDS }) });
  });

  it("refuses the code step's fields when the reviewed snapshot was replaced", async () => {
    const run = await seedRun();
    const decision = await card(run, "write_page");
    await admin.query(`INSERT INTO ${S}.representation (id, org_id, artifact_id, resource_id, revision, form)
      SELECT $1, org_id, artifact_id, resource_id, revision + 1, form FROM ${S}.representation
      WHERE created_by_run_id = $2`, [randomUUID(), run.id]);
    await expectRefused(run, await call(run, { step: "write_page", tool: "example_page_write", decision }),
      "passthrough_step_argument_not_shown");
  });

  it.each(["write_model", "write_echo"])("serves the approved value regardless of the source of %s", async (step) => {
    const run = await seedRun();
    const decision = await card(run, step);
    const answer = await call(run, { step, tool: "example_page_write", decision });
    expect(answer.status, "a matching revision supplies the input regardless of its source").toBe(200);
    expect(h.calls).toEqual([{ tool: "example_page_write", input: REACHED }]);
    expect(readRevisionText).toHaveBeenCalledTimes(1);
  });

  it.each(["different value", "cut off", "failed read", "match off the card"])("refuses an unsupported value (%s)", async (reason) => {
    const run = await seedRun();
    const snapshot = await seedItem(run.id);
    const pin = snapshot[0]!;
    const revision = revisions.get(pin.representationRevisionId)!;
    if (reason === "cut off") revision.truncated = true;
    else if (reason === "failed read") revisions.delete(pin.representationRevisionId);
    else revision.text = JSON.stringify({ cinatraCall: { fields: { ...FIELDS, title: "Other" } } });
    const extra = reason === "match off the card" ? await seedItem(run.id) : [];
    const decision = await card(run, "write_page", { surfaced: { snapshot, extra } });
    const answer = await call(run, { step: "write_page", tool: "example_page_write", decision });
    expect(answer.body.code, "only the complete revision on the card can supply fields").toBe("passthrough_step_argument_not_shown");
    await expectRefused(run, answer, "passthrough_step_argument_not_shown");
    expect(readRevisionText).toHaveBeenCalledExactlyOnceWith({ orgId: ORG, ...pin });
  });

  it("reads each shown revision once and can match after an unavailable item", async () => {
    const run = await seedRun();
    const [missing] = await seedItem(run.id);
    const [matching] = await seedItem(run.id);
    revisions.delete(missing!.representationRevisionId);
    const decision = await card(run, "write_page", {
      rows: [...ROWS, { label: "More", kind: "artifacts", input: "more" }],
      surfaced: { snapshot: [missing], more: [missing, matching] },
    });
    const answer = await call(run, { step: "write_page", tool: "example_page_write", decision });
    expect(answer.status).toBe(200);
    expect(readRevisionText, "each distinct shown revision is read once").toHaveBeenCalledTimes(2);
    expect(readRevisionText).toHaveBeenCalledWith({ orgId: ORG, ...missing });
    expect(readRevisionText).toHaveBeenCalledWith({ orgId: ORG, ...matching });
  });

  it("refuses undrawn fields without an items row or with an item from another run", async () => {
    const run = await seedRun();
    const other = await seedRun();
    for (const over of [{ rows: ROWS.slice(0, 2) }, { surfaced: { snapshot: await seedItem(other.id) } }]) {
      const decision = await card(run, "write_page", over);
      await expectRefused(run, await call(run, { step: "write_page", tool: "example_page_write", decision }),
        "passthrough_step_argument_not_shown");
    }
    expect(readRevisionText).not.toHaveBeenCalled();
  });

  it("reads no revision when every input is drawn", async () => {
    const run = await seedRun();
    const decision = await card(run, "write_page", {
      rows: [...ROWS, { label: "Fields", input: "fields" }], surfaced: { fields: "draft" },
    });
    const input = { ...SENT, fieldsJson: rendered("draft") };
    expect((await call(run, { step: "write_page", tool: "example_page_write", decision, input })).status).toBe(200);
    expect(readRevisionText).not.toHaveBeenCalled();
  });

  it("refuses an argument written in a form the host cannot read, and a tool the host would have to fill", async () => {
    const run = await seedRun();
    await expectRefused(run, await call(run, { step: "write_condition", tool: "example_page_write", decision: await card(run, "write_condition") }),
      "passthrough_step_argument_unreadable");
    await expectRefused(run, await call(run, { step: "write_bound", tool: "example_page_bound", decision: await card(run, "write_bound") }),
      "passthrough_step_declaration_refused");
    const fields = { id: 9007199254740993 };
    const big = await card(run, "write_page", { surfaced: { fields, snapshot: await seedItem(run.id, { fields }) } });
    await expectRefused(run, await call(run, { step: "write_page", tool: "example_page_write", decision: big }), "passthrough_step_argument_unreadable");
  });

  it("arguments the tool's schema refuses do not use the release", async () => {
    const run = await seedRun();
    const decision = await card(run, "write_page", { rows: [ROWS[1], ROWS[2]], surfaced: {
      site: "", snapshot: await seedItem(run.id, { site: "", fields: FIELDS }),
    } });
    await expectRefused(run, await call(run, { step: "write_page", tool: "example_page_write", decision, input: { ...SENT, site: "" } }),
      "passthrough_step_arguments_invalid");
  });

  // red-first-pin: is refused for another flow, another attempt, another run, another organization and a stopped run
  it("is refused for another flow, another attempt, another run, another organization and a stopped run", async () => {
    const run = await seedRun();
    const decision = await card(run, "write_page");
    const write = { step: "write_page", tool: "example_page_write", decision };
    expect((await call(run, { ...write, flow: FLOW.replace('"flow"', '"flow2"') })).status).toBe(403);
    expect((await call(run, { ...write, attempt: randomUUID() })).status).toBe(403);
    const other = await seedRun();
    expect((await call(other, write)).status).toBe(403);
    const own = await card(other, "write_page");
    expect((await call(other, { ...write, decision })).status).toBe(403);
    // The run row moved to another organization: its flow binding and its release are not that organization's.
    await admin.query(`UPDATE ${S}."agent_runs" SET org_id = $2 WHERE id = $1`, [other.id, OTHER_ORG]);
    for (const c of [{ ...write, decision: own }, { step: "read_page", tool: "example_page_read", input: { site: "site-1" } }]) {
      expect((await call(other, c)).status).toBe(403);
    }
    await admin.query(`UPDATE ${S}."agent_runs" SET status = 'stopped' WHERE id = $1`, [run.id]);
    for (const c of [write, { step: "read_page", tool: "example_page_read", input: { site: "site-1" } }]) {
      expect((await call(run, c)).status).toBe(403);
    }
    expect(h.calls).toEqual([]);
    expect([...(await uses(run.id)), ...(await uses(other.id))]).toEqual([]);
  });
});
