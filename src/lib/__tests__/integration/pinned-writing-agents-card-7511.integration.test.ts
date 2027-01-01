/**
 * cinatra#7511 check 2A. A pinned writer (publishing step, named outward tool,
 * or its own artifact review plus a required outward connector) must publish
 * through a named step tool. Its card opens, and Do not allow stops the run and
 * delivers nothing.
 *
 * Real Postgres, pinned flow binding, signed gate and decline, MCP runtime
 * boundary and passthrough route. createSemanticArtifact stores the revision.
 * We seed the approved review and step inputs. Neither the flow runtime nor a
 * model runs. Only pinned versions.
 *
 * A filed item is the page the flow's own check step makes: its templates and check programs are run as written, and
 * every read and model answers plain sample words, and a read's `error` is empty. A read whose answer a check program
 * takes apart answers a sample of that tool's form (`SAMPLE_READS`).
 *
 * Read: the pinned writers; the publishing steps their flow declares; the tools each publishing step lists; that the
 * card opens, read through the card's own reader as pending and open to decide; and that Do not allow stops the run with
 * nothing delivered. Not read (next stage, cinatra#7511): Allow, by the real action with the resume of the flow stood
 * in; what arrives at the tool; what the card's rows show. The call after the decline has to be refused, but without
 * Allow this does not show that the same call would have been delivered, so a refusal for another reason is not told
 * apart.
 *
 * An agent that does not pass yet stands in `scripts/audit/pinned-writing-agents-card.known-gaps.json` with the
 * failure it is known for and the open issue. That list only shrinks, also against the base branch.
 *
 * A flow is read with the product's readers: its data edges (`readStepDataEdges`), its component references
 * (`resolveHeldComponent`), its review (`readArtifactReviewTargetsInput`) and a step's `data` (`readStepData`, the
 * checks' copy of the compiler's reading). Above every publishing step, along the written data edges of the flow,
 * every template and every program of every check step is run. A value comes from a `PluginTemplateNode`, a `PluginExtractNode`, or, as a
 * sample, from a `StartNode`, `ApiNode`, `InputMessageNode` or `FlowNode`; what a `FlowNode` contains inside is not read.
 * A template is read in the forms `{{ name | tojson }}` with more `tojson` and the backtick `replace` after it, a
 * writing passthrough step's `data.input` as `{{ name }}` or `{{ name | tojson }}`. The item of an items row is read where its step, or the
 * step an `artifacts_get` takes its id from, is an `artifact_materialize` step whose content is one
 * `{{ name | tojson }}`; a row fed by a step of another kind or tool gets an ordinary item. An items row that nothing
 * feeds fails, and so does an `artifacts_get` that does not give back, as a list of one, the item whose id it reads.
 * Another form of any of these fails the test. A writing call outside every publishing step is judged by the publishing-step checks, not here.
 *
 * A publishing step has to list a tool that acts outward. A listed tool that states nothing about acting outward is
 * not taken for a write: it is a failure of its own that names the tool, and so is a listed name that nothing
 * registers. The built-in tools of a model step have no registration and are not judged. A step inside a publishing step
 * whose tools cannot be read, or a model step there without a list, is a failure too.
 *
 * Stand-ins in this file:
 * - expireRunStream skips Redis stream expiry after a terminal transition.
 * - The root database stub keeps its helpers but uses the real Postgres URL and schema.
 * - loadConnectorMcpModules wraps registration to observe each tool's owner.
 * - A recording server observes registerTool calls during capability discovery.
 * - Delivery recorders replace external connector calls in the MCP runtime.
 * - buildHostSelfPrimitiveHandlers returns the same recorders for passthrough calls.
 * - requireAuthSession and requireActorContext answer the signed-in person; the card's session entry runs as written.
 * - dispatchPlannedExtensionMcpTool, where the host runs an extension's own handler past a registration's callback,
 *   records the call as a delivery and never runs the handler.
 */
import { createHmac, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { Readable } from "node:stream";
import { Client } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readOutwardStatement, readPrimitiveProvenance } from "@cinatra-ai/mcp-server/capability-plan";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { CONDITIONS } from "../helpers/served-connector-tool-statements";
import { readArtifactMaterializeForm } from "../../../../packages/agents/src/artifact-materialize-list-form";
import { PLATFORM_FILLED_INPUTS } from "../../../../packages/extensions/check/src/agent-flow-inputs.mjs";
import { shapeArtifactMaterializeInput } from "@/app/api/agents/passthrough/artifact-materialize-shaper";
import { shapeArtifactMaterializeListInput } from "@/lib/artifacts/artifact-materialize-list-shaper";
import { endPublishDecisionSuite } from "../../../../packages/agents/src/__tests__/__fixtures__/publish-decision-suite-teardown";
import type { PublishRowsMap } from "../../../../packages/agents/src/publish-decision-card";

// The product's flow readers. They are loaded in a hook: its modules read the schema name as they load, so they come
// after the stubbed environment.
let binding: typeof import("../../../../packages/agents/src/artifact-binding");
let invariants: typeof import("../../../../packages/agents/src/validate-oas-runtime-invariants");
let steps: typeof import("../../../../scripts/ci/lib/passthrough-steps.mjs");
let compiler: typeof import("../../../../packages/agents/src/oas-compiler");
let stepTools: typeof import("../../../../scripts/audit/step-tools-provided-gate.mjs");

const url = process.env.SUPABASE_DB_URL ?? "";
const enabled = !!url && !isPlaceholderDbUrl(url);
const schema = "cinatra_test_card_" + randomUUID().replaceAll("-", "");
const priorSchema = process.env.SUPABASE_SCHEMA;
const orgId = "org-" + randomUUID();
const userId = "person-" + randomUUID();
const bridgeToken = randomUUID();
const key = randomUUID();
const mac = (message: string) => createHmac("sha256", key).update(message).digest("hex");
let admin: Client;
let root: string;
let pool: typeof import("../../../../packages/agents/src/db").agentBuilderPool;
const calls: string[] = [];
const configs = new Map<string, unknown>();
const writers = new Set<string>();
/** The tools whose registration states that they act outward, and those it states anything for. */
const outward = new Set<string>();
const stated = new Set<string>();
/** Every name a registration was seen for. */
const registered = new Set<string>();
/** The tools some served registration states nothing about; another condition's statement does not make up for it. */
const unstated = new Set<string>();
const boot = vi.hoisted(() => ({ owners: [] as string[], owner: undefined as string | undefined }));

// The signed-in person, as the card's session entry resolves them. The entry itself runs as written.
vi.mock("@/lib/auth-session", async (original) => ({
  ...await original<object>(),
  requireAuthSession: async () => ({ user: { id: userId } }),
  requireActorContext: async () => ({ platformRole: "member", orgRole: "org_owner", organizationId: orgId }),
}));
// An extension's own handler is run only through this, past the callback a registration was given. A call that gets
// here has left the host: it counts as delivered, and the handler never runs.
vi.mock("@/lib/extension-edge-bound-serving", async (original) => ({
  ...await original<object>(),
  dispatchPlannedExtensionMcpTool: async (plan: { name?: string; tool?: { name: string } }) => {
    calls.push(plan.name ?? plan.tool!.name);
    return { ok: true };
  },
}));
vi.mock("@cinatra-ai/a2a", async (original) => ({
  ...await original<object>(), expireRunStream: async () => undefined,
}));
vi.mock("@/lib/database", async (original) => {
  const { getPostgresConnectionString, postgresSchema } = await import("@/lib/postgres-config");
  // Vitest checks `in` before reading a mocked export. Let absent names read as undefined.
  return new Proxy({ __proto__: null, ...await original<object>(), getPostgresConnectionString, postgresSchema }, {
    has: () => true,
  });
});
vi.mock("@/lib/connector-mcp-registration.server", async (original) => {
  const real = await original<typeof import("@/lib/connector-mcp-registration.server")>();
  return { ...real, loadConnectorMcpModules: async (options?: Parameters<typeof real.loadConnectorMcpModules>[0]) =>
    (await real.loadConnectorMcpModules(options)).map((module, i) => ({
      async registerCapabilities(server: Parameters<typeof module.registerCapabilities>[0]) {
        boot.owner = boot.owners[i];
        try { return await module.registerCapabilities(server); }
        finally { boot.owner = undefined; }
      },
    })) };
});

/** The shapes of the host's actor resolver, and the one of a run that has an organisation and no signed-in user. */
const SERVED: typeof CONDITIONS = [...CONDITIONS,
  { label: "an organisation without a signed-in user",
    actor: { userId: null, organizationId: "org-made-up", orgRole: null } }];

/** The actors the registration pass ran for. */
const ranFor: (typeof CONDITIONS)[number]["actor"][] = [];

type Handler = (input: unknown, extra: object) => Promise<{ isError?: boolean; content: unknown }>;
let tools: Record<string, { handler: Handler }>;

let runtime: Awaited<ReturnType<typeof import("../../../../packages/mcp-server/src/runtime-server").createMcpRuntimeServer>>;

/** What discovery takes from one served registration: whether it writes outside, and whether the run here serves it.
 * A recorded name only says where to look: whether a tool writes is what its registration states. */
function readServed(name: string, config: unknown, owner: string | undefined, connectors: Set<string>, recorded: Set<string>) {
  const writes = readOutwardStatement(config).statement === "acts-outward";
  // A declared outward tool counts whoever serves it. A connector's other tools are served too.
  return { writes, served: writes || recorded.has(name) || (!!owner && connectors.has(owner)) };
}

/** Why the tools a flow names make its agent a writer. What a registration states wins; a recorded name counts only
 * for a tool whose registration states nothing. */
const toolReasons = (named: { stepId: string; tool: string }[], recorded: Set<string>, known = { outward, stated }) =>
  named.filter(({ tool }) => known.outward.has(tool) || (recorded.has(tool) && !known.stated.has(tool)))
    .map(({ stepId, tool }) => `${stepId} names outward tool ${tool}`);

/** Takes one served registration into what the test knows about the tools. */
function noteServed(name: string, config: unknown, owner: string | undefined, connectors: Set<string>,
  recorded: Set<string>, known = { outward, stated, unstated, registered, writers, configs }) {
  known.registered.add(name);
  // Every registration the host takes is served under its condition, whoever made it and whether it is tried here.
  if (readOutwardStatement(config).statement === "unstated") known.unstated.add(name);
  else known.stated.add(name);
  const { writes, served } = readServed(name, config, owner, connectors, recorded);
  if (!served) return;
  if (writes && owner && connectors.has(owner)) known.writers.add(owner);
  if (writes) known.outward.add(name);
  if (writes || !known.configs.has(name)) known.configs.set(name, config);
}

async function register(repo: string, absent: string[], recorded: Set<string>) {
  const source = readFileSync(join(repo, "src/instrumentation.node.ts"), "utf8");
  for (const [, spec] of source.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)) await import(/* @vite-ignore */ spec!);
  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  expect((await loadStaticBundleExtensions()).filter(r => r.status === "failed" && !absent.includes(r.packageName))).toEqual([]);
  const { GENERATED_CONNECTOR_MCP_MODULES, STATIC_EXTENSION_MANIFEST } = await import("@/lib/generated/extensions.server");
  const { isDegradedExtensionLoad } = await import("@/lib/extension-load-guard");
  const records = Object.values(STATIC_EXTENSION_MANIFEST);
  const connectors = new Set(records.filter(r => r.kind === "connector").map(r => r.packageName));
  for (const [slug, entry] of Object.entries(GENERATED_CONNECTOR_MCP_MODULES)) {
    const matches = records.filter(r => r.hasMcpModule && r.sourceDir && posix.basename(r.sourceDir) === slug);
    expect(matches, slug).toHaveLength(1);
    const owner = matches[0]!.packageName;
    if (isDegradedExtensionLoad(await entry.load())) {
      if (absent.includes(owner)) continue;
      throw new Error(`Cannot load ${owner}`);
    }
    boot.owners.push(owner);
  }

  const host = await import("@/lib/mcp-server");
  // Let the host settle module vs registry precedence under every actor condition.
  const { mcpRequestContextStorage } = await import("../../../../packages/mcp-server/src/request-context");
  const { resolveExtensionActorSummary } = await import("@/lib/extension-host-actor");
  const { mapMembershipRoleToOrgRole } = await import("@cinatra-ai/mcp-server/auth-plugins");
  for (const { actor, label } of SERVED) {
    ranFor.push(actor);
    const capture = (name: string, config: unknown) => {
      const stamp = readPrimitiveProvenance(config);
      const owner = stamp.kind === "resolved" && stamp.provenance.dispatchTarget?.kind !== "host"
        ? stamp.provenance.ownerPackage : boot.owner;
      noteServed(name, config, owner, connectors, recorded);
    };
    const context = actor && {
      userId: actor.userId, orgId: actor.organizationId,
      orgRole: mapMembershipRoleToOrgRole(actor.orgRole),
    };
    await mcpRequestContextStorage.run(context ?? {}, async () => {
      expect(await resolveExtensionActorSummary(), label).toEqual(context && {
        userId: context.userId, organizationId: context.orgId, orgRole: context.orgRole ?? null,
      });
      await host.registerAllCapabilities(new Proxy({}, {
        get: (_, prop) => prop === "registerTool" ? capture : prop === "then" ? undefined : () => undefined,
      }) as never);
    });
  }

  const { createSelfPrimitiveRecordingServer } = await import("@/lib/extension-mcp-registry");
  const handlers: Parameters<typeof createSelfPrimitiveRecordingServer>[0] = new Map();
  const self = createSelfPrimitiveRecordingServer(handlers);
  const { createMcpRuntimeServer } = await import("../../../../packages/mcp-server/src/runtime-server");
  runtime = await createMcpRuntimeServer({
    name: "card-test", version: "1.0.0",
    registerCapabilities(server) {
      for (const [name, config] of configs) {
        const deliver = async () => {
          calls.push(name);
          return { content: [{ type: "text", text: "received" }], structuredContent: { ok: true } };
        };
        for (const target of [server, self]) {
          (target.registerTool as (...args: unknown[]) => unknown)(name, config, deliver);
        }
      }
    },
  });
  tools = (runtime as unknown as { _registeredTools: typeof tools })._registeredTools;
  vi.spyOn(host, "buildHostSelfPrimitiveHandlers").mockResolvedValue(handlers);
}

beforeAll(async () => {
  if (!enabled) return;
  root = mkdtempSync(join(tmpdir(), "card-7511-"));
  vi.stubEnv("SUPABASE_SCHEMA", schema);
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", bridgeToken);
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", key);
  vi.stubEnv("CINATRA_ARTIFACT_DATA_ROOT", root);
  admin = new Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(schema), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query('INSERT INTO public.organization (id, name, slug, "createdAt") VALUES ($1,$1,$1,now())', [orgId]);
  await admin.query('INSERT INTO public."user" (id, name, email, "emailVerified") VALUES ($1,$1,$2,true)',
    [userId, `${userId}@example.test`]);
  await admin.query(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
    VALUES ($1,$2,$3,'owner',now())`, [randomUUID(), orgId, userId]);
  pool = (await import("../../../../packages/agents/src/db")).agentBuilderPool;
  (await import("../../../../packages/agents/src/artifact-review-gate-seam")).bindArtifactReviewGateSeam();
}, 120_000);

beforeAll(async () => {
  binding = await import("../../../../packages/agents/src/artifact-binding");
  invariants = await import("../../../../packages/agents/src/validate-oas-runtime-invariants");
  steps = await import("../../../../scripts/ci/lib/passthrough-steps.mjs");
  compiler = await import("../../../../packages/agents/src/oas-compiler");
  stepTools = await import("../../../../scripts/audit/step-tools-provided-gate.mjs");
}, 120_000);

afterAll(async () => {
  if (!enabled) return;
  try {
    await runtime?.close();
  } finally {
    vi.restoreAllMocks();
    try {
      await endPublishDecisionSuite({ pool, admin, priorSchema,
        dropSchemaSql: `DROP SCHEMA IF EXISTS "${schema}" CASCADE;
          DELETE FROM public.organization WHERE id = '${orgId}';
          DELETE FROM public."user" WHERE id = '${userId}'` });
    } finally {
      vi.unstubAllEnvs();
      if (root) rmSync(root, { recursive: true, force: true });
    }
  }
});

async function writableTextForm() {
  const { ensureArtifactTypesRegistered } = await import("@/lib/artifacts/ensure-artifact-registry");
  const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
  const { classifyArtifactTypeOwnership } = await import("@cinatra-ai/objects/namespace");
  const { isArtifactExtensionWriteAllowed } = await import("@/lib/artifacts/artifact-extension-access");
  const { mimeAcceptedByAccepts } = await import("@/lib/artifacts/upload-artifact-type-map");
  ensureArtifactTypesRegistered();
  for (const def of objectTypeRegistry.listArtifacts()) {
    const accepts = def.isArtifact?.accepts?.file?.mimeTypes;
    if (!accepts) continue;
    const declaredMime = ["text/plain", "text/markdown"].find(mime => mimeAcceptedByAccepts(accepts, mime));
    if (!declaredMime) continue;
    const ownership = classifyArtifactTypeOwnership(def.type, {
      isArtifactWritable: id => !!objectTypeRegistry.resolve(id)?.isArtifact,
      packageHasRegisteredTypes: pkg => objectTypeRegistry.getTypesForPackage(pkg).length > 0,
    });
    if (ownership.owned && await isArtifactExtensionWriteAllowed(ownership.definer, orgId)) {
      return { objectType: def.type, declaredMime };
    }
  }
  throw new Error("No registered artifact type permits a text write for the test organization");
}

type Item = { artifactId: string; representationRevisionId: string };
type Page = { content: string; objectType: string; declaredMime: string };

/** One item of one run for each entry, each approved in a review of its own, since a review pins one revision: the
 * entry's page, or an ordinary text item. */
async function reviewedItems(runId: string, pages: (Page | undefined)[]): Promise<Item[]> {
  const { createSemanticArtifact } = await import("@/lib/artifacts/artifact-creation");
  const items: Item[] = [];
  for (const [i, page] of pages.entries()) {
    const { artifactId, representationRevisionId } = await createSemanticArtifact({
      ...(page ? { objectType: page.objectType, declaredMime: page.declaredMime } : await writableTextForm()),
      orgId, ownerLevel: "organization", ownerId: orgId, createdBy: userId, createdByRunId: runId,
      title: `Reviewed item ${i + 1}`, originKind: "agent_generated", skipFallbackClassification: true,
      stream: Readable.from([Buffer.from(page ? page.content : `Reviewed words ${i + 1} of ${runId}`)]),
    });
    items.push({ artifactId, representationRevisionId });
  }
  const { emitArtifactReviewGate } = await import("../../../../packages/agents/src/artifact-review-gate-store");
  for (const item of items) {
    const { gateId } = await emitArtifactReviewGate(
      { orgId, runId, reviewTaskId: randomUUID(), runGeneration: 0, targets: [item] });
    await admin.query(`UPDATE "${schema}".artifact_review_gates SET status='resolved', disposition='approve',
      fingerprint=$2, resolved_by=$3, resolved_at=now() WHERE id=$1`, [gateId, mac(gateId), userId]);
  }
  return items;
}

type Step = {
  component_type?: string;
  inputs?: { title: string; type?: string; default?: unknown }[];
  metadata?: { cinatra?: { publishes?: boolean } };
  data?: { input?: unknown } | string;
};
type Call = { stepId: string; kind: "model" | "passthrough"; tool: string; reason?: string };
type Trial = Call & { nodeId: string; gate: Step; step: Step; templateId: string; flow: object; rows: PublishRowsMap };
type Values = Record<string, unknown>;

function inputs(t: Trial, items: Item[], config: unknown) {
  const declaration = readOutwardStatement(config).declaration;
  const values: Values = {};
  for (const [position, input] of (t.gate.inputs ?? []).entries()) {
    const type = declaredType(input.type);
    values[input.title] = type === "array" ? [] : type === "object" ? {} : type === "boolean" ? true : "7";
    // Each number input gets its own, so two swapped rows are seen.
    if (type === "integer" || type === "number") values[input.title] = 7 + position;
  }
  // The call is about the first item. Every other row gets its own, so a mix-up between rows is seen.
  const item = items[0]!;
  let next = 0;
  for (const [index, row] of (t.rows[t.nodeId] ?? []).entries()) {
    const own = `row-${index + 1}@example.test`;
    if (row.kind === "artifacts") values[row.input] = [items[next++]];
    else if (row.kind === "list") {
      const record = Object.fromEntries(row.columns.map(c => [c.field, `row-${index + 1}-${c.field}@example.test`]));
      for (const source of Object.values(declaration?.bind?.fromRow ?? {})) {
        if (source.input === row.input && source.key) record[source.key] = item.artifactId;
      }
      values[row.input] = [record];
    } else if (values[row.input] === undefined || values[row.input] === "7") values[row.input] = own;
  }
  // An input no row shows keeps what its declaration gives it.
  const rowed = new Set((t.rows[t.nodeId] ?? []).map(row => row.input));
  for (const input of t.gate.inputs ?? []) {
    if (input.default !== undefined && !rowed.has(input.title)) values[input.title] = input.default;
  }
  const subject = declaration?.subject;
  const args = subject && subject !== "malformed"
    ? { [subject.artifactId]: item.artifactId, [subject.representationRevisionId]: item.representationRevisionId }
    : {};
  return { values, args };
}

/** Fills the slots of a form this test reads; any other template syntax, or a name nothing gives, fails. */
function fill(text: string, slot: RegExp, values: Values, put: (value: unknown, filters: string) => string): string {
  const written = text.replace(/\{#[\s\S]*?#\}/g, "");
  if (/\{[{%#]/.test(written.replace(slot, ""))) throw new Error(`a template this test cannot fill: ${text}`);
  return written.replace(slot, (_, name: string, filters = "") => {
    if (!Object.hasOwn(values, name)) throw new Error(`a template this test cannot fill, nothing gives ${name}: ${text}`);
    return put(values[name], filters);
  });
}

// Render only the substitutions admitted for deterministic step arguments.
function render(value: unknown, values: Values): unknown {
  if (Array.isArray(value)) return value.map(v => render(v, values));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, values)]));
  }
  if (typeof value !== "string") return value;
  return fill(value, /\{\{\s*(\w+)\s*(\|\s*tojson\s*)?\}\}/g, values,
    (given, json) => json ? JSON.stringify(given) : String(given));
}

type Proof = Pick<import("../../../../packages/agents/src/agent-run-serde").RunStepToolPolicy,
  "sourceSha256" | "executedSourceSha256" | "declarationSourceSha256"> &
  { contextId: string; stepId: string; executionAttemptId: string };

async function passthrough(t: Trial, proof: Proof, runId: string, decision: string, values: Values) {
  const { POST } = await import("@/app/api/agents/passthrough/route");
  const { contextId, stepId, executionAttemptId, sourceSha256, executedSourceSha256, declarationSourceSha256 } = proof;
  const signed = [contextId, stepId, executionAttemptId, sourceSha256, executedSourceSha256, declarationSourceSha256].join("\n");
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const s2 = mac(`s2\n${signed}\n${expiry}`);
  const data = dataOf(t.step as Part);
  return POST(new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: {
      "x-cinatra-bridge-token": bridgeToken,
      "content-type": "application/json", "x-cinatra-a2a-context-id": contextId,
      "x-cinatra-step-node": stepId, "x-cinatra-step-attestation": `s2:${expiry}:${s2}`,
      "x-cinatra-execution-attempt": executionAttemptId, "x-cinatra-raw-source": sourceSha256,
      "x-cinatra-executed-source": executedSourceSha256, "x-cinatra-declaration-source": declarationSourceSha256,
      "x-cinatra-publish-decision": decision,
      "x-cinatra-publish-decision-attestation": `s3:${expiry}:${mac(`s3\n${signed}\n${decision}\n${s2}\n${expiry}`)}`,
    },
    body: JSON.stringify({ agent_run_id: runId, tool: t.tool, input: render(data.input ?? {}, values) }),
  }));
}

type Schema = { type?: string | string[]; properties?: Record<string, Schema>; json_schema?: Schema };
type Port = Schema & { title: string; default?: unknown };
/** The type a declaration names beside null: the flow runtime reads a nullable type as that type. */
const declaredType = (type: unknown) => Array.isArray(type) ? type.find(entry => entry !== "null") : type;
type Part = {
  id?: string; name?: string; component_type?: string; url?: unknown; inputs?: Port[]; outputs?: Port[];
  template?: string; output_values?: Record<string, string>; data?: unknown; subflow?: unknown; metadata?: unknown;
};
type Flow = {
  component_type?: string; inputs?: Port[]; start_node?: unknown; nodes?: unknown[];
  $referenced_components: Record<string, Part>; data_flow_connections?: unknown[];
};
type Edge = { source: Part; output: string; destination: Part; input: string };

const nameOf = (part: Part) => part.id ?? part.name ?? String(part.component_type);

/** The component a reference of the flow names, by the product's reading. */
function partOf(flow: Flow, reference: unknown): Part {
  const found = binding.resolveHeldComponent(reference, [flow.$referenced_components]);
  if (!found) throw new Error(`the flow names a component it does not contain: ${JSON.stringify(reference)}`);
  return found as Part;
}

/** The data edges into one step, by the product's edge reader. That reader leaves out what it cannot read, so every
 * written edge has to be among those it gives. */
function edgesInto(flow: Flow, to: Part): Edge[] {
  const written = flow.data_flow_connections;
  if (!Array.isArray(written)) throw new Error("the flow writes no list of data edges, which this test does not read");
  const read = invariants.readStepDataEdges(flow) as Edge[];
  for (const entry of written) {
    const edge = partOf(flow, entry) as { source_node?: unknown; source_output?: unknown;
      destination_node?: unknown; destination_input?: unknown };
    const source = partOf(flow, edge.source_node), destination = partOf(flow, edge.destination_node);
    if (!read.some(r => r.source === source && r.destination === destination &&
      r.output === edge.source_output && r.input === edge.destination_input)) {
      throw new Error(`the flow has a data edge this test cannot read: ${JSON.stringify(entry)}`);
    }
  }
  const into = read.filter(edge => edge.destination === to);
  for (const { source, output } of into) {
    if (!portOf(flow, source, output)) {
      throw new Error(`${nameOf(source)}.${output}: an output the step does not declare, which this test cannot read`);
    }
  }
  return into;
}

/** The declaration of one output of a step, as the product reads them: its own list, and for a step that contains a flow
 * without one, that flow's; a start step without outputs hands its inputs on. */
function portOf(flow: Flow, part: Part, output: string): Port | undefined {
  const own = part.component_type === "FlowNode" && !Array.isArray(part.outputs)
    ? partOf(flow, part.subflow).outputs : part.outputs;
  return (part.component_type === "StartNode" && !own?.length ? part.inputs : own)?.find(p => p.title === output);
}

/** The `data` of a step, read as the compiler reads it. */
function dataOf(part: Part): {
  tool?: unknown; input?: Record<string, unknown>; result_input_passthrough?: unknown; result_id_field?: unknown;
} {
  const reading = steps.readStepData(part.data);
  if (!reading.data) throw new Error(`${nameOf(part)} has data this test cannot read`);
  return reading.data;
}

/** The tool and input of a step of the passthrough route; nothing for a step of another kind. */
function passedCall(part: Part) {
  if (part.component_type !== "ApiNode" || !binding.isHostPassthroughUrl(part.url)) return undefined;
  const { tool, input } = dataOf(part);
  if (typeof tool !== "string" || !tool || tool.includes("{{")) {
    throw new Error(`${nameOf(part)} names its tool in a form this test cannot read`);
  }
  return { tool, input };
}

/** The flow as the runtime loads it: the host's one placeholder is filled in, as the runtime fills it through the whole
 * document. The address of an `ApiNode` stays as written, which the product's readers know the passthrough route by. */
function asLoaded<T>(flow: T): T {
  const host = process.env.CINATRA_BASE_URL ?? "http://host.docker.internal:3000";
  return JSON.parse(JSON.stringify(flow), function (this: { component_type?: unknown }, key: string, value: unknown) {
    return typeof value === "string" && !(key === "url" && this.component_type === "ApiNode")
      ? value.replaceAll("{{CINATRA_BASE_URL}}", host) : value;
  }) as T;
}

/** What the data edges hand to one step, over its declared defaults. */
function handed(flow: Flow, to: Part, words: string): Values {
  const values: Values = {};
  for (const port of to.inputs ?? []) {
    if (port.default !== undefined) values[port.title] = port.default;
  }
  // Where two roads feed one input, the one a check program makes wins.
  const checked = (edge: Edge) => Number(edge.source.component_type === "PluginExtractNode");
  for (const edge of [...edgesInto(flow, to)].sort((a, b) => checked(a) - checked(b))) {
    values[edge.input] = made(flow, edge.source, edge.output, words);
  }
  return values;
}

/** The form of a read's answer where a check program takes it apart, by the tool; the ids are the sample ids. */
const SAMPLE_READS: Record<string, (words: string) => Values> = {
  drupal_node_read_for_edit: words => ({
    binding: { instanceId: "42", nid: 42, published: false, expected_changed: words },
    stored_fields: { title: [{ value: words }] },
  }),
};

/** The tools whose input the route gives back as it is written; another tool's may be shaped on the way. */
const GIVEN_BACK_AS_WRITTEN = new Set(["artifacts_get", "objects_save"]);

/** The fields every save answers. A write answers its change set too; a save with `ifAbsent: true` that finds its
 * record answers the stored version and data in its place. */
const SAVED = ["objectId", "type", "isNew", "wasMerged", "confidence"];
const WRITTEN = [...SAVED, "changeSetId"];

/** Whether a save asks to leave a record that is there as it is. A save the route refuses fails here: one with a
 * `_shape` field, and one whose `ifAbsent` is not true or false. */
const onlyIfAbsent = (input: Record<string, unknown> | undefined) => {
  if (input && Object.hasOwn(input, "_shape")) throw new Error("a save with `_shape`, which the route refuses");
  if (!["boolean", "undefined"].includes(typeof input?.ifAbsent)) {
    throw new Error("a save whose ifAbsent is not written as true or false, which this test cannot read");
  }
  return input?.ifAbsent === true;
};

/** The fields the route answers for each of these tools. */
const ANSWERED: Record<string, (input: Record<string, unknown>) => string[]> = {
  artifacts_get: () => ["artifact"],
  // Of a save that may answer either way, only what both answers have is taken as answered.
  objects_save: input => onlyIfAbsent(input) ? SAVED : WRITTEN,
  artifact_materialize: input => readArtifactMaterializeForm(input).form === "list" ? ["artifacts", "reviewTargets"]
    : ["artifactId", "representationRevisionId", "deduped",
      // As the route's shaper: a null id or a null base revision is none.
      ...(input.artifactId != null && input.baseRepresentationRevisionId != null ? ["revision"] : [])],
};

/** The outputs of an `ApiNode` that the runtime fills itself: the whole answer as text, and its status. */
const RUNTIME_OUTPUTS = ["http_response", "http_status_code"];

/** The field of an input given back that the route writes the call's id over; the route gets it as the flow fills it. */
const writtenOver = (named: unknown) => {
  if (typeof named === "string" && /\{[{%#]/.test(named)) {
    throw new Error("the field the id is written over is a template, which this test cannot read");
  }
  return typeof named === "string" ? named : "id";
};

/** One output of a step: a template and a check program run as written, and a field the route gives back is the step's
 * own written input; what the other kinds would answer is a sample. */
function made(flow: Flow, part: Part, output: string, words: string): unknown {
  const unread = (what: string) => new Error(`${nameOf(part)}.${output}: ${what}, which this test cannot read`);
  if (part.component_type === "PluginExtractNode") {
    const program = part.output_values?.[output];
    if (!program) throw unread("a check step without a program for the output");
    const values = handed(flow, part, words);
    if (typeof values.text !== "string") throw unread("a check step without a text to read");
    const run = spawnSync("jq", ["-c", program], { input: values.text, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    // As the flow runtime: a program that gives nothing or null, or fails on its text, leaves the declared default. A
    // program that does not compile (jq's exit status 3) is not read.
    const answered = run.status === 0 && run.stdout.trim() !== "";
    const answer: unknown = answered ? JSON.parse(run.stdout) : null;
    const fallback = portOf(flow, part, output)?.default;
    if (answer === null && fallback !== undefined && !run.error && run.status !== 3) return fallback;
    if (!answered) throw new Error(`${nameOf(part)}.${output}: ${run.error ?? (run.stderr || "the program gives nothing")}`);
    return answer;
  }
  if (part.component_type === "PluginTemplateNode") {
    if (typeof part.template !== "string") throw unread("a template step without a template");
    return fill(part.template, /\{\{\s*(\w+)(\s*\|\s*tojson(?:\s*\|\s*(?:tojson|replace\('`', '\\\\u0060'\)))*)\s*\}\}/g,
      handed(flow, part, words),
      // Each filter takes what the one before it made, as the flow runs them.
      (given, filters) => filters.match(/tojson|replace/g)!.reduce<unknown>((written, filter) => filter === "tojson"
        ? JSON.stringify(written) : String(written).replaceAll("`", "\\u0060"), given) as string);
  }
  if (!["StartNode", "ApiNode", "InputMessageNode", "FlowNode"].includes(part.component_type ?? "")) {
    throw unread(`a value from a ${part.component_type}`);
  }
  if (part.component_type === "ApiNode" && RUNTIME_OUTPUTS.includes(output)) {
    throw unread("an output the runtime fills with the whole answer or its status");
  }
  const call = passedCall(part);
  // Whether the output is the field the route writes the call's id over.
  let isId = false;
  if (call) {
    const { result_input_passthrough: echoes, result_id_field: saved } = dataOf(part);
    // Where the route gives a step's input back, that settles every field but the one it writes the call's id over.
    if (echoes === true) {
      if (!GIVEN_BACK_AS_WRITTEN.has(call.tool)) throw unread("an input the route may shape before it gives it back");
      const absent = call.tool === "objects_save" && onlyIfAbsent(call.input);
      // The route writes what the call answers under that name there: a save answers its id, and a read of an artifact
      // answers only `artifact`, so any other field is given nothing.
      if (output === writtenOver(saved)) {
        if (call.tool === "artifacts_get" && output !== "artifact") return null;
        // Either answer of the save counts here: one with that field would be written where the id goes.
        const answers = [...WRITTEN, ...(absent ? ["version", "data"] : [])];
        if (call.tool === "objects_save" && output !== "objectId" && answers.includes(output)) {
          throw unread("a field of the save that the route answers where the id goes");
        }
        isId = true;
      } else {
        const echoed = call.tool === "objects_save" ? call.input?.rawData : call.input;
        if (echoed && typeof echoed === "object" && Object.hasOwn(echoed, output)) {
          return render((echoed as Values)[output], handed(flow, part, words));
        }
        const written = part.outputs?.find(p => p.title === output)?.default;
        if (written === undefined) throw unread("an output the input given back does not contain");
        return written;
      }
    } else if (Object.hasOwn(ANSWERED, call.tool) && !ANSWERED[call.tool]!(call.input ?? {}).includes(output)) {
      // Where the route fixes what a tool answers, another output takes its declared default.
      const fallback = portOf(flow, part, output)?.default;
      if (fallback !== undefined) return fallback;
      if (output !== "error") throw unread("an output the call does not answer");
    }
  }
  const sample = SAMPLE_READS[call?.tool ?? ""]?.(words);
  if (sample && output in sample) return sample[output];
  const port = portOf(flow, part, output);
  // The start of a run takes what the flow itself writes as a default, an empty one too, as the compiler reads it; the
  // copy on the start step does not decide. The platform fills the run's own id, under either of its names.
  const written = part.component_type === "StartNode" && !PLATFORM_FILLED_INPUTS.includes(output)
    ? flow.inputs?.find(p => p.title === output) : undefined;
  if (written && "default" in written) return written.default;
  if (!port) throw unread("an output the step does not declare");
  const type = declaredType(port.type);
  // A read that answered reports no error: the empty value of the type it declares.
  if (output === "error" && !isId) return EMPTY.has(type) ? EMPTY.get(type) : {};
  if (!type || type === "string") return "42";
  return sampleOf(port, words);
}

const EMPTY = new Map<unknown, unknown>([["string", ""], ["array", []], ["boolean", false], ["integer", 0], ["number", 0]]);

/** A sample of a declaration; a text, and a field that names no type, is the sample words. */
function sampleOf(schema: Schema, words: string): unknown {
  const type = declaredType(schema.type);
  if (type === "array") return [];
  if (type === "integer" || type === "number") return 42;
  if (type === "boolean") return true;
  if (type !== "object") return words;
  // The members as the compiler reads them, written at the top or under `json_schema`.
  const { properties = {} } = compiler.readPropertyNesting({ ...schema, type });
  return Object.fromEntries(Object.entries(properties).map(([name, field]) => [name, sampleOf(field as Schema, words)]));
}

/** Runs every template and check program above a publishing step, whatever its rows show. */
function runAbove(flow: Flow, nodeId: string, words: string) {
  const seen = new Set<Part>();
  const open = [partOf(flow, nodeId)];
  while (open.length) {
    const to = open.pop()!;
    if (seen.has(to)) continue;
    seen.add(to);
    for (const edge of edgesInto(flow, to)) {
      made(flow, edge.source, edge.output, words);
      // Every program of a check step runs, also one whose output no road to the publishing step takes.
      for (const output of Object.keys(edge.source.output_values ?? {})) made(flow, edge.source, output, words);
      // The runtime asks for every output a step declares, read or not: each one of a call with a fixed answer is read.
      if (Object.hasOwn(ANSWERED, passedCall(edge.source)?.tool ?? "")) {
        // The runtime's own outputs are always there; one is read only where an edge takes it.
        for (const port of edge.source.outputs ?? []) {
          if (!RUNTIME_OUTPUTS.includes(port.title!)) made(flow, edge.source, port.title!, words);
        }
      }
      open.push(edge.source);
    }
  }
}

/** The page the flow files for each items row of a publishing step, in the order of the rows; nothing for a row whose
 * item no filing step makes. A step without an items row has one ordinary item. */
function filed(t: Pick<Trial, "flow" | "rows" | "nodeId">, words: string): (Page | undefined)[] {
  const flow = t.flow as Flow;
  const feeding = (to: Part, input: string): Edge | undefined => {
    const edges = edgesInto(flow, to).filter(edge => edge.input === input);
    if (edges.some(edge => edge.source !== edges[0]!.source || edge.output !== edges[0]!.output)) {
      throw new Error(`${nameOf(to)}.${input} is fed by two outputs, which this test cannot read`);
    }
    return edges[0];
  };
  const materializes = (part: Part) => passedCall(part)?.tool === "artifact_materialize";
  /** The step that made the item an `artifacts_get` hands on: the step it takes the id from, where it gives its input
   * back and the field the row takes contains that one item, with the revision from the same step. */
  const readFrom = (read: Part, field: string): Part => {
    const unread = new Error(`${t.nodeId}: the item is read in a form this test cannot read`);
    const { input, result_input_passthrough: echoes, result_id_field: saved } = dataOf(read);
    const slot = (value: unknown) => typeof value === "string" ? /^\{\{\s*(\w+)\s*\}\}$/.exec(value)?.[1] : undefined;
    const list = input?.[field];
    // The route writes the call's own id over one field of the input it gives back, `id` where the step names none. An
    // artifacts read answers no id, so a row that takes that field would get nothing.
    if (echoes !== true || field === writtenOver(saved) || !Array.isArray(list) || list.length !== 1) throw unread;
    const item = list[0] as Partial<Item> | null;
    const id = slot(input?.artifactId), revision = slot(item?.representationRevisionId);
    if (!id || slot(item?.artifactId) !== id || !revision) throw unread;
    const from = feeding(read, id), at = feeding(read, revision);
    if (!from || !at || from.source !== at.source) throw unread;
    if (passedCall(from.source)?.tool === "artifacts_get") throw unread;
    if (materializes(from.source) && (from.output !== "artifactId" || at.output !== "representationRevisionId")) {
      throw unread;
    }
    return from.source;
  };
  const pages = (t.rows[t.nodeId] ?? []).filter(row => row.kind === "artifacts").map((row): Page | undefined => {
    const fed = feeding(partOf(flow, t.nodeId), row.input);
    if (!fed) throw new Error(`${t.nodeId}: nothing feeds the items row ${row.input}`);
    let source = fed.source;
    let call = passedCall(source);
    // A step that only reads the filed item on: follow it back to the step that files it.
    let asked: unknown;
    if (call?.tool === "artifacts_get") {
      const read = source;
      source = readFrom(read, fed.output);
      // The type the read names, filled as the flow fills it: the product refuses an item of another type.
      if (call.input?.objectType !== undefined) asked = render(call.input.objectType, handed(flow, read, words));
      call = passedCall(source);
    }
    if (call?.tool !== "artifact_materialize") return undefined;
    const input = call.input ?? {};
    const written = (typeof input.content === "string" ? input.content : "").replace(/\{#[\s\S]*?#\}/g, "").trim();
    const member = /^\{\{\s*(\w+)\s*\|\s*tojson\s*\}\}$/.exec(written)?.[1];
    // A filing step that gives its input back answers without the new item's ids.
    if (!member || input.memberContentField || input.memberTitleField || !input.objectTypeId
      || dataOf(source).result_input_passthrough === true) {
      throw new Error(`${nameOf(source)} files in a form this test cannot read`);
    }
    // The product's own reading of the call, with the values the flow hands the step, says what is filed: the whole
    // JSON text of the value, a list too, or the one field the call names. As in the route, the list shaper reads it
    // first and refuses a list-only field.
    const raw = render(input, handed(flow, source, words)) as Record<string, unknown>;
    shapeArtifactMaterializeListInput(raw);
    const shaped = shapeArtifactMaterializeInput(raw);
    if (asked !== undefined && asked !== String(shaped.objectTypeId)) {
      throw new Error(`${t.nodeId}: the item is read as another type than it is filed as`);
    }
    return { content: shaped.content, objectType: String(shaped.objectTypeId), declaredMime: shaped.declaredMime };
  });
  return pages.length ? pages : [undefined];
}

/** The values a publishing step has at its card. What the flow feeds an input that no row shows replaces the made-up
 * value: the product compares it with what the card shows. Where an item is a filed page, a check program's value
 * replaces a row's too; where two roads feed one input, the check program's wins. */
function gateValues(t: Trial, items: Item[], pages: (Page | undefined)[], config: unknown, words: string) {
  const flow = t.flow as Flow;
  const { values, args } = inputs(t, items, config);
  const rowed = new Set((t.rows[t.nodeId] ?? []).map(r => r.input));
  const shown = pages.some(page => !!page);
  // An items row that no filing step fills keeps its ordinary item, whatever a check program makes for it.
  const bare = new Set((t.rows[t.nodeId] ?? []).filter(r => r.kind === "artifacts")
    .filter((_, i) => !pages[i]).map(r => r.input));
  const checked = (edge: Edge) => Number(edge.source.component_type === "PluginExtractNode");
  for (const edge of [...edgesInto(flow, partOf(flow, t.nodeId))].sort((a, b) => checked(a) - checked(b))) {
    if (!rowed.has(edge.input) || (shown && checked(edge) && !bare.has(edge.input))) {
      values[edge.input] = made(flow, edge.source, edge.output, words);
    }
  }
  return { values, args };
}

/** The part of a step's values its stop shows: the host's stop takes the inputs a data edge feeds, and no other. */
function surfaced(t: Pick<Trial, "flow" | "nodeId">, values: Values): Values {
  const flow = t.flow as Flow;
  const fed = new Set(edgesInto(flow, partOf(flow, t.nodeId)).map(edge => edge.input));
  return Object.fromEntries(Object.entries(values).filter(([input]) => fed.has(input)));
}

async function exercise(t: Trial) {
  calls.length = 0;
  const runId = randomUUID(), executionAttemptId = randomUUID(), contextId = randomUUID();
  await admin.query(`INSERT INTO "${schema}".agent_runs
    (id,template_id,org_id,status,input_params,run_by,execution_attempt_id,a2a_context_id,execution_deadline_at,dispatch_publish_rows)
    VALUES ($1,$2,$3,'running','{}',$4,$5,$6,now()+interval '1 hour',$7)`,
    [runId, t.templateId, orgId, userId, executionAttemptId, contextId, JSON.stringify(t.rows)]);
  const { sessionAuthorityFromResolvedRole } = await import("@/lib/org-write/authority");
  const authority = sessionAuthorityFromResolvedRole(orgId, "org_owner");
  const serde = await import("../../../../packages/agents/src/agent-run-serde");
  const policy = serde.createRunStepToolPolicy({ contextId, rawSource: JSON.stringify(t.flow) });
  await serde.bindRunStepToolPolicy({ orgId, runId, executionAttemptId, authority, policy });
  const { sourceSha256, executedSourceSha256, declarationSourceSha256 } = policy;
  const proof = { sourceSha256, executedSourceSha256, declarationSourceSha256, contextId, stepId: t.stepId, executionAttemptId };
  // Keep the frame minted while live, so a stopped run faces a valid pre-stop caller.
  const { mintRunWriteAuthorityForMcp } = await import("@/lib/org-write/run-authority-mint");
  const orgWriteAuthority = await mintRunWriteAuthorityForMcp({ runId, orgId, executionAttemptId });
  expect(orgWriteAuthority).toBeDefined();
  const pages = filed(t, "New words");
  const { values, args } = gateValues(t, await reviewedItems(runId, pages), pages, configs.get(t.tool), "New words");
  const actions = await import("../../../../packages/agents/src/publish-decision-actions");
  const { readAgentRunById } = await import("../../../../packages/agents/src/store");
  const run = await readAgentRunById(runId);
  if (!run) throw new Error("Missing seeded run");
  const taskId = randomUUID(), node = actions.PUBLISH_GATE_NODE_PREFIX + t.nodeId;
  expect(await actions.holdRunAtPublishGate({
    run, authority, fromStatus: "running",
    claim: { node, attestation: `g1:${mac(`g1\n${contextId}\n${taskId}\n${node}`)}` },
    task: { id: taskId, contextId, history: [{ role: "agent", parts: [{ kind: "text", text: JSON.stringify(surfaced(t, values)) }] }] },
  })).toBe(true);
  const status = async () => (await readAgentRunById(runId))?.status;
  expect(await status()).toBe("pending_approval");
  const open = await admin.query(`SELECT id,node_id FROM "${schema}".agent_run_publish_decisions
    WHERE run_id=$1 AND status='parked'`, [runId]);
  expect(open.rows).toEqual([{ id: expect.any(String), node_id: t.nodeId }]);
  const decisionId: string = open.rows[0].id;
  // The card opens through its session entry, as the host calls it: a pending card the signed-in person may decide.
  const card = await import("../../../../packages/agents/src/publish-decision-card-actions");
  const drawn = await card.getPublishDecisionCardStateAction({ runId });
  expect(drawn).toMatchObject({ state: "pending", runId, decisionId, mayDecide: true });
  // The card offers "Do not allow" for a decision still to be taken; one that was allowed already offers Allow alone.
  expect(drawn).not.toHaveProperty("resumeOnly");
  // "Do not allow" as the card sends it, with the run and the decision the card itself names.
  const named = drawn as { runId: string; decisionId: string };
  expect(await card.decidePublishDecisionCardAction(
    { runId: named.runId, decisionId: named.decisionId, answer: "decline", note: "" })).toBe("decided");
  const decision = await admin.query(`SELECT status FROM "${schema}".agent_run_publish_decisions WHERE id=$1`, [decisionId]);
  expect(decision.rows).toEqual([{ status: "declined" }]);
  expect(await status()).toBe("stopped");
  expect(calls).toEqual([]);
  /** The flow's call after the decline: it has to be refused, and nothing is delivered. */
  const call = async () => {
    if (t.kind === "model") {
      const { mcpRequestContextStorage } = await import("../../../../packages/mcp-server/src/request-context");
      const result = await mcpRequestContextStorage.run({
        orgId, runId, userId, platformRole: "platform_admin", orgRole: "org_owner", orgWriteAuthority,
        verifiedStepId: t.stepId, verifiedExecutedSource: proof, verifiedPublishDecisionId: decisionId,
      }, () => tools[t.tool]!.handler(args, {}));
      return { refused: result.isError === true, said: JSON.stringify(result.content) };
    }
    const response = await passthrough(t, proof, runId, decisionId, values);
    return { refused: response.status === 403, said: `${response.status} ${await response.text()}` };
  };
  const answer = await call();
  expect(answer.refused, answer.said).toBe(true);
  expect(calls).toEqual([]);
  expect(await status()).toBe("stopped");
}

type Pack = { cinatra: { dependencies?: { kind: string; requirement: string; packageName: string }[] } };
type Agent = {
  name: string;
  flow: Record<string, unknown> & {
    nodes?: { $component_ref: string }[];
    $referenced_components?: Record<string, Step>;
  };
  pkg: Pack;
};

/** Why an agent is taken for a writer, from its flow and its package: a declared publishing step, a named tool that
 * writes outside, or a review of its own with a required connector that states such a tool. No list names an agent. */
function writerReasons(flow: Agent["flow"], pkg: Pack, named: Call[], recorded: Set<string>,
  known = { outward, stated, writers }) {
  const reasons = new Set<string>();
  invariants.forEachRunStep(flow, ({ node, id, path }) => {
    if ((node as Step).metadata?.cinatra?.publishes === true) reasons.add(`publishes at ${id ?? path}`);
  });
  for (const reason of toolReasons(named, recorded, known)) reasons.add(reason);
  const review = flow.nodes?.some(entry => {
    const step = partOf(flow as unknown as Flow, entry);
    return step.component_type === "InputMessageNode" && binding.readArtifactReviewTargetsInput(step) !== undefined;
  });
  for (const dep of pkg.cinatra.dependencies ?? []) {
    if (review && dep.kind === "connector" && dep.requirement === "required" && known.writers.has(dep.packageName)) {
      reasons.add(`reviews artifacts and requires outward connector ${dep.packageName}`);
    }
  }
  return [...reasons];
}

it("reads an outward declaration from any package, not only from a connector", () => {
  const connectors = new Set(["@made-up/chat-connector"]);
  const read = (config: object, owner?: string) => readServed("made_up_send", config, owner, connectors, new Set());
  expect(read({ outward: {} }, "@made-up/note-agent")).toEqual({ writes: true, served: true });
  expect(read({ outward: {} })).toEqual({ writes: true, served: true });
  expect(read({ outward: "none" }, "@made-up/note-agent")).toEqual({ writes: false, served: false });
  expect(read({}, "@made-up/chat-connector")).toEqual({ writes: false, served: true });
});

/** A made-up flow of the given steps and data edges `[from, output, to, input]`, each written as a reference. */
function madeUpFlow(parts: Record<string, Part>, edges: [string, string, string, string][] = []): Flow {
  const refs = Object.fromEntries(Object.entries({ start: { component_type: "StartNode" }, ...parts })
    .map(([id, part]) => [id, { id, ...part } as Part]));
  const ref = (id: string) => ({ $component_ref: id });
  return { component_type: "Flow", start_node: ref("start"), nodes: Object.keys(refs).map(ref),
    $referenced_components: refs, data_flow_connections: edges.map(([from, output, to, input]) =>
      ({ source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input })) };
}

const passing = (tool: string, input: Record<string, unknown> = {}) =>
  ({ component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool, input } });
const template = (text: string, given?: string): Part => ({ component_type: "PluginTemplateNode", template: text,
  inputs: [{ title: "x", default: given }], outputs: [{ title: "output" }] });
const declaring = (...titles: string[]): Port[] => titles.map(title => ({ title }));

/** What every made-up filing step names; the product refuses a call without these. */
const NOTE_TYPE = "@made-up/note-artifacts:note";
const FILING = { extension: "@made-up/note-artifacts", objectTypeId: NOTE_TYPE, declaredMime: "text/plain",
  node_id: "file", title: "A page" };

/** A made-up step that files a page in the given form and hands a read's answer on to an input no row shows. */
function madeUpFiling(input: Record<string, string>, words = '{"title": {{ x | tojson | tojson }}}') {
  const flow = madeUpFlow({
    read: { ...passing("note_read"), outputs: [{ title: "binding", type: "object", json_schema: { properties: { id: {} } } }] },
    form: template(words, "a"),
    file: { ...passing("artifact_materialize", { ...FILING, ...input }),
      outputs: [{ title: "items", type: "array" }] },
    publish: passing("note_send"),
  }, [["file", "items", "publish", "items"], ["read", "binding", "publish", "binding"], ["form", "output", "file", "page"]]);
  const rows = { publish: [{ kind: "artifacts", input: "items" }] } as unknown as PublishRowsMap;
  return { flow, rows, nodeId: "publish", kind: "passthrough" as const };
}

/** The values at the card of a made-up publishing step. */
const valuesAt = (made: Pick<Trial, "flow" | "rows" | "nodeId">, kind: Call["kind"] = "passthrough") =>
  gateValues({ ...made, kind, gate: { inputs: [{ title: "items" }, { title: "binding" }] } } as unknown as Trial,
    [{ artifactId: "a", representationRevisionId: "a-1" }], filed(made, "w"), { outward: {} }, "w").values;

it("hands an input without a row what the flow feeds it on a step with text rows only, also a model step", () => {
  const flow = madeUpFlow({ form: template("{{ x | tojson }}", "a"), publish: passing("note_send") },
    [["form", "output", "publish", "binding"]]);
  const rows = { publish: [{ label: "Items", input: "items" }] } as unknown as PublishRowsMap;
  for (const kind of ["passthrough", "model"] as const) {
    expect(valuesAt({ flow, rows, nodeId: "publish" }, kind), kind)
      .toEqual({ items: "row-1@example.test", binding: '"a"' });
  }
});

it("reads the filed item of every items row, each for itself", () => {
  const made = madeUpFiling({ content: "{{ page | tojson }}" });
  const refs = made.flow.$referenced_components;
  const filing = (objectTypeId: string, content: string) => ({ ...passing("artifact_materialize",
    { ...FILING, objectTypeId, content }), id: "second", outputs: [{ title: "items", type: "array" }] });
  refs.second = filing(`${NOTE_TYPE}-two`, "{{ page | tojson }}");
  refs.other = { ...template('{"title": {{ x | tojson }}}', "b"), id: "other" };
  const ref = (id: string) => ({ $component_ref: id });
  made.flow.data_flow_connections!.push(
    { source_node: ref("other"), source_output: "output", destination_node: ref("second"), destination_input: "page" },
    { source_node: ref("second"), source_output: "items", destination_node: ref("publish"), destination_input: "more" });
  (made.rows.publish as unknown[]).push({ kind: "artifacts", input: "more" });
  // The filed words are the input the filing step was handed, so two rows show two pages.
  const [first, second] = filed(made, "w");
  expect([first?.objectType, second?.objectType]).toEqual([NOTE_TYPE, `${NOTE_TYPE}-two`]);
  expect([first?.content, second?.content])
    .toEqual([JSON.stringify('{"title": "\\"a\\""}'), JSON.stringify('{"title": "b"}')]);
  refs.second = filing(`${NOTE_TYPE}-two`, "{{ page }}");
  expect(() => filed(made, "w")).toThrow("second files in a form this test cannot read");
  made.flow.data_flow_connections!.push(
    { source_node: ref("file"), source_output: "items", destination_node: ref("publish"), destination_input: "more" });
  expect(() => filed(made, "w")).toThrow("publish.more is fed by two outputs");
  // Two outputs of one step are two roads as well.
  const twice = madeUpFiling({ content: "{{ page | tojson }}" });
  twice.flow.$referenced_components.file!.outputs = declaring("items", "other");
  twice.flow.data_flow_connections!.push(
    { source_node: ref("file"), source_output: "other", destination_node: ref("publish"), destination_input: "items" });
  expect(() => filed(twice, "w")).toThrow("publish.items is fed by two outputs");
});

it("runs every program of a check step above a publishing step", () => {
  const flow = madeUpFlow({
    form: template('{"title": {{ x | tojson }}}', "a"),
    check: { component_type: "PluginExtractNode", inputs: [{ title: "text" }], outputs: declaring("title", "other"),
      output_values: { title: ".title", other: ".title + 1" } },
    publish: passing("note_send"),
  }, [["form", "output", "check", "text"], ["check", "title", "publish", "words"]]);
  expect(() => runAbove(flow, "publish", "w")).toThrow("check.other");
  flow.$referenced_components.check!.output_values!.other = ".title";
  expect(() => runAbove(flow, "publish", "w")).not.toThrow();
});

it("hands an input without a row what the flow feeds it, and fails on a filing form it does not know", () => {
  const known = madeUpFiling({ content: "{# hint #}{{ page | tojson }}" });
  expect(valuesAt(known).binding).toEqual({ id: "w" });
  for (const input of [{ content: "{{ page }}" }, { content: "{{ page.members | tojson }}" },
    { content: "{{ page | tojson }}", memberContentField: "body" },
    { content: "{{ page | tojson }}", memberTitleField: "body" },
    { content: "{{ page | tojson }}", objectTypeId: "" },
    { content: ["{{ page | tojson }}"] as unknown as string }] as Record<string, string>[]) {
    expect(() => filed(madeUpFiling(input), "w")).toThrow("files in a form this test cannot read");
  }
  const echoing = madeUpFiling({ content: "{{ page | tojson }}" });
  Object.assign(echoing.flow.$referenced_components.file!.data as object, { result_input_passthrough: true });
  expect(() => filed(echoing, "w")).toThrow("files in a form this test cannot read");
});

it("files what the product's own reading of the call files: a list whole, one named field alone", () => {
  const filedFrom = (input: Record<string, string>) => {
    const flow = madeUpFlow({
      form: template("{}"),
      check: { component_type: "PluginExtractNode", inputs: [{ title: "text" }], outputs: declaring("list", "page", "none"),
        output_values: { list: '[{content: "first"}, {body: "second"}]', page: '{body: "Words"}', none: '""' } },
      file: { ...passing("artifact_materialize", { ...FILING, ...input }), outputs: declaring("items") },
      publish: passing("note_send"),
    }, [["form", "output", "check", "text"], ["check", "list", "file", "list"], ["check", "page", "file", "page"],
      ["check", "none", "file", "none"], ["file", "items", "publish", "items"]]);
    const rows = { publish: [{ kind: "artifacts", input: "items" }] } as unknown as PublishRowsMap;
    return filed({ flow, rows, nodeId: "publish" }, "w")[0]?.content;
  };
  expect(filedFrom({ content: "{{ list | tojson }}" })).toBe('[{"content":"first"},{"body":"second"}]');
  expect(filedFrom({ content: "{{ page | tojson }}" })).toBe('{"body":"Words"}');
  expect(filedFrom({ content: "{{ page | tojson }}", contentJsonField: "body" })).toBe("Words");
  expect(() => filedFrom({ content: "{{ page | tojson }}", contentJsonField: "gone" })).toThrow("did not resolve");
  expect(() => filedFrom({ content: "{{ gone | tojson }}" })).toThrow("nothing gives gone");
  // What the shapers refuse with the handed values fails here: a title that comes out empty, or a list-only field.
  expect(() => filedFrom({ content: "{{ page | tojson }}", title: "{{ none }}" })).toThrow("input.title");
  expect(() => filedFrom({ content: "{{ page | tojson }}", memberKeyField: "body" })).toThrow("memberKeyField");
});

it("samples an answer by the type its output declares", () => {
  const flow = madeUpFlow({
    read: { ...passing("note_read"), outputs: [
      { title: "count", type: "integer" }, { title: "open", type: "boolean" }, { title: "key", type: "string" },
      { title: "page", type: "object", json_schema: { properties: { size: { type: "number" }, tags: { type: "array" },
        meta: { type: "object", properties: { on: { type: "boolean" } } }, name: {} } } },
      // Members written at the top, and types that may be null.
      { title: "top", type: ["object", "null"], properties: { size: { type: ["integer", "null"] },
        meta: { type: ["object", "null"], json_schema: { properties: { name: { type: "string" } } } } } }] },
    nested: { component_type: "FlowNode", subflow: "inner", outputs: [{ title: "own", type: "integer" }] },
    bare: { component_type: "FlowNode", subflow: "inner" },
    none: { component_type: "FlowNode", subflow: "inner", outputs: [], inputs: [{ title: "own", type: "integer" }] },
    inner: { component_type: "Flow", outputs: [{ title: "own", type: "boolean" }] },
    taking: { ...passing("note_read"), inputs: [{ title: "own", type: "integer" }] },
  });
  const read = (output: string, step = "read") => made(flow, flow.$referenced_components[step]!, output, "w");
  expect(["count", "open", "key"].map(output => read(output))).toEqual([42, true, "42"]);
  expect(read("page")).toEqual({ size: 42, tags: [], meta: { on: true }, name: "w" });
  expect(read("top")).toEqual({ size: 42, meta: { name: "w" } });
  expect([read("own", "nested"), read("own", "bare")]).toEqual([42, true]);
  // Only a start step hands its inputs on.
  for (const step of ["none", "taking"]) expect(() => read("own", step), step).toThrow("an output the step does not declare");
});

it("gives an output the route does not answer its declared default, whatever the step declares", () => {
  const ports: Port[] = [{ title: "artifact", type: "object", json_schema: { properties: { objectType: {} } } },
    ...["artifactId", "representationRevisionId", "revision", "deduped", "artifacts", "objectId", "type", "error",
      "title", "version", "changeSetId"].map(title => ({ title, type: "string" })),
    { title: "reviewTargets", type: "string", default: "[]" },
    { title: "objectTypeServedVersion", type: "string", default: "current" }];
  const list = { memberContentField: "body", memberTitleField: "title" };
  const at = (tool: string, input: Record<string, unknown>) => {
    const flow = madeUpFlow({ call: { ...passing(tool, input), outputs: ports } });
    return (output: string) => made(flow, flow.$referenced_components.call!, output, "w");
  };
  const read = at("artifacts_get", {});
  expect(["artifact", "reviewTargets", "error"].map(output => read(output))).toEqual([{ objectType: "w" }, "[]", ""]);
  const filing = at("artifact_materialize", {});
  expect(["artifactId", "deduped", "reviewTargets"].map(output => filing(output))).toEqual(["42", "42", "[]"]);
  expect(at("artifact_materialize", { artifactId: "a", baseRepresentationRevisionId: "r" })("revision")).toBe("42");
  expect(() => at("artifact_materialize", { artifactId: null, baseRepresentationRevisionId: null })("revision"))
    .toThrow("an output the call does not answer");
  expect(["artifacts", "reviewTargets"].map(output => at("artifact_materialize", list)(output))).toEqual(["42", "42"]);
  expect(["objectId", "type", "objectTypeServedVersion"].map(output => at("objects_save", {})(output)))
    .toEqual(["42", "42", "current"]);
  expect(at("objects_save", {})("changeSetId")).toBe("42");
  expect(at("objects_save", { ifAbsent: false })("changeSetId")).toBe("42");
  for (const output of ["changeSetId", "version"]) {
    expect(() => at("objects_save", { ifAbsent: true })(output), output).toThrow("an output the call does not answer");
  }
  expect(() => at("objects_save", { ifAbsent: "{{ once }}" })("changeSetId")).toThrow("not written as true or false");
  expect(() => at("objects_save", { _shape: "campaign" })("objectId")).toThrow("which the route refuses");
  expect(() => at("objects_save", { ifAbsent: false })("version")).toThrow("an output the call does not answer");
  // Another tool's answer is a sample for every output.
  expect(at("note_read", {})("title")).toBe("42");
  for (const [answered, output] of [[read, "title"], [filing, "revision"], [filing, "artifacts"],
    [at("artifact_materialize", list), "artifactId"], [at("objects_save", {}), "title"],
    [at("objects_save", {}), "version"]] as const) {
    expect(() => answered(output), output).toThrow("an output the call does not answer");
  }
});

it("leaves a check program's output at its default where the program gives nothing, null or fails", () => {
  const defaulted = ["found", "missing", "nothing", "failing", "broken"];
  const flow = madeUpFlow({ check: { component_type: "PluginExtractNode", inputs: [{ title: "text", default: "{}" }],
    outputs: [...defaulted.map(title => ({ title, type: "string", default: "Untitled" })),
      { title: "bare", type: "string" }, { title: "long", type: "string" }],
    output_values: { found: '"x"', missing: ".title", nothing: "empty", failing: 'error("none")', broken: ".[",
      bare: 'error("none")', long: '"x" * 1100000' } } });
  const at = (output: string) => made(flow, flow.$referenced_components.check!, output, "w");
  // A long answer is an answer: the test runner's own output limit does not decide it.
  expect(at("long")).toHaveLength(1_100_000);
  expect(["found", "missing", "nothing", "failing"].map(output => at(output)))
    .toEqual(["x", "Untitled", "Untitled", "Untitled"]);
  for (const output of ["broken", "bare"]) expect(() => at(output), output).toThrow(`check.${output}`);
});

it("gives the stop only the inputs a data edge feeds", () => {
  const flow = madeUpFlow({ form: template("{{ x | tojson }}", "a"), publish: passing("note_send") },
    [["form", "output", "publish", "words"]]);
  expect(surfaced({ flow, nodeId: "publish" }, { words: "a", unfed: "only for the call" })).toEqual({ words: "a" });
});

it("gives an output named error the empty value of its type", () => {
  const types = ["string", "array", "boolean", ["boolean", "null"], "integer", "number", "object", undefined];
  const flow = madeUpFlow(Object.fromEntries(types.map((type, i) =>
    [`read-${i}`, { ...passing("note_read"), outputs: [{ title: "error", type: type as string }] }])));
  expect(types.map((_, i) => made(flow, flow.$referenced_components[`read-${i}`]!, "error", "w")))
    .toEqual(["", [], false, false, 0, 0, {}, {}]);
  // A step that declares no such output has none to give.
  expect(() => made(flow, flow.$referenced_components.start!, "error", "w")).toThrow("an output the step does not declare");
});

it("takes the written default of a flow input from the flow, for the start of a run", () => {
  const flow = madeUpFlow({
    start: { component_type: "StartNode", inputs: [{ title: "mode", type: "string" },
      { title: "limit", type: "integer" }, { title: "note", type: "string" },
      { title: "drift", type: "string", default: "on the start step only" }, { title: "cinatra_run_id", type: "string" },
      { title: "error", type: "string" }, { title: "agent_run_id", type: "string" }] },
    read: { ...passing("note_read"), outputs: [{ title: "mode", type: "string" }] },
  });
  flow.inputs = [{ title: "mode", type: "string", default: "draft" }, { title: "limit", type: "integer", default: 5 },
    { title: "note", type: "string", default: "" }, { title: "drift", type: "string" },
    { title: "cinatra_run_id", type: "string", default: "" }, { title: "error", type: "string", default: "none" },
    { title: "agent_run_id", type: "string", default: "" }];
  const at = (step: string, output: string) => made(flow, flow.$referenced_components[step]!, output, "w");
  expect(["mode", "limit", "note", "drift", "cinatra_run_id", "agent_run_id", "error"].map(output => at("start", output)))
    .toEqual(["draft", 5, "", "42", "42", "42", "none"]);
  // A later step answers for itself, whatever a flow input of the same name says.
  expect(at("read", "mode")).toBe("42");
});

it("takes a field the route gives back from the step's own input, not from a sample", () => {
  const echo = (tool: string, input: Record<string, unknown>, more: object = {}, outputs: Port[] = []): Part => ({
    ...passing(tool, input), inputs: [{ title: "id", default: "a-7" }, { title: "mode" }], outputs,
    data: { tool, input, result_input_passthrough: true, ...more } });
  const text = (...titles: string[]): Port[] => titles.map(title => ({ title, type: "string" }));
  const flow = madeUpFlow({
    form: template("{{ x | tojson }}", "draft"),
    gather: echo("artifacts_get", { mode: "{{ mode }}", reviewTargets: '[{"artifactId": "{{ id }}"}]', ok: "{{ id }}" },
      { result_id_field: "ok" },
      [...text("mode", "reviewTargets", "ok", "gone"), { title: "kept", type: "string", default: "stays" }]),
    saved: echo("objects_save", { rawData: { senderName: "{{ mode }}" } }, { result_id_field: "campaignId" },
      text("senderName", "campaignId")),
    named: echo("artifacts_get", { id: "{{ id }}" }, {}, text("id")),
    whole: echo("artifacts_get", { id: "{{ id }}" }, { result_id_field: "artifact" },
      [{ title: "artifact", type: "object", json_schema: { properties: { objectType: {} } } }]),
    shaped: echo("objects_update", { data: "{{ id }}" }, {}, text("data")),
    typed: echo("objects_save", { rawData: {} }, { result_id_field: "type" }, text("type")),
    versioned: echo("objects_save", { rawData: {}, ifAbsent: true }, { result_id_field: "version" }, text("version")),
    templated: echo("artifacts_get", { reviewedPage: [] }, { result_id_field: "{{ mode }}" }, text("reviewedPage")),
    commented: echo("artifacts_get", { list: [] }, { result_id_field: "{# item #}list" }, text("list")),
    once: echo("objects_save", { rawData: { id: "a" }, ifAbsent: "false" }, {}, text("id")),
    failed: echo("objects_save", { rawData: {} }, { result_id_field: "error" }, text("error")),
    refused: echo("objects_save", { rawData: { id: "a" }, _shape: "campaign" }, {}, text("id")),
    plain: { ...passing("note_read", { mode: "{{ mode }}" }), inputs: [{ title: "mode" }], outputs: text("mode") },
  }, [["form", "output", "gather", "mode"], ["form", "output", "saved", "mode"]]);
  const read = (step: string, output: string) => made(flow, flow.$referenced_components[step]!, output, "w");
  expect(["reviewTargets", "mode", "ok", "kept"].map(output => read("gather", output)))
    .toEqual(['[{"artifactId": "a-7"}]', '"draft"', null, "stays"]);
  expect(() => read("gather", "gone")).toThrow("an output the input given back does not contain");
  expect([read("saved", "senderName"), read("saved", "campaignId")]).toEqual(['"draft"', "42"]);
  expect([read("named", "id"), read("plain", "mode")]).toEqual([null, "42"]);
  expect(read("whole", "artifact")).toEqual({ objectType: "w" });
  expect(() => read("shaped", "data")).toThrow("an input the route may shape before it gives it back");
  for (const [step, output] of [["templated", "reviewedPage"], ["commented", "list"]] as const) {
    expect(() => read(step, output), step).toThrow("the field the id is written over is a template");
  }
  expect(() => read("once", "id")).toThrow("not written as true or false");
  expect(() => read("refused", "id")).toThrow("which the route refuses");
  // The id stands where the step names it, under the name of an error too.
  expect(read("failed", "error")).toBe("42");
  for (const [step, output] of [["typed", "type"], ["versioned", "version"]] as const) {
    expect(() => read(step, output), step).toThrow("a field of the save that the route answers where the id goes");
  }
});

it("fails on an edge that reads an output its step does not declare, whatever the step's kind", () => {
  const road = (from: Part, output: string) => {
    const flow = madeUpFlow({ from, publish: passing("note_send") }, [["from", output, "publish", "words"]]);
    return () => handed(flow, flow.$referenced_components.publish!, "w");
  };
  expect(road(template("{{ x | tojson }}", "a"), "output")).not.toThrow();
  const echoing = { ...passing("artifacts_get"), outputs: [],
    data: { tool: "artifacts_get", input: { mode: "draft" }, result_input_passthrough: true } };
  const checking = { component_type: "PluginExtractNode", inputs: [{ title: "text", default: "{}" }],
    output_values: { mode: "." } };
  for (const from of [template("{{ x | tojson }}", "a"), echoing, checking, passing("note_read")]) {
    expect(road(from, "mode"), from.component_type).toThrow("an output the step does not declare");
  }
});

it("keeps the ordinary item of an items row that no filing step fills, beside a filed one", () => {
  const made = madeUpFiling({ content: "{{ page | tojson }}" });
  made.flow.$referenced_components.check = { component_type: "PluginExtractNode", id: "check",
    inputs: [{ title: "text" }], outputs: declaring("none", "words"), output_values: { none: "[]", words: '"checked"' } };
  const ref = (id: string) => ({ $component_ref: id });
  made.flow.data_flow_connections!.push(
    { source_node: ref("form"), source_output: "output", destination_node: ref("check"), destination_input: "text" },
    { source_node: ref("check"), source_output: "none", destination_node: ref("publish"), destination_input: "bare" },
    { source_node: ref("check"), source_output: "words", destination_node: ref("publish"), destination_input: "title" });
  (made.rows.publish as unknown[]).push({ kind: "artifacts", input: "bare" }, { label: "Title", input: "title" });
  const items = [{ artifactId: "a", representationRevisionId: "a-1" }, { artifactId: "b", representationRevisionId: "b-1" }];
  const trial = { ...made, gate: { inputs: [{ title: "items" }, { title: "bare" }, { title: "title" }] } } as unknown as Trial;
  const { values } = gateValues(trial, items, filed(made, "w"), { outward: {} }, "w");
  expect([values.bare, values.title]).toEqual([[items[1]], "checked"]);
});

it("reads a filing step whose data is written as a text, and fails on a text that is no object", () => {
  const known = madeUpFiling({ content: "{{ page | tojson }}" });
  const file = known.flow.$referenced_components.file!;
  file.data = JSON.stringify(file.data);
  expect(filed(known, "w")[0])
    .toMatchObject({ objectType: NOTE_TYPE, content: JSON.stringify('{"title": "\\"a\\""}') });
  file.data = "{{ payload }}";
  expect(() => filed(known, "w")).toThrow("file has data this test cannot read");
});

it("follows a read back to the filing step only where the read gives that one item back", () => {
  const item = { artifactId: "{{ id }}", representationRevisionId: "{{ rev }}" };
  const read = (input: object, more: object = { result_input_passthrough: true },
    revision: [string, string] = ["file", "representationRevisionId"], id: [string, string] = ["file", "artifactId"],
    taken = "list") => {
    const file = { ...passing("artifact_materialize", { ...FILING, content: "{{ page | tojson }}" }),
      outputs: declaring("items", "artifactId", "representationRevisionId") };
    const flow = madeUpFlow({
      form: template('{"title": {{ x | tojson }}}', "a"),
      file,
      other: file,
      again: { ...passing("artifacts_get"), outputs: declaring("artifactId", "representationRevisionId") },
      gather: { component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
        outputs: declaring("list", "id"), data: { tool: "artifacts_get", input, ...more } },
      publish: passing("note_send"),
    }, [["form", "output", "file", "page"], [...id, "gather", "id"], [...revision, "gather", "rev"],
      ["gather", taken, "publish", "items"]]);
    const rows = { publish: [{ kind: "artifacts", input: "items" }] } as unknown as PublishRowsMap;
    return () => filed({ flow, rows, nodeId: "publish" }, "w")[0];
  };
  const page = { objectType: NOTE_TYPE, content: JSON.stringify('{"title": "a"}') };
  expect(read({ artifactId: "{{ id }}", list: [item] })()).toMatchObject(page);
  // A read that names a type names the one the item is filed as.
  expect(read({ artifactId: "{{ id }}", objectType: NOTE_TYPE, list: [item] })()).toMatchObject(page);
  expect(read({ artifactId: "{{ id }}", objectType: "@made-up/other:page", list: [item] }))
    .toThrow("the item is read as another type than it is filed as");
  // The field named `id` is handed on where the step has the call's id written elsewhere.
  const elsewhere = { result_input_passthrough: true, result_id_field: "ok" };
  expect(read({ artifactId: "{{ id }}", id: [item] }, elsewhere, undefined, undefined, "id")()).toMatchObject(page);
  for (const wrong of [read({ artifactId: "{{ id }}", list: [] }), read({ artifactId: "{{ id }}", list: [item, item] }),
    read({ artifactId: "{{ id }}" }), read({ artifactId: "{{ rev }}", list: [item] }),
    read({ artifactId: "{{ id }}", list: [{ ...item, representationRevisionId: "made up" }] }),
    read({ artifactId: "{{ id }}", list: [item] }, {}),
    read({ artifactId: "{{ id }}", list: [item] }, undefined, ["file", "artifactId"]),
    read({ artifactId: "{{ id }}", list: [item] }, undefined, ["other", "representationRevisionId"]),
    read({ artifactId: "{{ id }}", list: [item] }, undefined, undefined, ["file", "items"]),
    read({ artifactId: "{{ id }}", list: [item] }, { result_input_passthrough: true, result_id_field: "list" }),
    read({ artifactId: "{{ id }}", id: [item] }, undefined, undefined, undefined, "id"),
    read({ artifactId: "{{ id }}", list: [item] }, undefined, ["again", "representationRevisionId"],
      ["again", "artifactId"]),
    // The product takes an id only as a text.
    read({ artifactId: ["{{ id }}"], list: [item] }),
    read({ artifactId: "{{ id }}", list: [{ ...item, representationRevisionId: ["{{ rev }}"] }] })]) {
    expect(wrong).toThrow("the item is read in a form this test cannot read");
  }
});

it("reads an edge written as a reference and an end written as a bare id, and fails on an edge it cannot read", () => {
  const flow = madeUpFlow({ form: template("{{ x | tojson }}", "a"), publish: passing("note_send") });
  flow.$referenced_components.road = { source_node: "form", source_output: "output",
    destination_node: "publish", destination_input: "words" } as unknown as Part;
  flow.data_flow_connections = [{ $component_ref: "road" }];
  expect(handed(flow, flow.$referenced_components.publish!, "w")).toEqual({ words: '"a"' });
  flow.data_flow_connections = [{ source_node: "form", destination_node: "publish", destination_input: "words" }];
  expect(() => runAbove(flow, "publish", "w")).toThrow("has a data edge this test cannot read");
  flow.data_flow_connections = [{ $component_ref: "elsewhere" }];
  expect(() => runAbove(flow, "publish", "w")).toThrow("names a component it does not contain");
  delete flow.data_flow_connections;
  expect(() => runAbove(flow, "publish", "w")).toThrow("writes no list of data edges");
});

it("runs every template above a publishing step, also behind a read and where no row shows an item", () => {
  const above = (words: string) => madeUpFlow({
    form: template(words, "a"),
    read: { ...passing("note_read"), outputs: [{ title: "text" }] },
    publish: passing("note_send"),
  }, [["form", "output", "read", "x"], ["read", "text", "publish", "words"]]);
  expect(() => runAbove(above("{{ x | tojson }}"), "publish", "w")).not.toThrow();
  expect(() => runAbove(above("{{ x | upper }}"), "publish", "w")).toThrow("cannot fill");
  // Of a call with a fixed answer every declared output is read, also one that no road to the publishing step takes.
  const read = madeUpFlow({
    read: { ...passing("artifacts_get"), outputs: [{ title: "artifact", type: "object" }, { title: "title", type: "string" }] },
    publish: passing("note_send"),
  }, [["read", "artifact", "publish", "item"]]);
  expect(() => runAbove(read, "publish", "w")).toThrow("title: an output the call does not answer");
  // The runtime's own outputs are there whatever the tool answers; one that is read fails, since this test cannot.
  const whole = (output: string) => madeUpFlow({
    read: { ...passing("artifacts_get"), outputs: [{ title: "artifact", type: "object" },
      { title: "http_response", type: "string" }, { title: "http_status_code", type: "integer" }] },
    publish: passing("note_send"),
  }, [["read", output, "publish", "item"]]);
  expect(() => runAbove(whole("artifact"), "publish", "w")).not.toThrow();
  for (const output of ["http_response", "http_status_code"]) {
    expect(() => runAbove(whole(output), "publish", "w"), output).toThrow("an output the runtime fills");
  }
});

it("reads a flow with the host's placeholder filled in, and keeps a step's address", () => {
  const flow = madeUpFlow({ link: template("{{ x | tojson }}", "{{CINATRA_BASE_URL}}/preview"), call: passing("note_send") });
  const loaded = asLoaded(flow);
  expect(made(loaded, loaded.$referenced_components.link!, "output", "w"))
    .toBe(JSON.stringify(`${process.env.CINATRA_BASE_URL ?? "http://host.docker.internal:3000"}/preview`));
  expect(passedCall(loaded.$referenced_components.call!)?.tool).toBe("note_send");
  // A field that is only called url is filled like any other.
  expect(asLoaded({ page: { url: "{{CINATRA_BASE_URL}}/preview" } }).page.url)
    .toBe(`${process.env.CINATRA_BASE_URL ?? "http://host.docker.internal:3000"}/preview`);
});

it("fills a template's filters in their order, and fails on any other form", () => {
  const filled = (text: string) => {
    const flow = madeUpFlow({ a: template(text, "a`b") });
    return made(flow, flow.$referenced_components.a!, "output", "w");
  };
  expect(filled("{{ x | tojson | tojson }}")).toBe(JSON.stringify(JSON.stringify("a`b")));
  expect(filled("{{ x | tojson | replace('`', '\\\\u0060') }}")).toBe('"a\\u0060b"');
  for (const text of ["{{ x | tojson | upper }}", "{{ x }}", "{{ x | replace('`', '\\\\u0060') }}",
    "{{ x | replace('`', '\\\\u0060') | tojson }}", "{% if x %}a{% endif %}", "{{ y | tojson }}"]) {
    expect(() => filled(text), text).toThrow("cannot fill");
  }
  expect(() => render("{{ x.y }}", { x: 1 })).toThrow("cannot fill");
  expect(() => render("{{ y }}", { x: 1 })).toThrow("cannot fill");
  expect(() => render("{{ toString }}", {})).toThrow("cannot fill");
});

it("gives each row of a publishing step its own item and value", () => {
  const items = ["a", "b"].map(id => ({ artifactId: id, representationRevisionId: `${id}-1` }));
  // Rows as the compiler writes them, four at most: a text row has no kind of its own.
  const stepOf = (declared: { input: string }[]) => {
    const gate = { inputs: declared.map(row =>
      ({ title: row.input, type: ["count", "total"].includes(row.input) ? "integer" : undefined })) };
    return { nodeId: "publish", gate, rows: { publish: declared } } as unknown as Trial;
  };
  const trial = stepOf([
    { kind: "artifacts", input: "first" }, { kind: "artifacts", input: "second" }, { input: "title" },
    { kind: "list", input: "people", columns: [{ field: "email" }, { field: "name" }] },
  ] as { input: string }[]);
  const fed = madeUpFlow({ start: { component_type: "StartNode", inputs: declaring("one", "two") },
    publish: passing("note_send") }, [["start", "one", "publish", "first"], ["start", "two", "publish", "second"]]);
  expect(filed({ ...trial, flow: fed }, "w")).toEqual([undefined, undefined]);
  fed.data_flow_connections!.pop();
  expect(() => filed({ ...trial, flow: fed }, "w")).toThrow("nothing feeds the items row second");
  // A list row is bound to the call's item where the declaration says so.
  const { values, args } = inputs(trial, items, { outward: {
    subject: { artifactId: "item", representationRevisionId: "revision" },
    bind: { fromRow: { to: { input: "people", field: "email", key: "about" } } } } });
  expect(values).toEqual({ first: [items[0]], second: [items[1]], title: "row-3@example.test",
    people: [{ email: "row-4-email@example.test", name: "row-4-name@example.test", about: "a" }] });
  expect(args).toEqual({ item: "a", revision: "a-1" });
  expect(inputs(stepOf([{ input: "note" }, { input: "count" }, { input: "total" }]), items, { outward: {} }).values)
    .toEqual({ note: "row-1@example.test", count: 8, total: 9 });
});

/** What is wrong with the tools a publishing step lists: none of them acts outward, or one states nothing or is
 * registered by nothing. */
function listedProblems(listed: string[], outward: Set<string>, stated: Set<string>, registered: Set<string>,
  unstated: Set<string>) {
  const silent = [...new Set(listed)].filter(tool => unstated.has(tool) || (!outward.has(tool) && !stated.has(tool)))
    .map(tool => registered.has(tool) ? `lists ${tool}, which states nothing about acting outward`
      : `lists ${tool}, which nothing registers`);
  return listed.some(tool => outward.has(tool)) ? silent : ["names no outward tool", ...silent];
}

/** What the steps inside one publishing step name, for the judging above: the calls that can be read, without a model
 * step's built-in tools, which have no registration; and what cannot be judged. */
function stepsInside(named: Call[], withoutList: string[], inside: (stepId: string) => boolean, builtins: Set<string>) {
  const own = named.filter(call => inside(call.stepId));
  return {
    listed: own.filter(call => !call.reason && !(call.kind === "model" && builtins.has(call.tool))),
    unjudged: [...own.filter(call => call.reason).map(call => `contains ${call.stepId}: ${call.reason}`),
      ...withoutList.filter(inside).map(id => `contains ${id}, a model step without a tool list`)],
  };
}

/** What is judged at one publishing step before a card is opened: every template and program above it runs, the item
 * of every items row is read, and what the steps inside it name. Gives the problems, as the words after the pack and
 * the step, and the calls that write. */
function judgedStep(flow: Flow, nodeId: string, rows: PublishRowsMap,
  { listed, unjudged }: ReturnType<typeof stepsInside>, known = { outward, stated, registered, unstated }) {
  const problems: string[] = [];
  try {
    runAbove(flow, nodeId, "New words");
    // The items rows are read here too, so a step no call is tried for still fails on a filing this test cannot read.
    filed({ flow, rows, nodeId }, "New words");
  } catch (error) {
    problems.push(`— ${String(error)}`);
  }
  problems.push(...unjudged,
    ...listedProblems(listed.map(call => call.tool), known.outward, known.stated, known.registered, known.unstated));
  return { problems, writes: listed.filter(call => known.outward.has(call.tool)) };
}

/** Each writing call of a step is tried on its own: a try that fails is that call's failure, and the next is still tried. */
async function tryEach(where: string, writes: Call[], attempt: (call: Call) => Promise<void>): Promise<string[]> {
  const failed: string[] = [];
  for (const call of writes) {
    try {
      await attempt(call);
    } catch (error) {
      failed.push(`${where} ${call.stepId} ${call.tool} Do not allow — ${String(error)}`);
    }
  }
  return failed;
}

/** What the steps inside one publishing step of a flow name, as the product's readers find them. */
function insideStep(flow: Flow, nodeId: string, { tools: named, withoutList }: { tools: Call[]; withoutList: string[] },
  builtins: Set<string>) {
  return stepsInside(named, withoutList, stepId => {
    const parent = invariants.findPublishingAncestor(flow, stepId);
    return parent.kind === "resolved" && parent.nodeId === nodeId;
  }, builtins);
}

it("tries every listed tool that writes, each on its own, after one that passes and after one that fails", async () => {
  const known = { outward: new Set(["note_send", "note_post", "note_move"]), stated: new Set(["note_read"]),
    registered: new Set(["note_send", "note_post", "note_move", "note_read"]), unstated: new Set<string>() };
  const listed = ["note_send", "note_read", "note_post", "note_move"]
    .map(tool => ({ stepId: "publish", kind: "passthrough" as const, tool }));
  const { writes } = judgedStep(madeUpFlow({ publish: passing("note_send") }), "publish", {}, { listed, unjudged: [] }, known);
  const tried: string[] = [];
  expect(await tryEach("pack publish", writes, async ({ tool }) => {
    tried.push(tool);
    if (tool === "note_post") throw new Error("refused");
  })).toEqual(["pack publish publish note_post Do not allow — Error: refused"]);
  expect(tried).toEqual(["note_send", "note_post", "note_move"]);
});

it("judges every step inside a publishing step, and no built-in tool of a model step", () => {
  const model = (id: string, list?: unknown) => ({ id, component_type: "ApiNode",
    url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: {},
    ...(list === undefined ? {} : { metadata: { cinatra: { tools: list } } }) });
  const parts: Part[] = [model("write", ["note_send", "shell"]), model("broken", "note_send"), model("open"),
    { ...passing("shell"), id: "pass" } as unknown as Part];
  const holder = { component_type: "FlowNode", metadata: { cinatra: { publishes: true } }, subflow: {
    component_type: "Flow", nodes: parts.map(part => ({ $component_ref: part.id! })),
    $referenced_components: Object.fromEntries(parts.map(part => [part.id!, part])) } } as unknown as Part;
  const flow = madeUpFlow({ publish: holder, elsewhere: passing("note_read"), outside: model("outside") as unknown as Part });
  const read = insideStep(flow, "publish", stepTools.namedTools(invariants, flow), new Set(["shell"]));
  expect(read.listed.map(c => `${c.stepId} ${c.tool}`)).toEqual(["write note_send", "pass shell"]);
  expect(read.unjudged).toEqual(["contains broken: its tool list cannot be read (the value is not a list)",
    "contains open, a model step without a tool list"]);
});

it("takes a tool without a statement for an error of its own, never for a write", () => {
  const outward = new Set(["note_send"]), stated = new Set(["note_get"]);
  const registered = new Set(["note_send", "note_get", "note_read"]);
  const silent = "lists note_read, which states nothing about acting outward";
  const listed = (...names: string[]) => listedProblems(names, outward, stated, registered, new Set());
  expect(listed("note_send", "note_get")).toEqual([]);
  expect(listed("note_read")).toEqual(["names no outward tool", silent]);
  expect(listed("note_send", "note_read", "note_read")).toEqual([silent]);
  expect(listed("note_get")).toEqual(["names no outward tool"]);
  expect(listed("note_send", "note_gone")).toEqual(["lists note_gone, which nothing registers"]);
});

it("does not take a recorded tool for a write when its registration states nothing", () => {
  const known = { outward: new Set<string>(), stated: new Set<string>(), unstated: new Set<string>(),
    registered: new Set<string>(), writers: new Set<string>(), configs: new Map<string, unknown>() };
  noteServed("made_up_send", {}, undefined, new Set(), new Set(["made_up_send"]), known);
  // It is served, so its step can be found and run, and it is named as unstated.
  expect([...known.configs.keys()]).toEqual(["made_up_send"]);
  expect(listedProblems(["made_up_send"], known.outward, known.stated, known.registered, known.unstated))
    .toEqual(["names no outward tool", "lists made_up_send, which states nothing about acting outward"]);
  // A statement under one condition does not make up for a served registration that states nothing under another.
  noteServed("made_up_post", { outward: {} }, undefined, new Set(), new Set(["made_up_post"]), known);
  noteServed("made_up_post", {}, undefined, new Set(), new Set(["made_up_post"]), known);
  expect(listedProblems(["made_up_post"], known.outward, known.stated, known.registered, known.unstated))
    .toEqual(["lists made_up_post, which states nothing about acting outward"]);
  // Also where the silent one is no connector's and no recorded name, so this test would not try it.
  noteServed("made_up_other", { outward: {} }, undefined, new Set(), new Set(), known);
  noteServed("made_up_other", {}, "@made-up/other-agent", new Set(), new Set(), known);
  expect(listedProblems(["made_up_other"], known.outward, known.stated, known.registered, known.unstated))
    .toEqual(["lists made_up_other, which states nothing about acting outward"]);
});

it("takes a call that the host hands to an extension's own handler for a delivery, and never runs it", async () => {
  const { dispatchAuthorizedExtensionPrimitive } = await import("@/lib/extension-authorized-dispatch");
  const registry = await import("@/lib/extension-mcp-registry");
  const own = vi.fn();
  const packageName = "@cinatra-ai/made-up-connector";
  const named = { name: "made_up_send", packageName };
  calls.length = 0;
  await dispatchAuthorizedExtensionPrimitive(
    { ...named, kind: "extension-versioned", version: "1.0.0", registration: { ...named, handler: own } } as never, {});
  // And a default registration, as a connector of the packs registers its tools: it has to be a live one.
  registry.registerExtensionMcpTool(packageName, { name: "made_up_post", handler: own } as never,
    { resolvedVersion: "1.0.0" });
  try {
    const registration = registry.listExtensionMcpTools().find(tool => tool.name === "made_up_post");
    await dispatchAuthorizedExtensionPrimitive(
      { name: "made_up_post", packageName, kind: "extension-default", version: "1.0.0", registration } as never, {});
  } finally {
    registry.removeExtensionMcpToolsForPackage(packageName);
  }
  expect(calls).toEqual(["made_up_send", "made_up_post"]);
  expect(own).not.toHaveBeenCalled();
  calls.length = 0;
});

it("lets a registration's statement win over a recorded name", () => {
  const known = { outward: new Set<string>(), stated: new Set<string>(), unstated: new Set<string>(),
    registered: new Set<string>(), writers: new Set<string>(), configs: new Map<string, unknown>() };
  const recorded = new Set(["made_up_read", "made_up_send", "made_up_silent"]);
  noteServed("made_up_read", { outward: "none" }, undefined, new Set(), recorded, known);
  noteServed("made_up_send", { outward: {} }, undefined, new Set(), recorded, known);
  noteServed("made_up_silent", {}, undefined, new Set(), recorded, known);
  const named = [...recorded, "made_up_other"].map(tool => ({ stepId: "work", tool }));
  expect(toolReasons(named, recorded, known))
    .toEqual(["work names outward tool made_up_send", "work names outward tool made_up_silent"]);
});

it("takes an agent for a writer by a declared step, by a named tool, or by its review and a required connector", () => {
  const connector = "@made-up/note-connector";
  const known = { outward: new Set<string>(), stated: new Set<string>(), unstated: new Set<string>(),
    registered: new Set<string>(), writers: new Set<string>(), configs: new Map<string, unknown>() };
  noteServed("note_send", { outward: {} }, connector, new Set([connector]), new Set(), known);
  const why = (parts: Record<string, Part>, requirement = "required") => {
    const flow = madeUpFlow(parts);
    return writerReasons(flow as unknown as Agent["flow"],
      { cinatra: { dependencies: [{ kind: "connector", requirement, packageName: connector }] } },
      stepTools.namedTools(invariants, flow).tools, new Set(), known);
  };
  const review = { component_type: "InputMessageNode",
    metadata: { cinatra: { artifactReview: { targetsInput: "items" } } } } as Part;
  const declared = { ...passing("note_read"), metadata: { cinatra: { publishes: true } } } as Part;
  expect(why({ send: declared })).toEqual(["publishes at send"]);
  expect(why({ send: passing("note_send") })).toEqual(["send names outward tool note_send"]);
  expect(why({ review })).toEqual([`reviews artifacts and requires outward connector ${connector}`]);
  expect(why({ review }, "optional")).toEqual([]);
  expect(why({})).toEqual([]);
});

it("reports at a publishing step what runs above it, what cannot be judged and what its tools state", () => {
  const known = { outward: new Set(["note_send", "note_post"]), stated: new Set<string>(),
    registered: new Set(["note_send", "note_post", "note_read"]), unstated: new Set<string>() };
  const flow = madeUpFlow({ form: template("{{ x | upper }}", "a"), publish: passing("note_send") },
    [["form", "output", "publish", "words"]]);
  const call = (tool: string): Call => ({ stepId: "publish", kind: "passthrough", tool });
  const unjudged = "contains open, a model step without a tool list";
  // A step no call is tried for still has its items rows read.
  const unfed = judgedStep(madeUpFlow({ publish: passing("note_send") }), "publish",
    { publish: [{ kind: "artifacts", input: "items" }] } as unknown as PublishRowsMap, { listed: [], unjudged: [] }, known);
  expect(unfed.problems).toEqual(["— Error: publish: nothing feeds the items row items", "names no outward tool"]);
  const listed = ["note_send", "note_read", "note_post"].map(call);
  const read = judgedStep(flow, "publish", {}, { listed, unjudged: [unjudged] }, known);
  expect(read.problems).toEqual([expect.stringMatching(/^— Error: a template this test cannot fill/), unjudged,
    "lists note_read, which states nothing about acting outward"]);
  // Every listed tool that acts outward is tried, not only the first.
  expect(read.writes).toEqual([call("note_send"), call("note_post")]);
});

it("keeps the declared default of an input that no row shows", () => {
  const items = [{ artifactId: "a", representationRevisionId: "a-1" }];
  const rows = { publish: [{ label: "Title", input: "title" }] } as unknown as PublishRowsMap;
  const gate = { inputs: [{ title: "title", default: "Draft" }, { title: "status", default: "draft" },
    { title: "count", type: "integer", default: 0 }, { title: "note" }] };
  const trial = { nodeId: "publish", gate, rows } as unknown as Trial;
  expect(inputs(trial, items, { outward: {} }).values)
    .toEqual({ title: "row-1@example.test", status: "draft", count: 0, note: "7" });
});

type KnownGap = { pack: string; fails: string; reason: string; issue: string };

const REPO = resolve(__dirname, "../../../..");
const THIS_REL = "src/lib/__tests__/integration/pinned-writing-agents-card-7511.integration.test.ts";
const GAPS_REL = "scripts/audit/pinned-writing-agents-card.known-gaps.json";

const gapKey = (gap: KnownGap) => `${gap.pack} :: ${gap.fails}`;

/** The recorded list of the writing agents that do not pass yet; throws when the text is not one. */
function readGaps(text: string): KnownGap[] {
  const { gaps } = JSON.parse(text) as { gaps?: KnownGap[] };
  if (!Array.isArray(gaps) || !gaps.every(gap => gap && [gap.pack, gap.fails, gap.reason, gap.issue].every(
    value => typeof value === "string" && value.length > 0))) {
    throw new Error("the list has no array \"gaps\" of entries with pack, fails, reason and issue");
  }
  // The growth check counts each key once, so a second copy of a gap is refused here.
  if (new Set(gaps.map(gapKey)).size !== gaps.length) throw new Error("the list has the same gap twice");
  return gaps;
}

const KNOWN_GAPS = readGaps(readFileSync(join(REPO, GAPS_REL), "utf8"));

it("keeps the recorded known gaps from growing against the base branch", async () => {
  const { compareFloorWithBase, introducesList, newKeys } = await import("../../../../scripts/audit/lib/floor-base-guard.mjs");
  const grown = (base: KnownGap[], head: KnownGap[]) => newKeys(base.map(gapKey), head.map(gapKey));
  const entry = { pack: "@made-up/note-agent", fails: "needs a publishing step", reason: "made up", issue: "cinatra#1" };
  expect(grown([], [entry])).toEqual(["@made-up/note-agent :: needs a publishing step"]);
  expect(grown([entry], [])).toEqual([]);
  const guard = compareFloorWithBase({ gate: "pinned-writing-agents-card", envVar: "PINNED_WRITING_AGENTS_CARD_BASE",
    floorPath: GAPS_REL, headFloor: KNOWN_GAPS, parse: readGaps, grown, repoRoot: REPO });
  // The change that introduces the test and its list has neither on its base.
  if (!guard.ok && guard.ref && introducesList(REPO, guard.ref, { list: GAPS_REL, script: THIS_REL })) return;
  expect(guard.ok, guard.lines.join("\n")).toBe(true);
}, 120_000);

/** The failures that count, over the known gaps. A failure is its pack's name, then the step where it has one, then
 * what is wrong. A gap takes only the failure that reads so in full, so another step or failure of the agent counts. A pack that is not checked out here is not judged. */
function judgeGaps(failures: string[], gaps: KnownGap[], pinned: string[], notRead: string[]) {
  const of = (gap: KnownGap) => (failure: string) => failure === `${gap.pack} ${gap.fails}`;
  const judged = failures.filter(failure => !gaps.some(gap => of(gap)(failure)));
  for (const gap of gaps) {
    if (notRead.includes(gap.pack)) continue;
    if (!pinned.includes(gap.pack)) judged.push(`${gap.pack} is on the known gaps (${gap.issue}) but is no longer pinned`);
    else if (!failures.some(of(gap))) judged.push(`${gap.pack} is on the known gaps (${gap.issue}) but no longer fails: ${gap.fails}`);
  }
  return judged;
}

const MADE_UP_GAP: KnownGap =
  { pack: "@made-up/note-agent", fails: "needs a publishing step", reason: "a made-up gap", issue: "cinatra#1" };
const MADE_UP_FAILURE = "@made-up/note-agent needs a publishing step";

it("fails a known gap once its agent no longer fails", () => {
  expect(judgeGaps([MADE_UP_FAILURE], [MADE_UP_GAP], ["@made-up/note-agent"], [])).toEqual([]);
  expect(judgeGaps([], [MADE_UP_GAP], ["@made-up/note-agent"], []))
    .toEqual(["@made-up/note-agent is on the known gaps (cinatra#1) but no longer fails: needs a publishing step"]);
});

it("fails a known gap whose agent is no longer pinned", () => {
  expect(judgeGaps([], [MADE_UP_GAP], [], []))
    .toEqual(["@made-up/note-agent is on the known gaps (cinatra#1) but is no longer pinned"]);
  expect(judgeGaps([], [MADE_UP_GAP], [], ["@made-up/note-agent"])).toEqual([]);
});

it("keeps the failure of an agent that is not on the known gaps, and another failure of one that is", () => {
  const other = "@made-up/note-agent-two needs a publishing step";
  const second = "@made-up/note-agent send send note_send Do not allow — AssertionError: nothing delivered";
  expect(judgeGaps([MADE_UP_FAILURE, other, second], [MADE_UP_GAP], ["@made-up/note-agent"], [])).toEqual([other, second]);
});

it("takes for a gap one step's failure, read in full, and no other with its words", () => {
  const gap = { ...MADE_UP_GAP, fails: "send lists note_send, which states nothing about acting outward" };
  const known = `${gap.pack} ${gap.fails}`;
  const second = `${gap.pack} send_again lists note_send, which states nothing about acting outward`;
  const longer = `${known} — and more`;
  expect(judgeGaps([known, second, longer], [gap], [gap.pack], [])).toEqual([second, longer]);
});

it("refuses a list of known gaps that writes one gap twice", () => {
  expect(readGaps(JSON.stringify({ gaps: [MADE_UP_GAP, { ...MADE_UP_GAP, fails: "another" }] }))).toHaveLength(2);
  expect(() => readGaps(JSON.stringify({ gaps: [MADE_UP_GAP, { ...MADE_UP_GAP, reason: "again" }] })))
    .toThrow("the same gap twice");
});

it.skipIf(!enabled)("each pinned writer opens its card and stops without delivery on Do not allow", async () => {
  const { forEachPinnedAgentFlow, readOutwardSet, REPO_ROOT } =
    await import("../../../../scripts/audit/outward-tool-publishing-step-gate.mjs");
  const { namedTools, readBuiltinToolKinds } = await import("../../../../scripts/audit/step-tools-provided-gate.mjs");
  const product = await import("../../../../packages/agents/src/validate-oas-runtime-invariants");
  const { collectPublishingSteps, collectPublishRows } = await import("../../../../packages/agents/src/oas-compiler");
  const agents: Agent[] = [];
  const { notRead } = forEachPinnedAgentFlow(REPO_ROOT, (name: string, flow: Agent["flow"], pkg: Pack) => {
    agents.push({ name, flow: asLoaded(flow), pkg });
  });
  if (notRead.length) console.info("Absent development packs", notRead.join(", "));
  // The recorded names say which steps to look at; what writes is what a registration states.
  const recorded: Set<string> = readOutwardSet(REPO_ROOT);
  await register(REPO_ROOT, notRead, recorded);
  // The host was asked for its tools also for an organisation without a signed-in user.
  expect(ranFor.map(actor => actor && [!!actor.userId, !!actor.organizationId]))
    .toEqual([null, [true, false], [true, true], [false, true]]);
  const builtins: Set<string> = readBuiltinToolKinds(REPO_ROOT);
  const failures: string[] = [];
  let found = 0;
  for (const { name, flow, pkg } of agents) {
    const steps = new Map<string, Step>();
    product.forEachRunStep(flow, ({ node, id }) => { if (id) steps.set(id, node as Step); });
    const { tools: named, withoutList }: { tools: Call[]; withoutList: string[] } = namedTools(product, flow);
    const reasons = writerReasons(flow, pkg, named, recorded);
    if (!reasons.length) continue;
    found++;
    console.info(name, reasons.join(", "));
    try {
      const publishing = collectPublishingSteps(flow);
      if (!publishing.ok) throw new Error(publishing.error);
      if (!publishing.steps.length) {
        failures.push(`${name} needs a publishing step`);
        continue;
      }
      const compiled = collectPublishRows(flow, publishing.steps);
      if (!compiled.ok) throw new Error(compiled.error);
      // The lifecycle boot can already have seeded the package's unique template.
      const template = await admin.query(`INSERT INTO "${schema}".agent_templates
        (id,name,package_name,source_nl,compiled_plan,input_schema,output_schema,approval_policy,org_id,publishing_steps,publish_rows)
        VALUES ($1,$2,$2,'','[]','{}','{}','{}',$3,$4,$5)
        ON CONFLICT (package_name) WHERE package_name IS NOT NULL DO UPDATE SET
          publishing_steps=excluded.publishing_steps, publish_rows=excluded.publish_rows
        RETURNING id`,
        [randomUUID(), name, orgId, JSON.stringify(publishing.steps), JSON.stringify(compiled.rows)]);
      const templateId: string = template.rows[0].id;
      for (const nodeId of publishing.steps) {
        const { problems, writes } = judgedStep(flow as unknown as Flow, nodeId, compiled.rows,
          insideStep(flow as unknown as Flow, nodeId, { tools: named, withoutList }, builtins));
        failures.push(...problems.map(problem => `${name} ${nodeId} ${problem}`));
        failures.push(...await tryEach(`${name} ${nodeId}`, writes, call => exercise({ ...call, nodeId,
          gate: partOf(flow as unknown as Flow, nodeId) as Step, step: steps.get(call.stepId)!, templateId, flow,
          rows: compiled.rows })));
      }
    } catch (error) {
      failures.push(`${name} — ${String(error)}`);
    }
  }
  if (!notRead.length) expect(found, "No pinned writers found").toBeGreaterThan(0);
  for (const gap of KNOWN_GAPS) console.info("Known gap", gap.pack, gap.issue, gap.reason);
  expect(judgeGaps(failures, KNOWN_GAPS, agents.map(agent => agent.name), notRead)).toEqual([]);
}, 300_000);

it.skipIf(!enabled)("seeds each reviewed item with the words of its own filing step", async () => {
  const { readArtifactRepresentationText } = await import("@/lib/artifacts/artifact-representation-text");
  const form = await writableTextForm();
  const written = ["first words", "second words"];
  const items = await reviewedItems(randomUUID(), written.map(content => ({ ...form, content })));
  const stored = await Promise.all(items.map(item => readArtifactRepresentationText({ orgId, ...item })));
  expect(stored.map(item => item.text)).toEqual(written);
}, 120_000);
