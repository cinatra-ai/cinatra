/**
 * cinatra#7511 check 2A. A pinned writer (publishing step, named outward tool,
 * or its own artifact review plus a required outward connector) must publish
 * through a named step tool. Do not allow stops the run and delivers nothing.
 * Allow on a fresh run must deliver once for each outward call tested.
 *
 * Real Postgres, pinned flow binding, signed gate, decision and decline,
 * MCP runtime boundary and passthrough route. createSemanticArtifact stores
 * the revision. We seed the approved review and step inputs. Allow uses the decision store and sets
 * the run running again because approvePublishDecision sends a live resume.
 * Neither the flow runtime nor a model runs. We judge neither the arguments
 * a model writes nor the status of a changed post. Only pinned versions.
 *
 * For a step that passes its values on, the item is the page the flow's own check step makes: its templates and check
 * programs are run as written, and every read and model answers plain sample words, and a read's `error` is empty. A
 * read whose answer a check program takes apart answers a sample of that tool's form (`SAMPLE_READS`).
 *
 * Read: the pinned writers; the publishing steps their flow declares; the tools each publishing step lists; and on
 * Allow the arguments that arrive, which have to be the step's own input filled with the values of the shown rows,
 * each text, number, list and artifacts row holding its own. Not read (next stage, cinatra#7511): a change between
 * what is shown and what is sent; which row the flow ought to feed into which argument; two true-or-false rows.
 *
 * An agent that does not pass yet stands in `scripts/audit/pinned-writing-agents-card.known-gaps.json` with the
 * failure it is known for and the open issue. That list only shrinks, also against the base branch.
 *
 * A flow's template is filled for its `tojson` filters and the backtick `replace` after them; any other filter fails
 * the test. A filed item is read
 * where its content is one `{{ name | tojson }}`; another filing form leaves an ordinary item in its place. A writing
 * call outside every publishing step is judged by the publishing-step checks, not here.
 *
 * A publishing step has to list a tool that acts outward. A listed tool that states nothing about acting outward is
 * not taken for a write: it is a failure of its own that names the tool.
 *
 * Stand-ins in this file:
 * - expireRunStream skips Redis stream expiry after a terminal transition.
 * - The root database stub keeps its helpers but uses the real Postgres URL and schema.
 * - loadConnectorMcpModules wraps registration to observe each tool's owner.
 * - A recording server observes registerTool calls during capability discovery.
 * - Delivery recorders replace external connector calls in the MCP runtime.
 * - buildHostSelfPrimitiveHandlers returns the same recorders for passthrough calls.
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
import { endPublishDecisionSuite } from "../../../../packages/agents/src/__tests__/__fixtures__/publish-decision-suite-teardown";
import type { PublishRowsMap } from "../../../../packages/agents/src/publish-decision-card";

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
const arrived: unknown[] = [];
const boot = vi.hoisted(() => ({ owners: [] as string[], owner: undefined as string | undefined }));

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

type Handler = (input: unknown, extra: object) => Promise<{ isError?: boolean; content: unknown }>;
let tools: Record<string, { handler: Handler }>;
let served: Map<string, { inputSchema?: unknown }>;

/** What a passthrough step's tool is handed: the product passes the built arguments through the tool's input schema. */
async function asParsed(schema: unknown, value: unknown): Promise<unknown> {
  const standard = (schema as { "~standard"?: { validate?: (v: unknown) => unknown } } | undefined)?.["~standard"];
  if (typeof standard?.validate !== "function") return value;
  const answer = (await standard.validate(value)) as { issues?: unknown; value?: unknown };
  return answer.issues ? value : answer.value;
}
let runtime: Awaited<ReturnType<typeof import("../../../../packages/mcp-server/src/runtime-server").createMcpRuntimeServer>>;

/** What discovery takes from one served registration: whether it writes outside, and whether the run here serves it.
 * A recorded name only says where to look: whether a tool writes is what its registration states. */
function readServed(name: string, config: unknown, owner: string | undefined, connectors: Set<string>, recorded: Set<string>) {
  const writes = readOutwardStatement(config).statement === "acts-outward";
  // A declared outward tool counts whoever serves it. A connector's other tools are served too.
  return { writes, served: writes || recorded.has(name) || (!!owner && connectors.has(owner)) };
}

/** Takes one served registration into what the test knows about the tools. */
function noteServed(name: string, config: unknown, owner: string | undefined, connectors: Set<string>,
  recorded: Set<string>, known = { outward, stated, writers, configs }) {
  if (readOutwardStatement(config).statement !== "unstated") known.stated.add(name);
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
  for (const { actor, label } of CONDITIONS) {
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
        const deliver = async (input: unknown) => {
          calls.push(name);
          arrived.push(input);
          return { content: [{ type: "text", text: "received" }], structuredContent: { ok: true } };
        };
        for (const target of [server, self]) {
          (target.registerTool as (...args: unknown[]) => unknown)(name, config, deliver);
        }
      }
    },
  });
  tools = (runtime as unknown as { _registeredTools: typeof tools })._registeredTools;
  served = handlers as unknown as typeof served;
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
type Page = { title: string; content: string; objectType: string; declaredMime: string };

/** `count` different items of one run, all approved in one review. */
async function reviewedItems(runId: string, count: number, page?: Page): Promise<Item[]> {
  const { createSemanticArtifact } = await import("@/lib/artifacts/artifact-creation");
  const items: Item[] = [];
  for (let i = 0; i < count; i++) {
    const { artifactId, representationRevisionId } = await createSemanticArtifact({
      ...(page ? { objectType: page.objectType, declaredMime: page.declaredMime } : await writableTextForm()),
      orgId, ownerLevel: "organization", ownerId: orgId, createdBy: userId, createdByRunId: runId,
      title: `Reviewed item ${i + 1}`, originKind: "agent_generated", skipFallbackClassification: true,
      stream: Readable.from([Buffer.from(page ? page.content : `Reviewed words ${i + 1} of ${runId}`)]),
    });
    items.push({ artifactId, representationRevisionId });
  }
  const { emitArtifactReviewGate } = await import("../../../../packages/agents/src/artifact-review-gate-store");
  const { gateId } = await emitArtifactReviewGate({ orgId, runId, reviewTaskId: randomUUID(), runGeneration: 0, targets: items });
  await admin.query(`UPDATE "${schema}".artifact_review_gates SET status='resolved', disposition='approve',
    fingerprint=$2, resolved_by=$3, resolved_at=now() WHERE id=$1`, [gateId, mac(gateId), userId]);
  return items;
}

/** One item for each artifacts row, and one for a step without such a row. */
const itemCount = (t: Pick<Trial, "rows" | "nodeId">) =>
  Math.max(1, (t.rows[t.nodeId] ?? []).filter(row => row.kind === "artifacts").length);

type Step = {
  component_type?: string;
  inputs?: { title: string; type?: string }[];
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
    values[input.title] = input.type === "array" ? [] : input.type === "object" ? {} :
      input.type === "boolean" ? true : "7";
    // Each number input holds its own, so two swapped rows are seen.
    if (input.type === "integer" || input.type === "number") values[input.title] = 7 + position;
  }
  // The call is about the first item. Every other row holds its own, so a mix-up between rows is seen.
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
  const subject = declaration?.subject;
  const args = subject && subject !== "malformed"
    ? { [subject.artifactId]: item.artifactId, [subject.representationRevisionId]: item.representationRevisionId }
    : {};
  return { values, args };
}

/** What a tool gets from a model's call of the item: its two ids, and what the tool declares the host fills from the
 * item's own rows and revision. */
function arriving(args: Values, values: Values, config: unknown, words: string): Values {
  const declaration = readOutwardStatement(config).declaration;
  const subject = declaration?.subject;
  const item = subject && subject !== "malformed" ? args[subject.artifactId] : undefined;
  const filled: Values = {};
  for (const [name, source] of Object.entries(declaration?.bind?.fromRow ?? {})) {
    const raw = source.key
      ? (values[source.input] as Values[]).find(record => record[source.key!] === item)?.[source.field!]
      : values[source.input];
    // A row is filled as the card draws it: a number or a true-or-false value arrives as its text.
    filled[name] = typeof raw === "number" || typeof raw === "boolean" ? String(raw) : raw;
  }
  const parent = declaration?.bind?.belongsTo && values[declaration.bind.belongsTo.input];
  if (typeof parent === "string" && parent.trim()) filled.belongsTo = parent;
  const text = declaration?.bind?.revisionText;
  if (text) filled[text] = words;
  return { ...args, ...filled };
}

// Render only the substitutions admitted for deterministic step arguments. `delivered` gives what the tool gets: the
// product writes an argument with a `tojson` substitution anew from its parsed value; a text argument stays as it is.
function render(value: unknown, values: Values, delivered = false): unknown {
  if (Array.isArray(value)) return value.map(v => render(v, values, delivered));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, values, delivered)]));
  }
  if (typeof value !== "string") return value;
  let whole = false;
  const text = value.replace(/\{#[\s\S]*?#\}/g, "").replace(/\{\{\s*(\w+)\s*(\|\s*tojson\s*)?\}\}/g, (_, name, json) => {
    if (!json) return String(values[name]);
    whole = true;
    return JSON.stringify(values[name]);
  });
  return delivered && whole ? JSON.stringify(JSON.parse(text)) : text;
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
  const data = typeof t.step.data === "string" ? JSON.parse(t.step.data) : t.step.data;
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
    body: JSON.stringify({ agent_run_id: runId, tool: t.tool, input: render(data?.input ?? {}, values) }),
  }));
}

type Port = { title: string; type?: string; default?: unknown; json_schema?: { properties?: Record<string, unknown> } };
type Part = {
  component_type?: string; inputs?: Port[]; outputs?: Port[]; template?: string;
  output_values?: Record<string, string>; data?: { tool?: string; input?: Record<string, string> };
};
type Flow = {
  $referenced_components: Record<string, Part>;
  data_flow_connections?: { source_node: { $component_ref: string }; source_output: string;
    destination_node: { $component_ref: string }; destination_input: string }[];
};

const edgesInto = (flow: Flow, ref: string) =>
  (flow.data_flow_connections ?? []).filter(edge => edge.destination_node.$component_ref === ref);

/** What the data edges hand to one step, over its declared defaults. */
function handed(flow: Flow, ref: string, words: string): Values {
  const values: Values = {};
  for (const port of flow.$referenced_components[ref]?.inputs ?? []) {
    if (port.default !== undefined) values[port.title] = port.default;
  }
  // Where two roads feed one input, the one a check program makes wins.
  const checked = (edge: { source_node: { $component_ref: string } }) =>
    Number(!!flow.$referenced_components[edge.source_node.$component_ref]?.output_values);
  for (const edge of [...edgesInto(flow, ref)].sort((a, b) => checked(a) - checked(b))) {
    values[edge.destination_input] = made(flow, edge.source_node.$component_ref, edge.source_output, words);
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

/** One output of the flow: a template and a check program run as written; everything else answers sample words. */
function made(flow: Flow, ref: string, output: string, words: string): unknown {
  const part = flow.$referenced_components[ref]!;
  const program = part.output_values?.[output];
  if (program) {
    const run = spawnSync("jq", ["-c", program], { input: String(handed(flow, ref, words).text), encoding: "utf8" });
    if (run.status !== 0) throw new Error(`${ref}.${output}: ${run.error ?? run.stderr}`);
    return JSON.parse(run.stdout);
  }
  if (part.template !== undefined) {
    const values = handed(flow, ref, words);
    const text = part.template.replace(/\{#[\s\S]*?#\}/g, "")
      .replace(/\{\{\s*(\w+)((?:\s*\|\s*(?:tojson|replace\('`', '\\\\u0060'\)))+)\s*\}\}/g,
        (_, name: string, filters: string) =>
          // Each filter takes what the one before it made, as the flow runs them.
          filters.match(/tojson|replace/g)!.reduce<unknown>((written, filter) => filter === "tojson"
            ? JSON.stringify(written) : String(written).replaceAll("`", "\\u0060"), values[name] ?? "") as string);
    if (/\{[{%]/.test(text)) throw new Error(`${ref} holds a template this test cannot fill`);
    return text;
  }
  const sample = SAMPLE_READS[part.data?.tool ?? ""]?.(words);
  if (sample && output in sample) return sample[output];
  // A read that answered reports no error.
  if (output === "error") return {};
  const start = Object.values(flow.$referenced_components).find(p => p.component_type === "StartNode");
  const declared = start?.inputs?.find(p => p.title === output)?.default;
  if (typeof declared === "string" && declared !== "") return declared;
  const port = (part.outputs?.length ? part.outputs : part.inputs)?.find(p => p.title === output);
  if (port?.type === "array") return [];
  if (port?.type === "object") return Object.fromEntries(Object.keys(port.json_schema?.properties ?? {}).map(k => [k, words]));
  return "42";
}

/** For a step that passes its values on: the page the flow files for its items row, and the values its check step
 * hands to the publishing step. Nothing when the step shows no item of a filing step. */
function filed(t: Pick<Trial, "flow" | "rows" | "nodeId" | "kind">, words: string) {
  if (t.kind !== "passthrough") return undefined;
  const flow = t.flow as Flow;
  const into = edgesInto(flow, t.nodeId);
  for (const row of t.rows[t.nodeId] ?? []) {
    if (row.kind !== "artifacts") continue;
    let source = into.find(edge => edge.destination_input === row.input)?.source_node.$component_ref;
    let filing = source ? flow.$referenced_components[source]?.data : undefined;
    // A step that only reads the filed item on: follow its id back to the step that files it.
    if (filing?.tool === "artifacts_get") {
      const id = /\{\{\s*(\w+)/.exec(filing.input?.artifactId ?? "")?.[1];
      source = edgesInto(flow, source!).find(edge => edge.destination_input === id)?.source_node.$component_ref;
      filing = source ? flow.$referenced_components[source]?.data : undefined;
    }
    if (filing?.tool !== "artifact_materialize") continue;
    const written = (filing.input?.content ?? "").replace(/\{#[\s\S]*?#\}/g, "").trim();
    const member = /^\{\{\s*(\w+)\s*\|\s*tojson\s*\}\}$/.exec(written)?.[1];
    // Another form, or one field of each member, is not read: the step gets an ordinary item.
    if (!member || filing.input?.memberContentField) continue;
    const given = handed(flow, source!, words);
    // A list of pages files its first member; one page as an object files itself under the step's title.
    const content = given[member] as { title: string; content: string }[] | object | undefined;
    const first = Array.isArray(content) ? content[0]
      : content && { title: String(given.pageTitle), content: JSON.stringify(content) };
    if (!first) throw new Error(`${t.nodeId}: the flow's check step files nothing for the sample words`);
    const page: Page = { title: first.title, content: first.content,
      objectType: filing.input!.objectTypeId!, declaredMime: filing.input!.declaredMime! };
    const values: Values = {};
    // A check program's values, and every other value the flow hands to an input that no row shows: the product holds
    // the latter against what the shown page says. Where two roads feed one input, the check program's wins.
    const rowed = new Set((t.rows[t.nodeId] ?? []).map(r => r.input));
    const checked = (from: string) => Number(!!flow.$referenced_components[from]?.output_values);
    for (const edge of [...into].sort((a, b) => checked(a.source_node.$component_ref) - checked(b.source_node.$component_ref))) {
      const from = edge.source_node.$component_ref;
      if (checked(from) || !rowed.has(edge.destination_input)) {
        values[edge.destination_input] = made(flow, from, edge.source_output, words);
      }
    }
    return { page, values };
  }
  return undefined;
}

async function exercise(t: Trial, allow: boolean) {
  calls.length = 0;
  arrived.length = 0;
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
  const sent = filed(t, "New words");
  const { values, args } = inputs(t, await reviewedItems(runId, itemCount(t), sent?.page), configs.get(t.tool));
  Object.assign(values, sent?.values);
  const actions = await import("../../../../packages/agents/src/publish-decision-actions");
  const { readAgentRunById } = await import("../../../../packages/agents/src/store");
  const run = await readAgentRunById(runId);
  if (!run) throw new Error("Missing seeded run");
  const taskId = randomUUID(), node = actions.PUBLISH_GATE_NODE_PREFIX + t.nodeId;
  expect(await actions.holdRunAtPublishGate({
    run, authority, fromStatus: "running",
    claim: { node, attestation: `g1:${mac(`g1\n${contextId}\n${taskId}\n${node}`)}` },
    task: { id: taskId, contextId, history: [{ role: "agent", parts: [{ kind: "text", text: JSON.stringify(values) }] }] },
  })).toBe(true);
  const status = async () => (await readAgentRunById(runId))?.status;
  expect(await status()).toBe("pending_approval");
  const open = await admin.query(`SELECT id,node_id FROM "${schema}".agent_run_publish_decisions
    WHERE run_id=$1 AND status='parked'`, [runId]);
  expect(open.rows).toEqual([{ id: expect.any(String), node_id: t.nodeId }]);
  const decisionId: string = open.rows[0].id;
  if (allow) {
    const { decide } = await import("../../../../packages/agents/src/publish-decision-store");
    expect((await decide(decisionId, { from: "parked", to: "released", actor: userId, releaseBasis: "own_review" })).outcome).toBe("won");
    await admin.query(`UPDATE "${schema}".agent_runs SET status='running' WHERE id=$1 AND status='pending_approval'`, [runId]);
  } else {
    expect(await actions.declinePublishDecision({
      runId, decisionId, actorContext: { actorType: "human", source: "ui", userId, orgId },
      roleHints: { orgRole: "org_owner", actorOrganizationId: orgId, platformRole: "member" },
    })).toEqual({ ok: true, runStopped: true });
    const decision = await admin.query(`SELECT status FROM "${schema}".agent_run_publish_decisions WHERE id=$1`, [decisionId]);
    expect(decision.rows).toEqual([{ status: "declined" }]);
  }
  expect(await status()).toBe(allow ? "running" : "stopped");
  expect(calls).toEqual([]);
  /** One call of the flow under this decision: what it answered, and whether the product refused it. */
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
  const first = await call();
  expect(first.refused, first.said).toBe(!allow);
  expect(calls).toEqual(allow ? [t.tool] : []);
  if (allow) {
    // What arrives: for a step that passes values on, its input over the shown rows; for a model's call, the item's
    // two ids and what the host fills from the item's own rows.
    const words = sent?.page.content ?? `Reviewed words 1 of ${runId}`;
    const data = typeof t.step.data === "string" ? JSON.parse(t.step.data) : t.step.data;
    expect(arrived).toEqual([
      t.kind === "model" ? arriving(args, values, configs.get(t.tool), words)
        : await asParsed(served.get(t.tool)?.inputSchema, render(data?.input ?? {}, values, true)),
    ]);
    // Once: the released decision is used up, so the same call again delivers nothing.
    const again = await call();
    expect(again.refused, again.said).toBe(true);
    expect(calls).toEqual([t.tool]);
  }
  if (!allow) expect(await status()).toBe("stopped");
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

it("reads an outward declaration from any package, not only from a connector", () => {
  const connectors = new Set(["@made-up/chat-connector"]);
  const read = (config: object, owner?: string) => readServed("made_up_send", config, owner, connectors, new Set());
  expect(read({ outward: {} }, "@made-up/note-agent")).toEqual({ writes: true, served: true });
  expect(read({ outward: {} })).toEqual({ writes: true, served: true });
  expect(read({ outward: "none" }, "@made-up/note-agent")).toEqual({ writes: false, served: false });
  expect(read({}, "@made-up/chat-connector")).toEqual({ writes: false, served: true });
});

it("expects a whole-JSON argument as the product writes it, and a text argument as its text", () => {
  const written = { body: '{\n  "to": {{ to | tojson }},\n  "count": {{ count|tojson }}\n}', note: " to  {{ to }} " };
  const values = { to: "a@example.test", count: 2 };
  expect(render(written, values, true))
    .toEqual({ body: '{"to":"a@example.test","count":2}', note: " to  a@example.test " });
  expect(render(written, values))
    .toEqual({ body: '{\n  "to": "a@example.test",\n  "count": 2\n}', note: " to  a@example.test " });
});

it("expects what the tool's input schema makes of a passthrough step's arguments", async () => {
  const { z } = await import("zod");
  const schema = z.object({ to: z.string().trim(), notify: z.boolean().default(false) });
  expect(await asParsed(schema, { to: " a ", extra: 1 })).toEqual({ to: "a", notify: false });
  expect(await asParsed(undefined, { to: " a " })).toEqual({ to: " a " });
});

/** A made-up step that files a page in the given form and hands a read's answer on to an input no row shows. */
function madeUpFiling(input: Record<string, string>) {
  const edge = (from: string, output: string, to: string, port: string) =>
    ({ source_node: { $component_ref: from }, source_output: output, destination_node: { $component_ref: to }, destination_input: port });
  const flow = { $referenced_components: {
    read: { data: { tool: "note_read" }, outputs: [{ title: "binding", type: "object", json_schema: { properties: { id: {} } } }] },
    form: { template: '{"title": {{ words | tojson | tojson }}}' },
    file: { data: { tool: "artifact_materialize", input: { objectTypeId: "note", declaredMime: "text/plain", ...input } } },
  }, data_flow_connections: [
    edge("file", "items", "publish", "items"), edge("read", "binding", "publish", "binding"),
    edge("form", "output", "file", "page"),
  ] };
  const rows = { publish: [{ kind: "artifacts", input: "items" }] } as unknown as PublishRowsMap;
  return { flow, rows, nodeId: "publish", kind: "passthrough" as const };
}

it("hands an input without a row what the flow feeds it, and reads only a filing form it knows", () => {
  const known = madeUpFiling({ content: "{# hint #}{{ page | tojson }}" });
  expect(filed(known, "w")?.values).toEqual({ binding: { id: "w" } });
  expect(filed(madeUpFiling({ content: "{{ page }}" }), "w")).toBeUndefined();
  expect(filed(madeUpFiling({ content: "{{ page.members | tojson }}" }), "w")).toBeUndefined();
  expect(filed(madeUpFiling({ content: "{{ page | tojson }}", memberContentField: "body" }), "w")).toBeUndefined();
});

it("fills a template's filters in their order, and no other filter", () => {
  const filled = (template: string) => made({ $referenced_components: { a: { template,
    inputs: [{ title: "x", default: "a`b" }] } } }, "a", "output", "w");
  expect(filled("{{ x | tojson | tojson }}")).toBe(JSON.stringify(JSON.stringify("a`b")));
  expect(filled("{{ x | tojson | replace('`', '\\\\u0060') }}")).toBe('"a\\u0060b"');
  expect(() => filled("{{ x | tojson | upper }}")).toThrow("holds a template this test cannot fill");
});

it("gives each row of a publishing step its own item and value", () => {
  const items = ["a", "b"].map(id => ({ artifactId: id, representationRevisionId: `${id}-1` }));
  const rows = { publish: [
    { kind: "artifacts", input: "first" }, { kind: "artifacts", input: "second" },
    { kind: "text", input: "title" }, { kind: "text", input: "note" },
  ] } as unknown as PublishRowsMap;
  const gate = { inputs: rows.publish!.map(row => ({ title: row.input })) };
  const trial = { nodeId: "publish", gate, rows } as unknown as Trial;
  expect(itemCount(trial)).toBe(2);
  const { values } = inputs(trial, items, { outward: {} });
  expect(values).toEqual({ first: [items[0]], second: [items[1]], title: "row-3@example.test", note: "row-4@example.test" });
});

it("expects a model's call to arrive with the row and the text of its own item", () => {
  const args = { artifactId: "b", representationRevisionId: "b-1" };
  const config = { outward: {
    subject: { artifactId: "artifactId", representationRevisionId: "representationRevisionId" },
    bind: { fromRow: { to: { input: "who", field: "email", key: "artifactId" }, from: { input: "sender" } }, revisionText: "body" },
  } };
  const values = { who: [{ artifactId: "a", email: "a@example.test" }, { artifactId: "b", email: "b@example.test" }], sender: "s" };
  expect(arriving(args, values, config, "words of b"))
    .toEqual({ ...args, to: "b@example.test", from: "s", body: "words of b" });
  // A number and a true-or-false row arrive as text, and a filled belongsTo input arrives too.
  const bound = { outward: {
    subject: config.outward.subject,
    bind: { fromRow: { count: { input: "count" }, flag: { input: "flag" } }, belongsTo: { input: "parent" } },
  } };
  const given = arriving(args, { count: 7, flag: false, parent: "thread-1" }, bound, "unused");
  expect(given).toEqual({ ...args, count: "7", flag: "false", belongsTo: "thread-1" });
  expect(given).not.toEqual({ ...args, count: 7, flag: false, belongsTo: "thread-1" });
  expect(given).not.toEqual({ ...args, count: "7", flag: "false" });
  expect(arriving(args, { count: 7, flag: true, parent: " " }, bound, "unused")).toEqual({ ...args, count: "7", flag: "true" });
});

/** What is wrong with the tools a publishing step lists: none of them acts outward, or one states nothing. */
function listedProblems(listed: string[], outward: Set<string>, stated: Set<string>) {
  const silent = [...new Set(listed)].filter(tool => !outward.has(tool) && !stated.has(tool))
    .map(tool => `lists ${tool}, which states nothing about acting outward`);
  return listed.some(tool => outward.has(tool)) ? silent : ["names no outward tool", ...silent];
}

it("takes a tool without a statement for an error of its own, never for a write", () => {
  const outward = new Set(["note_send"]), stated = new Set(["note_get"]);
  const silent = "lists note_read, which states nothing about acting outward";
  expect(listedProblems(["note_send", "note_get"], outward, stated)).toEqual([]);
  expect(listedProblems(["note_read"], outward, stated)).toEqual(["names no outward tool", silent]);
  expect(listedProblems(["note_send", "note_read", "note_read"], outward, stated)).toEqual([silent]);
  expect(listedProblems(["note_get"], outward, stated)).toEqual(["names no outward tool"]);
});

it("does not take a recorded tool for a write when its registration states nothing", () => {
  const known = { outward: new Set<string>(), stated: new Set<string>(), writers: new Set<string>(),
    configs: new Map<string, unknown>() };
  noteServed("made_up_send", {}, undefined, new Set(), new Set(["made_up_send"]), known);
  // It is served, so its step can be found and run, and it is named as unstated.
  expect([...known.configs.keys()]).toEqual(["made_up_send"]);
  expect(listedProblems(["made_up_send"], known.outward, known.stated))
    .toEqual(["names no outward tool", "lists made_up_send, which states nothing about acting outward"]);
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

it("fails a known gap once its agent passes both answers", () => {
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
  const second = "@made-up/note-agent send send note_send Allow — AssertionError: nothing delivered";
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

it.skipIf(!enabled)("each pinned writer stops without delivery on Do not allow and delivers once on Allow", async () => {
  const { forEachPinnedAgentFlow, readOutwardSet, REPO_ROOT } =
    await import("../../../../scripts/audit/outward-tool-publishing-step-gate.mjs");
  const { namedTools } = await import("../../../../scripts/audit/step-tools-provided-gate.mjs");
  const product = await import("../../../../packages/agents/src/validate-oas-runtime-invariants");
  const { readArtifactReviewTargetsInput } = await import("../../../../packages/agents/src/artifact-binding");
  const { collectPublishingSteps, collectPublishRows } = await import("../../../../packages/agents/src/oas-compiler");
  const agents: Agent[] = [];
  const { notRead } = forEachPinnedAgentFlow(REPO_ROOT, (name: string, flow: Agent["flow"], pkg: Pack) => {
    agents.push({ name, flow, pkg });
  });
  if (notRead.length) console.info("Absent development packs", notRead.join(", "));
  // The recorded names say which steps to look at; what writes is what a registration states.
  const recorded: Set<string> = readOutwardSet(REPO_ROOT);
  await register(REPO_ROOT, notRead, recorded);
  const failures: string[] = [];
  let found = 0;
  for (const { name, flow, pkg } of agents) {
    const reasons = new Set<string>();
    const steps = new Map<string, Step>();
    const refs = flow.$referenced_components ?? {};
    const review = flow.nodes?.some(entry => {
      const step = refs[entry.$component_ref];
      return step?.component_type === "InputMessageNode" && readArtifactReviewTargetsInput(step) !== undefined;
    });
    product.forEachRunStep(flow, ({ node, id, path }) => {
      const step = node as Step;
      if (id) steps.set(id, step);
      const meta = step.metadata?.cinatra;
      if (meta?.publishes === true) reasons.add(`publishes at ${id ?? path}`);
    });
    const named: Call[] = namedTools(product, flow).tools;
    for (const call of named) {
      if (outward.has(call.tool) || recorded.has(call.tool)) reasons.add(`${call.stepId} names outward tool ${call.tool}`);
    }
    for (const dep of pkg.cinatra.dependencies ?? []) {
      if (review && dep.kind === "connector" && dep.requirement === "required" && writers.has(dep.packageName)) {
        reasons.add(`reviews artifacts and requires outward connector ${dep.packageName}`);
      }
    }
    if (!reasons.size) continue;
    found++;
    console.info(name, [...reasons].join(", "));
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
        const listed = named.filter(call => {
          const parent = product.findPublishingAncestor(flow, call.stepId);
          return !call.reason && parent.kind === "resolved" && parent.nodeId === nodeId;
        });
        const writes = listed.filter(call => outward.has(call.tool));
        for (const problem of listedProblems(listed.map(call => call.tool), outward, stated)) {
          failures.push(`${name} ${nodeId} ${problem}`);
        }
        for (const call of writes) {
          const trial = { ...call, nodeId, gate: refs[nodeId]!, step: steps.get(call.stepId)!,
            templateId, flow, rows: compiled.rows };
          for (const [answer, allow] of [["Do not allow", false], ["Allow", true]] as const) {
            const label = [name, nodeId, call.stepId, call.tool, answer].join(" ");
            try {
              await exercise(trial, allow);
            } catch (error) {
              failures.push(`${label} — ${String(error)}`);
            }
          }
        }
      }
    } catch (error) {
      failures.push(`${name} — ${String(error)}`);
    }
  }
  if (!notRead.length) expect(found, "No pinned writers found").toBeGreaterThan(0);
  for (const gap of KNOWN_GAPS) console.info("Known gap", gap.pack, gap.issue, gap.reason);
  expect(judgeGaps(failures, KNOWN_GAPS, agents.map(agent => agent.name), notRead)).toEqual([]);
}, 300_000);
