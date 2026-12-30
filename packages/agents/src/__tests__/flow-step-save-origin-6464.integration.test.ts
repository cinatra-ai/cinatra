/**
 * cinatra#6464: AN OBJECT A RUN SAVES IN A STEP OF ITS OWN FLOW IS THE AGENT'S, ON A REAL DATABASE.
 *
 * The passthrough route marks every call as `a2a`, and the graph projector skips a row of that origin. The row a flow
 * step saves now keeps the origin a model step of the same run gives it (`agent`), so it is projected; a save by an
 * outside agent-to-agent caller keeps `a2a` and stays out.
 *
 * The flow is the made-up one of docker/wayflow/tests/fixtures/map_node_save_each_contact.json: a MapNode saves the
 * pointer of each contact with one objects_save call. The bodies posted here are rendered from its step as the flow
 * runtime renders them; docker/wayflow/tests/test_bridge_declared_failure_no_retry.py runs that flow in the real
 * runtime and reads the same bodies, its three tries and its failed run.
 *
 * Real: the route, the run and its bound flow, the signed step proof, the argument check, the objects save, the
 * store, the outbox and the projector. Doubles: the bridge token check, the actor builder (it reads the sign-in
 * tables), the audit writer, and the graph service's own client.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration flow-step-save-origin-6464
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { z } from "zod";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_flow_step_save_6464";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const ORG = "org-6464-step";
const USER = "user-6464-step";
const KEY = "step-attest-key-under-test";
const STEP = "save_pointer";
const TYPE = "@example-org/example-crm:contact";
const FLOW = readFileSync(path.resolve(__dirname,
  "../../../../docker/wayflow/tests/fixtures/map_node_save_each_contact.json"), "utf8");

const h = vi.hoisted(() => ({ episodes: [] as Array<{ name?: string; episode_body?: string }>, audit: vi.fn(async () => undefined) }));

vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: h.audit }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async (run: { orgId: string }) => ({ principalType: "HumanUser",
    principalId: "user-6464-step", organizationId: run.orgId, platformRole: "member", authSource: "a2a", policyVersion: "current" })),
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => "member"),
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () =>
    (await import("@cinatra-ai/objects/mcp-handlers")).createObjectsPrimitiveHandlers(),
}));
vi.mock("@cinatra-ai/objects/graphiti-client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  addEpisode: async (episode: { name?: string; episode_body?: string }) => {
    h.episodes.push(episode);
    return { uuid: `episode-${h.episodes.length}` };
  },
  addTriplet: async (triplet: { source_node_uuid?: string }) => ({ nodes: [{ uuid: triplet.source_node_uuid }], edges: [] }),
}));

type Contact = { id: string; name: string };
type Run = { id: string; ctx: string; attempt: string };
type Row = { id: string; source: string | null; run_id: string | null; version: number; data: Record<string, unknown> };

let admin: Client;
let serde: typeof import("../agent-run-serde");
let dbMod: typeof import("../db");
let projector: typeof import("@cinatra-ai/objects/graphiti-projector");
let save: (request: unknown) => Promise<{ objectId: string }>;
let POST: (req: Request) => Promise<Response>;

/** The step's call for one contact, as the runtime renders the step's own body. */
function bodyFor(run: Run, contact: Contact): { tool: string; agent_run_id: string; input: { typeHint: string; rawData: Record<string, unknown> } } {
  type Parts = { $referenced_components: Record<string, Parts & { data: unknown }> };
  const step = (JSON.parse(FLOW) as Parts).$referenced_components.save_one_contact!.$referenced_components[STEP]!;
  const render = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(/\{#.*?#\}/g, "").replace("{{ contact.id }}", contact.id)
        .replace("{{ contact.name }}", contact.name).replace("{{ agent_run_id }}", run.id);
    }
    return typeof value === "object" && value !== null
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v)])) : value;
  };
  return render(step.data) as never;
}

async function seedRun(): Promise<Run> {
  const run = { id: `run-${randomUUID()}`, ctx: `ctx-${randomUUID()}`, attempt: randomUUID() };
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, execution_deadline_at, obo_ceiling)
    VALUES ($1, 'tpl-6464', $2, 'running', '{}', $3, $4, $5, now() + interval '1 hour', json_build_array(json_build_object('tier','user','id',$3::text), json_build_object('tier','organization','id',$2::text))::text)`, [run.id, ORG, USER, run.attempt, run.ctx]);
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.id, executionAttemptId: run.attempt,
    authority: { orgId: ORG, can: () => true } as never,
    policy: serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: FLOW }) });
  return run;
}

/** Post one body to the real route, signed as the step of the run's bound flow (or unsigned). */
async function post(run: Run, body: unknown, signed = true): Promise<{ status: number; body: Record<string, unknown> }> {
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const policy = serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: FLOW });
  const proof = `s2\n${run.ctx}\n${STEP}\n${run.attempt}\n${policy.sourceSha256}\n${policy.executedSourceSha256}\n${policy.declarationSourceSha256}\n${expiry}`;
  const res = await POST(new Request("http://localhost:3000/api/agents/passthrough", { method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": run.ctx,
      ...(signed ? { "x-cinatra-step-node": STEP, "x-cinatra-execution-attempt": run.attempt,
        "x-cinatra-step-attestation": `s2:${expiry}:${createHmac("sha256", KEY).update(proof).digest("hex")}`,
        "x-cinatra-raw-source": policy.sourceSha256, "x-cinatra-executed-source": policy.executedSourceSha256,
        "x-cinatra-declaration-source": policy.declarationSourceSha256 } : {}) },
    body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const contactOf = (): Contact => ({ id: `crm-${randomUUID()}`, name: "Ada Example" });
const rowsOf = async (contact: Contact): Promise<Row[]> =>
  (await admin.query(`SELECT id, source, run_id, version, data FROM ${S}."objects" WHERE type = $1 AND data->>'external_id' = $2`, [TYPE, contact.id])).rows as Row[];
/** Drain the outbox through the real projector; the bodies handed to the graph since the last drain. */
async function project(): Promise<string[]> {
  h.episodes.length = 0;
  const cycle = await projector.processProjectionOutbox({ batchSize: 100 });
  expect(cycle.failed).toBe(0);
  return h.episodes.map((e) => e.episode_body ?? "");
}
const inGraph = (bodies: string[], contact: Contact) => bodies.filter((b) => b.includes(contact.id)).length;

/** The save the CRM connector makes beside its own write today (its pointer actor, through the host's objects save). */
const connectorSave = (contact: Contact) => save({ primitiveName: "objects_save", mode: "agentic",
  input: { typeHint: TYPE, rawData: { type: "contact", external_id: contact.id, name: contact.name } },
  actor: { actorType: "model", source: "agent", roles: ["member"], userId: USER, orgId: ORG, organizationId: ORG } });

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
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  await admin.query(`INSERT INTO ${S}."agent_templates" (id, name, package_name, source_nl, compiled_plan, input_schema, output_schema, approval_policy, org_id, publishing_steps)
    VALUES ('tpl-6464', 'Example agent', '@example-org/example-agent', '', '[]', '{}', '{}', '{}', $1, '[]')`, [ORG]);
  serde = await import("../agent-run-serde");
  dbMod = await import("../db");
  const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
  objectTypeRegistry.register({ type: TYPE, category: "profile",
    identityKey: (d: Record<string, unknown>) => (typeof d.external_id === "string" ? d.external_id : null),
    schema: z.object({ type: z.literal("contact"), external_id: z.string(), name: z.string() }).passthrough(),
    lifecycle: { sources: ["agent"], mutableBy: ["agent"] },
    renderers: { listRow: () => null, card: () => null, detail: () => null } } as never);
  projector = await import("@cinatra-ai/objects/graphiti-projector");
  save = (await import("@cinatra-ai/objects/mcp-handlers")).createObjectsPrimitiveHandlers().objects_save as never;
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});
beforeEach(() => { h.audit.mockClear(); });

describe.skipIf(!HAS_DB)("an object a flow step of a run saves", () => {
  it("is stored as written by the agent, bound to the run, and reaches the graph", async () => {
    const run = await seedRun();
    const contact = contactOf();
    expect((await post(run, bodyFor(run, contact))).status).toBe(200);
    expect(await rowsOf(contact)).toMatchObject([{ source: "agent", run_id: run.id, version: 1 }]);
    expect(inGraph(await project(), contact)).toBe(1);
  });

  it("is refused, with nothing stored, when the call proves no step of the run", async () => {
    const run = await seedRun();
    const contact = contactOf();
    expect((await post(run, bodyFor(run, contact), false)).status).toBe(403);
    expect(await rowsOf(contact)).toEqual([]);
  });

  it("takes no origin from its input", async () => {
    const run = await seedRun();
    const contact = contactOf();
    const body = bodyFor(run, contact);
    const answer = await post(run, { ...body, source: "worker", storedSource: "worker",
      input: { ...body.input, rawData: { ...body.input.rawData, source: "worker", storedSource: "worker" } } });
    expect(answer.status).toBe(200);
    expect((await rowsOf(contact)).map((r) => r.source)).toEqual(["agent"]);
  });

  it("keeps its origin when a later flow step updates it", async () => {
    const run = await seedRun();
    const contact = contactOf();
    await connectorSave(contact);
    const [row] = await rowsOf(contact);
    const { createObjectsPrimitiveHandlers } = await import("@cinatra-ai/objects/mcp-handlers");
    // The actor the route builds for objects_update is the one it builds for objects_save.
    await createObjectsPrimitiveHandlers().objects_update!({ primitiveName: "objects_update", mode: "agentic", input: { objectId: row!.id, data: { name: "Ada Changed" } },
      actor: { actorType: "human", source: "a2a", storedSource: "agent", userId: USER, orgId: ORG, orgRole: "member", runId: run.id } } as never);
    expect((await rowsOf(contact)).map((r) => [r.source, r.data.name])).toEqual([["agent", "Ada Changed"]]);
  });
});

describe.skipIf(!HAS_DB)("the same save by an outside agent-to-agent caller", () => {
  it("is stored as `a2a` and stays out of the graph", async () => {
    const contact = contactOf();
    await save({ primitiveName: "objects_save", mode: "agentic",
      input: { typeHint: TYPE, rawData: { type: "contact", external_id: contact.id, name: contact.name } },
      actor: { actorType: "human", source: "a2a", userId: USER, orgId: ORG, orgRole: "member" } });
    expect((await rowsOf(contact)).map((r) => r.source)).toEqual(["a2a"]);
    expect(inGraph(await project(), contact)).toBe(0);
  });
});

describe.skipIf(!HAS_DB)("one pointer, saved by the connector and by the run", () => {
  it("is one row that stays in the graph, in either order, before and after the first projection", async () => {
    for (const [first, projectBetween] of [["connector", false], ["connector", true], ["run", false], ["run", true]] as const) {
      const run = await seedRun();
      const contact = contactOf();
      const byRun = async () => expect((await post(run, bodyFor(run, contact))).status).toBe(200);
      const steps = first === "connector" ? [() => connectorSave(contact), byRun] : [byRun, () => connectorSave(contact)];
      await steps[0]!();
      let seen = projectBetween ? inGraph(await project(), contact) : 0;
      await steps[1]!();
      expect(await rowsOf(contact), `${first} first`).toMatchObject([{ source: "agent", version: 2 }]);
      seen += inGraph(await project(), contact);
      expect(seen, `${first} first, projected between: ${projectBetween}`).toBe(projectBetween ? 2 : 1);
    }
  });
});

describe.skipIf(!HAS_DB)("a list of contacts, one objects_save call each", () => {
  const contacts = () => [1, 2, 3].map((n) => ({ id: `crm-${n}-${randomUUID()}`, name: `Contact "${n}"` }));

  it("gives each contact one row, and a second run makes no second row", async () => {
    const list = contacts();
    const ids: unknown[][] = [];
    for (let round = 0; round < 2; round++) {
      const run = await seedRun();
      const answers: Array<Awaited<ReturnType<typeof post>>> = [];
      for (const contact of list) answers.push(await post(run, bodyFor(run, contact)));
      expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
      ids.push(answers.map((a) => a.body.objectId));
    }
    expect(ids[1]).toEqual(ids[0]);
    for (const contact of list) expect(await rowsOf(contact)).toMatchObject([{ version: 2, data: { name: contact.name } }]);
  });

  it("answers a save that cannot be made with a failure on every try, and the others stay saved", async () => {
    const [one, two, three] = contacts();
    const run = await seedRun();
    // A pointer that was deleted: a save does not bring it back, so each try fails.
    await connectorSave(two!);
    await admin.query(`UPDATE ${S}."objects" SET deleted_at = now() WHERE data->>'external_id' = $1`, [two!.id]);
    expect((await post(run, bodyFor(run, one!))).status).toBe(200);
    // The runtime sends a failed call three times.
    for (let attempt = 0; attempt < 3; attempt++) expect((await post(run, bodyFor(run, two!))).status).toBe(500);
    // The runtime ends that run there; a later run of the flow sends the contact after it.
    const later = await seedRun();
    expect((await post(later, bodyFor(later, three!))).status).toBe(200);
    expect(await rowsOf(one!)).toMatchObject([{ version: 1 }]);
    expect(await rowsOf(two!)).toMatchObject([{ version: 1, run_id: null }]);
    expect(await rowsOf(three!)).toMatchObject([{ version: 1 }]);
  });
});
