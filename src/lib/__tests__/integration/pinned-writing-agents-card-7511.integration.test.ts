/**
 * cinatra#7511 check 2A. A pinned writer (publishing step, named outward tool,
 * or its own artifact review plus a required outward connector) must publish
 * through a named step tool. Its card opens; Do not allow stops the run and
 * delivers nothing; Allow delivers the approved call once.
 *
 * Real Postgres, pinned flow binding, signed gate, the card's answers, MCP
 * runtime boundary and passthrough route. createSemanticArtifact stores the revision.
 * We seed the approved review. Neither the flow runtime nor a model runs. The
 * flows and package files are read at the pinned commits; what a connector
 * registers is read from its checkout, which CI sets to the pin and this test
 * does not check.
 *
 * Read: the pinned writers; the publishing steps their flow declares; the tools
 * each publishing step lists; and of that step the inputs it declares, with their
 * types and defaults, and the rows of its card. Each input gets a made-up value
 * of its declared type and of its own (a boolean is true), or its default where
 * no row shows it; a list row and an items row hand a list, each items row with
 * a reviewed item of its own, and such a row on an input declared with another
 * type is a failure of its step; and the record of the stop carries every one of
 * these values. Then
 * the card opens, read through the card's own reader as pending and open to
 * decide; Do not allow stops the run; and the step's call, made after that, is
 * refused with nothing delivered. Through the runtime boundary that call carries
 * the item its tool declares as its subject. Through the passthrough route it
 * carries the step's written input, read from the step, with the step's values
 * put in, as the runtime sends it.
 *
 * Allow is tried in a run of its own, by the card's real action, with the resume
 * of the flow stood in. The same call is then delivered, and a second one is
 * not. What arrives is compared where the host builds or fills the arguments: a
 * passthrough step gets exactly its written input with the card's values, a JSON
 * text as the host writes it, and a tool that declares `bind` gets exactly the
 * item, the card's values and the item's text. Before that call each such
 * argument, and the item a tool declares as its subject, is sent changed, a JSON
 * text as other JSON, and nothing is delivered. What a model step
 * writes itself, through a tool that binds
 * nothing, is not judged: only that it arrives once. A value of a passthrough
 * step that no text row shows has to stand in the approved item
 * (cinatra#7714). The test writes it there, so it is not read that the flow's
 * filing step does so.
 *
 * What the product's walk over a flow does not enter is a payload, and a tool
 * named there does not count. Which steps stand inside a publishing step is the
 * product's lookup (`findPublishingAncestor`): it counts every entry of a
 * component registry, tells steps apart by their id, and follows no reference
 * written as a bare id, so a write reached only that way counts for no
 * publishing step. An ApiNode inside a publishing step whose id another ApiNode
 * carries, or that stands inside two top-level steps, is a failure, whatever it
 * lists.
 *
 * Not read (next stages, cinatra#7511): what reaches a publishing step from the
 * steps above it, so no data edge, filing step or check program of a flow is
 * read; and which check refuses a call. What the card's rows show is not read
 * either.
 *
 * An agent that does not pass yet stands in `scripts/audit/pinned-writing-agents-card.known-gaps.json` with the
 * failure it is known for and the open issue. That list only shrinks, also against the base branch.
 *
 * A publishing step has to list a tool that acts outward. A listed tool that states nothing about acting outward is
 * not taken for a write: it is a failure of its own that names the tool, and so is a listed name that nothing
 * registers. The built-in tools of a model step have no registration and are not judged. A step inside a publishing step
 * whose tool list cannot be read is a failure too. A model step without a list is none, as no rule requires a step list
 * (cinatra#6459); a publishing step from which no tool can be named is reported as naming none. A writing call outside
 * every publishing step is judged by the publishing-step checks, not here.
 *
 * Stand-ins in this file:
 * - expireRunStream skips Redis stream expiry after a terminal transition, and resolveLatestWayflowGateTaskId finds
 *   no stored gate task.
 * - The root database stub keeps its helpers but uses the real Postgres URL and schema.
 * - loadConnectorMcpModules wraps registration to observe each tool's owner.
 * - A recording server observes registerTool calls during capability discovery.
 * - Delivery recorders replace external connector calls in the MCP runtime.
 * - buildHostSelfPrimitiveHandlers returns the same recorders for passthrough calls.
 * - requireAuthSession and requireActorContext answer the signed-in person; the card's session entry runs as written.
 * - prepareWayflowResume and sendWayflowResume take the resume of an Allow and send nothing.
 * - dispatchPlannedExtensionMcpTool, where the host runs an extension's own handler past a registration's callback,
 *   records the call as a delivery and never runs the handler.
 */
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { Readable } from "node:stream";
import { Client } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readOutwardStatement, readPrimitiveProvenance } from "@cinatra-ai/mcp-server/capability-plan";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { CONDITIONS } from "../helpers/served-connector-tool-statements";
import { parseManifestDependencyEdges } from "../../../../packages/extensions/src/manifest-dependencies";
import { NESTING_KEYS } from "../../../../packages/extensions/check/src/agent-flow.mjs";
import { isInstallBlockingEdge } from "../../../../packages/extensions/src/dependency-closure";
import { endPublishDecisionSuite } from "../../../../packages/agents/src/__tests__/__fixtures__/publish-decision-suite-teardown";
import type { PublishRowsMap } from "../../../../packages/agents/src/publish-decision-card";

// The product's flow readers. They are loaded in a hook: its modules read the schema name as they load, so they come
// after the stubbed environment.
let binding: typeof import("../../../../packages/agents/src/artifact-binding");
let invariants: typeof import("../../../../packages/agents/src/validate-oas-runtime-invariants");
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
/** What each recorder was handed, in the order of `calls`. */
const received: unknown[] = [];
/** The decision each resume of a flow named. */
const resumes: unknown[] = [];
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
    received.push("handed past the host");
    return { ok: true };
  },
}));
vi.mock("@cinatra-ai/a2a", async (original) => ({
  ...await original<object>(), expireRunStream: async () => undefined,
  // No latest gate task is stored: an open decision is found at its gate by the run's own row.
  resolveLatestWayflowGateTaskId: async () => null,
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

/** Why the tools a flow names make its agent a writer. A registration that states that the tool acts outward counts; a
 * recorded name counts where a served registration of the tool states nothing, or none was seen. */
const toolReasons = (named: { stepId: string; tool: string }[], recorded: Set<string>,
  known = { outward, stated, unstated }) =>
  named.filter(({ tool }) => known.outward.has(tool) ||
    (recorded.has(tool) && (known.unstated.has(tool) || !known.stated.has(tool))))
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
        const deliver = async (input: unknown) => {
          calls.push(name);
          received.push(input);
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
  vi.stubEnv("WAYFLOW_BASE_URL", "http://wayflow.invalid");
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
const wordsOf = (runId: string, index: number) => `Reviewed words ${index + 1} of ${runId}`;

/** Ordinary text items of one run, each approved in a review of its own, since a review pins one revision. Each carries
 * words of its own, or `content` where the call of a step takes values from the item. */
async function reviewedItems(runId: string, count: number, content?: string): Promise<Item[]> {
  const { createSemanticArtifact } = await import("@/lib/artifacts/artifact-creation");
  const items: Item[] = [];
  for (let i = 0; i < count; i++) {
    const { artifactId, representationRevisionId } = await createSemanticArtifact({
      ...await writableTextForm(),
      orgId, ownerLevel: "organization", ownerId: orgId, createdBy: userId, createdByRunId: runId,
      title: `Reviewed item ${i + 1}`, originKind: "agent_generated", skipFallbackClassification: true,
      stream: Readable.from([Buffer.from(content ?? wordsOf(runId, i))]),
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
  inputs?: { title: string; type?: string | string[]; default?: unknown }[];
  metadata?: { cinatra?: { publishes?: boolean } };
};
type Call = { stepId: string; kind: "model" | "passthrough"; tool: string; reason?: string };
type Trial = Call & { nodeId: string; gate: Step; templateId: string; flow: object; rows: PublishRowsMap };
type Values = Record<string, unknown>;

function inputs(t: Trial, items: Item[], config: unknown) {
  const declaration = readOutwardStatement(config).declaration;
  const values: Values = {};
  for (const [position, input] of (t.gate.inputs ?? []).entries()) {
    const type = declaredType(input.type);
    // Each input gets a value of its own, so a swapped or copied one is seen; a boolean has only the one.
    const own = `value-${position + 1}`;
    values[input.title] = type === "array" ? [own] : type === "object" ? { made: own } : type === "boolean" ? true : own;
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
    } else if (values[row.input] === undefined || typeof values[row.input] === "string") values[row.input] = own;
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

/** A comment, and `{{ name }}` with or without `| tojson`: the forms the host reads in a step's written input. */
const COMMENT = /\{#[\s\S]*?#\}/g;
const VARIABLE = /\{\{\s*([A-Za-z_]\w*)\s*(\|\s*tojson\s*)?\}\}/g;

/** What the runtime sends for a passthrough step: its written input with the values put in. */
function asSent(written: unknown, values: Values): unknown {
  if (Array.isArray(written)) return written.map(entry => asSent(entry, values));
  if (written && typeof written === "object") {
    return Object.fromEntries(Object.entries(written).map(([name, entry]) => [name, asSent(entry, values)]));
  }
  if (typeof written !== "string") return written;
  const text = written.replace(COMMENT, "");
  if (/\{[{%#]/.test(text.replace(VARIABLE, ""))) {
    throw new Error(`the step writes a form this test cannot read: ${written}`);
  }
  return text.replace(VARIABLE, (_, name: string, tojson?: string) => {
    if (!Object.hasOwn(values, name)) throw new Error(`the step sends ${name}, which its card froze no value for`);
    return tojson ? JSON.stringify(values[name]) : String(values[name]);
  });
}

/** Whether a written value is handed over as JSON text (`| tojson`). */
const isJsonText = (written: unknown) => typeof written === "string" &&
  [...written.replace(COMMENT, "").matchAll(VARIABLE)].some(match => match[2]);

/** What has to arrive of a passthrough step: what was sent, each JSON text as the host writes it. */
function asArriving(written: unknown, sent: unknown): unknown {
  if (written && typeof written === "object") {
    const entries = Object.entries(written).map(([name, entry]) =>
      [name, asArriving(entry, (sent as Values)[name])] as const);
    return Array.isArray(written) ? entries.map(([, value]) => value) : Object.fromEntries(entries);
  }
  return isJsonText(written) ? JSON.stringify(JSON.parse(sent as string)) : sent;
}

/** The sent input once for each written value, with that value alone changed. A JSON text stays JSON: another text is
 * refused for its form, before any value is compared. */
function changedInputs(written: unknown, sent: unknown): unknown[] {
  if (written && typeof written === "object") {
    return Object.entries(written).flatMap(([name, entry]) => changedInputs(entry, (sent as Values)[name])
      .map(value => Array.isArray(sent)
        ? sent.map((old, index) => String(index) === name ? value : old) : { ...(sent as Values), [name]: value }));
  }
  return [isJsonText(written) ? JSON.stringify({ changed: JSON.parse(sent as string) }) : "changed-value"];
}

/** The values a written input takes that no text row shows: the approved item has to carry them (cinatra#7714). */
function contentForItem(written: unknown, values: Values, rows: PublishRowsMap[string]): string | undefined {
  const drawn = new Set(rows.flatMap(row => row.kind === "artifacts" || row.kind === "list" ? [] : [row.input]));
  const names = [...JSON.stringify(written).replace(COMMENT, "").matchAll(VARIABLE)].map(match => match[1]!)
    .filter(name => !drawn.has(name));
  return names.length
    ? JSON.stringify({ cinatraCall: Object.fromEntries(names.map(name => [name, values[name]])) }) : undefined;
}

/** What the host fills for a call of a tool that declares `bind`: the item, its card's values and its text. */
function filledByHost(config: unknown, values: Values, args: Values, item: Item, text: string): Values | undefined {
  const bind = readOutwardStatement(config).declaration?.bind;
  if (!bind) return undefined;
  const filled: Values = { ...args };
  // A number or a boolean of a row reaches the tool as text.
  const asText = (value: unknown) => typeof value === "number" || typeof value === "boolean" ? String(value) : value;
  for (const [name, source] of Object.entries(bind.fromRow)) {
    filled[name] = asText(source.key
      ? (values[source.input] as Values[]).find(record => record[source.key!] === item.artifactId)?.[source.field!]
      : values[source.input]);
  }
  if (bind.revisionText) filled[bind.revisionText] = text;
  if (bind.belongsTo && values[bind.belongsTo.input]) filled.belongsTo = asText(values[bind.belongsTo.input]);
  return filled;
}

/** The type a declaration names beside null: the flow runtime reads a nullable type as that type. */
const declaredType = (type: unknown) => Array.isArray(type) ? type.find(entry => entry !== "null") : type;

type Proof = Pick<import("../../../../packages/agents/src/agent-run-serde").RunStepToolPolicy,
  "sourceSha256" | "executedSourceSha256" | "declarationSourceSha256"> &
  { contextId: string; stepId: string; executionAttemptId: string };

async function passthrough(t: Trial, proof: Proof, runId: string, decision: string, input: unknown) {
  const { POST } = await import("@/app/api/agents/passthrough/route");
  const { contextId, stepId, executionAttemptId, sourceSha256, executedSourceSha256, declarationSourceSha256 } = proof;
  const signed = [contextId, stepId, executionAttemptId, sourceSha256, executedSourceSha256, declarationSourceSha256].join("\n");
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const s2 = mac(`s2\n${signed}\n${expiry}`);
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
    body: JSON.stringify({ agent_run_id: runId, tool: t.tool, input }),
  }));
}

type Part = { id?: string; component_type?: string; url?: unknown; data?: unknown; subflow?: unknown; metadata?: unknown };
type Flow = { component_type?: string; start_node?: unknown; nodes?: unknown[]; $referenced_components: Record<string, Part> };

/** The component a reference of the flow names, by the product's reading. */
function partOf(flow: Flow, reference: unknown): Part {
  const found = binding.resolveHeldComponent(reference, [flow.$referenced_components]);
  if (!found) throw new Error(`the flow names a component it does not contain: ${JSON.stringify(reference)}`);
  return found as Part;
}

async function exercise(t: Trial, answer: "decline" | "approve") {
  calls.length = 0;
  received.length = 0;
  resumes.length = 0;
  const runId = randomUUID(), executionAttemptId = randomUUID(), contextId = randomUUID();
  await admin.query(`INSERT INTO "${schema}".agent_runs
    (id,template_id,org_id,status,input_params,run_by,execution_attempt_id,a2a_context_id,execution_deadline_at,dispatch_publish_rows,obo_ceiling)
    VALUES ($1,$2,$3,'running','{}',$4,$5,$6,now()+interval '1 hour',$7,$8)`,
    [runId, t.templateId, orgId, userId, executionAttemptId, contextId, JSON.stringify(t.rows), JSON.stringify([{ tier: "organization", id: orgId }])]);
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
  // One item for each items row of the card, and one where it has none: the call is about an item too.
  const itemRows = (t.rows[t.nodeId] ?? []).filter(row => row.kind === "artifacts").length;
  const count = Math.max(itemRows, 1), config = configs.get(t.tool);
  // The written input of a passthrough step, by the host's own lookup.
  const consumption = await import("../../../../packages/agents/src/run-action-decision-consumption");
  const written = t.kind === "passthrough"
    ? consumption.assertPassthroughStepTool(JSON.stringify(t.flow), t.stepId, t.tool).data.input : undefined;
  // The values no item makes are known before the items are, so an item can carry those its card does not show.
  const draft = inputs(t, Array.from({ length: count }, () => ({ artifactId: "", representationRevisionId: "" })), config);
  const content = written === undefined ? undefined : contentForItem(written, draft.values, t.rows[t.nodeId] ?? []);
  const items = await reviewedItems(runId, count, content);
  const { values, args } = inputs(t, items, config);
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
  const open = await admin.query(`SELECT id,node_id,surfaced_values FROM "${schema}".agent_run_publish_decisions
    WHERE run_id=$1 AND status='parked'`, [runId]);
  expect(open.rows).toEqual([{ id: expect.any(String), node_id: t.nodeId, surfaced_values: expect.any(String) }]);
  // The record of the stop carries the values the step surfaced, each one.
  expect(JSON.parse(open.rows[0].surfaced_values)).toEqual(values);
  const decisionId: string = open.rows[0].id;
  // The card opens through its session entry, as the host calls it: a pending card the signed-in person may decide.
  const card = await import("../../../../packages/agents/src/publish-decision-card-actions");
  const drawn = await card.getPublishDecisionCardStateAction({ runId });
  expect(drawn).toMatchObject({ state: "pending", runId, decisionId, mayDecide: true });
  // The card offers "Do not allow" for a decision still to be taken; one that was allowed already offers Allow alone.
  expect(drawn).not.toHaveProperty("resumeOnly");
  // The flow runtime does not run: the resume of an Allow is taken here, and nothing is sent.
  const resume = await import("../../../../packages/agents/src/review-task-actions");
  vi.spyOn(resume, "prepareWayflowResume").mockImplementation(async (_run, _agent, options) => options as never);
  vi.spyOn(resume, "sendWayflowResume").mockImplementation(async ({ prepared }) => {
    resumes.push((prepared as unknown as { publishDecisionId?: string }).publishDecisionId);
    return undefined as never;
  });
  // The answer as the card sends it, with the run and the decision the card itself names.
  const named = drawn as { runId: string; decisionId: string };
  expect(await card.decidePublishDecisionCardAction(
    { runId: named.runId, decisionId: named.decisionId, answer, note: "" })).toBe("decided");
  const decision = await admin.query(`SELECT status FROM "${schema}".agent_run_publish_decisions WHERE id=$1`, [decisionId]);
  const released = answer === "approve";
  expect(decision.rows).toEqual([{ status: released ? "released" : "declined" }]);
  expect(await status()).toBe(released ? "running" : "stopped");
  expect(resumes).toEqual(released ? [decisionId] : []);
  expect(calls).toEqual([]);
  /** One call of the step: the model road hands the tool its arguments, the passthrough route the step's input. */
  const call = async (input: unknown) => {
    if (t.kind === "model") {
      const { mcpRequestContextStorage } = await import("../../../../packages/mcp-server/src/request-context");
      const result = await mcpRequestContextStorage.run({
        orgId, runId, userId, platformRole: "platform_admin", orgRole: "org_owner", orgWriteAuthority,
        verifiedStepId: t.stepId, verifiedExecutedSource: proof, verifiedPublishDecisionId: decisionId,
      }, () => tools[t.tool]!.handler(input, {}));
      return { refused: result.isError === true, said: JSON.stringify(result.content) };
    }
    const response = await passthrough(t, proof, runId, decisionId, input);
    return { refused: response.status >= 400, said: `${response.status} ${await response.text()}` };
  };
  const own = (written === undefined ? args : asSent(written, values)) as Values;
  if (!released) {
    // The call that Allow would deliver: it has to be refused, and nothing is delivered. Which check refuses it is
    // not read.
    const answered = await call(own);
    expect(answered.refused, answered.said).toBe(true);
    expect(calls).toEqual([]);
    expect(await status()).toBe("stopped");
    return;
  }
  // What the host fills for a tool that declares `bind`. A caller must not be able to change any of it, the item
  // included, nor an argument of a passthrough step.
  const filled = written === undefined
    ? filledByHost(config, values, args, items[0]!, content ?? wordsOf(runId, 0)) : undefined;
  const changed = written !== undefined ? changedInputs(written, own)
    : Object.keys(filled ?? own).map(name => ({ ...own, [name]: "changed-value" }));
  // Changed calls first: a refusal uses up nothing, so the approved call still has to arrive after them.
  for (const input of changed) {
    const answered = await call(input);
    const what = `a changed call ${JSON.stringify(input)}`;
    expect(answered.refused, `${what}: ${answered.said}`).toBe(true);
    expect(calls, what).toEqual([]);
  }
  const first = await call(own);
  expect(first.refused, first.said).toBe(false);
  expect(calls).toEqual([t.tool]);
  if (written !== undefined) expect(received).toEqual([asArriving(written, own)]);
  else if (filled) expect(received).toEqual([filled]);
  const second = await call(own);
  expect(calls, second.said).toEqual([t.tool]);
}

type Pack = { name?: string; cinatra: Record<string, unknown> };
type Agent = {
  name: string;
  flow: Record<string, unknown> & {
    nodes?: { $component_ref: string }[];
    $referenced_components?: Record<string, Step>;
  };
  pkg: Pack;
};

/** A flow with only what the product's walk enters (`NESTING_KEYS`) and what names a tool. Every other object is a
 * payload, which no run executes, whatever it looks like. */
function withoutPayloads(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPayloads);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]: [string, unknown]) => {
    if (key === "$referenced_components") {
      return [key, Object.fromEntries(Object.entries(child as object).map(([n, entry]) => [n, withoutPayloads(entry)]))];
    }
    if ((NESTING_KEYS as readonly string[]).includes(key)) return [key, withoutPayloads(child)];
    if (key === "data" && child && typeof child === "object") return [key, { tool: (child as { tool?: unknown }).tool }];
    if (key === "metadata") {
      const tools = (child as { cinatra?: { tools?: unknown } } | null)?.cinatra?.tools;
      return [key, tools === undefined ? {} : { cinatra: { tools } }];
    }
    return [key, child && typeof child === "object" ? undefined : child];
  }));
}

/** The ApiNode steps that write no id. The run knows a step by its id, and so does this test: it cannot judge one. */
function unidentified(flow: unknown) {
  const found: string[] = [];
  invariants.forEachRunStep(flow, ({ node, path, id }) => {
    if (id === null && node.component_type === "ApiNode") {
      found.push(`has an ApiNode without an id at ${path}, which this test cannot judge`);
    }
  });
  return found;
}

/** The tools the steps of a flow name. The shared reading walks the whole document, so it gets no payload. */
const namedIn = (flow: unknown): ReturnType<typeof stepTools.namedTools> =>
  stepTools.namedTools(invariants, withoutPayloads(flow) as object);

/** Why an agent is taken for a writer, from its flow and its package: a declared publishing step, a named tool that
 * writes outside, or a review of its own with a required connector that states such a tool. No list names an agent. */
function writerReasons(flow: Agent["flow"], pkg: Pack, named: Call[], recorded: Set<string>,
  known = { outward, stated, unstated, writers }) {
  const reasons = new Set<string>();
  invariants.forEachRunStep(flow, ({ node, id, path }) => {
    if ((node as Step).metadata?.cinatra?.publishes === true) reasons.add(`publishes at ${id ?? path}`);
  });
  for (const reason of toolReasons(named, recorded, known)) reasons.add(reason);
  let review = false;
  const reviews = (step: Part) => {
    if (step.component_type === "InputMessageNode" && binding.readArtifactReviewTargetsInput(step) !== undefined) {
      review = true;
    }
  };
  // The run's steps, nested ones too, and the top-level nodes, also one written in the list itself.
  invariants.forEachRunStep(flow, ({ node }) => reviews(node as Part));
  for (const entry of flow.nodes ?? []) reviews(partOf(flow as unknown as Flow, entry));
  // The product's reading of both ways a package names what it needs, and its rule for an edge an install needs: a
  // peer is none. Only a connector is ever among the writers.
  for (const dep of parseManifestDependencyEdges(pkg).edges) {
    if (review && isInstallBlockingEdge(dep) && known.writers.has(dep.packageName)) {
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

/** A made-up flow of the given steps. */
function madeUpFlow(parts: Record<string, Part>): Flow {
  const refs = Object.fromEntries(Object.entries({ start: { component_type: "StartNode" }, ...parts })
    .map(([id, part]) => [id, { id, ...part } as Part]));
  const ref = (id: string) => ({ $component_ref: id });
  return { component_type: "Flow", start_node: ref("start"), nodes: Object.keys(refs).map(ref),
    $referenced_components: refs };
}

const passing = (tool: string): Part =>
  ({ component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool, input: {} } });

it("sends a passthrough step its written input, knows what arrives, and changes one value at a time", () => {
  const written = { title: "{{ title }}", whole: "{# hint: {{ other }} #}{\"page\": {{ body | tojson }}}",
    road: "made/write" };
  const values = { title: "Words", body: "a \"quoted\" text", other: "unused" };
  const sent = asSent(written, values) as Values;
  expect(sent).toEqual({ title: "Words", whole: "{\"page\": \"a \\\"quoted\\\" text\"}", road: "made/write" });
  expect(asArriving(written, sent)).toEqual({ ...sent, whole: JSON.stringify({ page: values.body }) });
  expect(changedInputs(written, sent)).toEqual([
    { ...sent, title: "changed-value" },
    { ...sent, whole: JSON.stringify({ changed: { page: values.body } }) },
    { ...sent, road: "changed-value" },
  ]);
  const row = (input: string) => ({ input, label: input });
  expect(contentForItem(written, values, [row("title")])).toBe(JSON.stringify({ cinatraCall: { body: values.body } }));
  expect(contentForItem(written, values, [row("title"), row("body")])).toBeUndefined();
  expect(filledByHost({ outward: { subject: { artifactId: "item", representationRevisionId: "revision" },
    bind: { fromRow: { count: { input: "total" } }, revisionText: "text" } } },
  { total: 8 }, { item: "a", revision: "a-1" }, { artifactId: "a", representationRevisionId: "a-1" }, "words"))
    .toEqual({ item: "a", revision: "a-1", count: "8", text: "words" });
  expect(() => asSent("{% if title %}x{% endif %}", values)).toThrow("a form this test cannot read");
  expect(() => asSent("{{ missing }}", values)).toThrow("froze no value for");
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
function stepsInside(named: Call[], inside: (stepId: string) => boolean, builtins: Set<string>) {
  const own = named.filter(call => inside(call.stepId));
  return {
    listed: own.filter(call => !call.reason && !(call.kind === "model" && builtins.has(call.tool))),
    unjudged: own.filter(call => call.reason).map(call => `contains ${call.stepId}: ${call.reason}`),
  };
}

/** The list and items rows of a step whose input takes no list: such a row hands the step a list. */
function rowProblems(gate: Step, rows: PublishRowsMap[string]) {
  return rows.flatMap(row => {
    const type = declaredType(gate.inputs?.find(input => input.title === row.input)?.type);
    if ((row.kind !== "list" && row.kind !== "artifacts") || type === undefined || type === "array") return [];
    return [`has a ${row.kind} row on ${row.input}, an input declared ${String(type)}, which this test cannot read`];
  });
}

/** What is judged at one publishing step, whether or not a call of it is tried: its rows against the inputs it
 * declares, and what the steps inside it name. Gives the problems, as the words after the pack and the step, and the
 * calls that write. */
function judgedStep({ listed, unjudged }: ReturnType<typeof stepsInside>, gate: Step, rows: PublishRowsMap[string],
  known = { outward, stated, registered, unstated }) {
  const problems = [...rowProblems(gate, rows), ...unjudged,
    ...listedProblems(listed.map(call => call.tool), known.outward, known.stated, known.registered, known.unstated)];
  return { problems, writes: listed.filter(call => known.outward.has(call.tool)) };
}

/** Each writing call of a step is tried on its own: a try that fails is that call's failure, and the next is still tried. */
async function tryEach(where: string, writes: Call[], attempt: (call: Call) => Promise<void>,
  answer: "Do not allow" | "Allow" = "Do not allow"): Promise<string[]> {
  const failed: string[] = [];
  for (const call of writes) {
    try {
      await attempt(call);
    } catch (error) {
      failed.push(`${where} ${call.stepId} ${call.tool} ${answer} — ${String(error)}`);
    }
  }
  return failed;
}

/** What the steps inside one publishing step of a flow name, as the product's readers find them. */
function insideStep(flow: Flow, nodeId: string, { tools: named }: { tools: Call[] },
  builtins: Set<string>) {
  // The product's lookup, over this publishing step alone: also a step that stands inside another top-level step too, or
  // whose id another step carries, is judged here.
  const within = (document: object, stepId: string) => {
    const parent = invariants.findPublishingAncestor(document, stepId);
    return parent.kind === "resolved" && parent.nodeId === nodeId;
  };
  const alone = { ...flow, nodes: [{ $component_ref: nodeId }] };
  const read = stepsInside(named, stepId => within(alone, stepId), builtins);
  // Every ApiNode is asked, whatever it lists: also one with an empty list, and one of two that carry one id.
  const carriers = new Map<string, Set<object>>();
  invariants.forEachRunStep(flow, ({ node, id }) => {
    if (id && node.component_type === "ApiNode") carriers.set(id, (carriers.get(id) ?? new Set<object>()).add(node));
  });
  const shared = [...carriers]
    .filter(([id, steps]) => within(alone, id) &&
      (steps.size > 1 || invariants.findPublishingAncestor(flow, id).kind === "ambiguous"))
    .map(([id]) => `contains ${id}, which this test cannot judge: another step carries the id, or it stands inside two`);
  return { listed: read.listed, unjudged: [...read.unjudged, ...shared] };
}

it("tries every listed tool that writes, each on its own, after one that passes and after one that fails", async () => {
  const known = { outward: new Set(["note_send", "note_post", "note_move"]), stated: new Set(["note_read"]),
    registered: new Set(["note_send", "note_post", "note_move", "note_read"]), unstated: new Set<string>() };
  const listed = ["note_send", "note_read", "note_post", "note_move"]
    .map(tool => ({ stepId: "publish", kind: "passthrough" as const, tool }));
  const { writes } = judgedStep({ listed, unjudged: [] }, {}, [], known);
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
  const outer = { component_type: "FlowNode", metadata: { cinatra: { publishes: true } }, subflow: {
    component_type: "Flow", nodes: parts.map(part => ({ $component_ref: part.id! })),
    $referenced_components: Object.fromEntries(parts.map(part => [part.id!, part])) } } as unknown as Part;
  const flow = madeUpFlow({ publish: outer, elsewhere: passing("note_read"), outside: model("outside") as unknown as Part });
  const read = insideStep(flow, "publish", stepTools.namedTools(invariants, flow), new Set(["shell"]));
  expect(read.listed.map(c => `${c.stepId} ${c.tool}`)).toEqual(["write note_send", "pass shell"]);
  // The model step without a list is no failure: no rule requires one.
  expect(read.unjudged).toEqual(["contains broken: its tool list cannot be read (the value is not a list)"]);
  // A step that two publishing steps share is judged at each of them.
  const within = () => ({ component_type: "FlowNode", metadata: { cinatra: { publishes: true } }, subflow: {
    component_type: "Flow", nodes: [{ $component_ref: "common" }] } }) as unknown as Part;
  const twice = (id: string) =>
    `contains ${id}, which this test cannot judge: another step carries the id, or it stands inside two`;
  // Nor does a step whose id another step carries count as one publishing step's own, inside two or inside one.
  const own = (tool: string) => ({ ...within(), subflow: { component_type: "Flow", nodes: [{ $component_ref: "execute" }],
    $referenced_components: { execute: { ...passing(tool), id: "execute" } } } }) as unknown as Part;
  const twins = madeUpFlow({ first: own("note_send"), second: own("note_read") });
  const both = madeUpFlow({ publish: { ...within(), subflow: { component_type: "Flow",
    nodes: [{ $component_ref: "left" }, { $component_ref: "right" }], $referenced_components: {
      left: { ...own("note_send"), id: "left" }, right: { ...own("note_send"), id: "right" } } } } as unknown as Part });
  expect(insideStep(both, "publish", namedIn(both), new Set()).unjudged).toEqual([twice("execute")]);
  for (const publishing of ["first", "second"]) {
    expect(insideStep(twins, publishing, namedIn(twins), new Set()).unjudged, publishing).toEqual([twice("execute")]);
    for (const list of [undefined, []]) {
      const shared = madeUpFlow({ first: within(), second: within(), common: model("common", list) as unknown as Part });
      shared.nodes = shared.nodes!.filter(node => (node as { $component_ref: string }).$component_ref !== "common");
      expect(insideStep(shared, publishing, namedIn(shared), new Set()).unjudged, publishing).toEqual([twice("common")]);
    }
  }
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
  // A registration under another condition that states nothing leaves the recorded name standing.
  noteServed("made_up_read", {}, undefined, new Set(), recorded, known);
  expect(toolReasons(named, recorded, known)).toEqual(["work names outward tool made_up_read",
    "work names outward tool made_up_send", "work names outward tool made_up_silent"]);
});

it("takes an agent for a writer by a declared step, by a named tool, or by its review and a required connector", () => {
  const connector = "@made-up/note-connector";
  const known = { outward: new Set<string>(), stated: new Set<string>(), unstated: new Set<string>(),
    registered: new Set<string>(), writers: new Set<string>(), configs: new Map<string, unknown>() };
  noteServed("note_send", { outward: {} }, connector, new Set([connector]), new Set(), known);
  // A dependency as a package writes it: the entry may name no kind, and the older map of names and ranges counts too.
  const needing = (requirement: string, kind?: string, edgeType = "runtime") => ({ cinatra: { dependencies: [{
    packageName: connector, edgeType, requirement, versionConstraint: { kind: "semver-range", range: "^1" },
    ...(kind ? { kind } : {}) }] } });
  const why = (parts: Record<string, Part>, pkg: Pack = needing("required", "connector")) => {
    const flow = madeUpFlow(parts);
    return writerReasons(flow as unknown as Agent["flow"], pkg,
      namedIn(flow).tools, new Set(), known);
  };
  const review = { component_type: "InputMessageNode",
    metadata: { cinatra: { artifactReview: { targetsInput: "items" } } } } as Part;
  const declared = { ...passing("note_read"), metadata: { cinatra: { publishes: true } } } as Part;
  expect(why({ send: declared })).toEqual(["publishes at send"]);
  expect(why({ send: passing("note_send") })).toEqual(["send names outward tool note_send"]);
  // A step without an id is reported, for any agent; one with an id is not.
  const unnamed = { id: undefined, component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: {},
    metadata: { cinatra: { tools: ["note_send"] } } } as unknown as Part;
  expect(unidentified(madeUpFlow({ send: unnamed })))
    .toEqual([expect.stringMatching(/^has an ApiNode without an id at .*send, which this test cannot judge$/)]);
  expect(unidentified(madeUpFlow({ send: passing("note_send") }))).toEqual([]);
  expect(why({ review })).toEqual([`reviews artifacts and requires outward connector ${connector}`]);
  for (const pkg of [needing("required"), { cinatra: { agentDependencies: { [connector]: "^1" } } }]) {
    expect(why({ review }, pkg)).toEqual([`reviews artifacts and requires outward connector ${connector}`]);
  }
  expect(why({ review }, needing("optional", "connector"))).toEqual([]);
  expect(why({ review }, needing("required", "connector", "peer"))).toEqual([]);
  // A review counts wherever the run has it, also inside a step's own flow.
  const nested = { component_type: "FlowNode", subflow: { component_type: "Flow", nodes: [{ $component_ref: "ask" }],
    $referenced_components: { ask: { ...review, id: "ask" } } } } as unknown as Part;
  expect(why({ nested })).toEqual([`reviews artifacts and requires outward connector ${connector}`]);
  expect(why({})).toEqual([]);
  // A flow a step only stores is not run: its call makes no writer of the agent, wherever the step keeps it.
  const kept = { nodes: [{ ...passing("note_send"), id: "kept" }] };
  const stored = { ...passing("objects_save"), inputs: [{ title: "page", default: kept }],
    metadata: { cinatra: { sample: kept } }, data: { tool: "objects_save", input: { flow: kept } } } as unknown as Part;
  expect(why({ save: stored })).toEqual([]);
});

it("reports what cannot be judged at a publishing step and what its tools state, and gives every writing call", () => {
  const known = { outward: new Set(["note_send", "note_post"]), stated: new Set<string>(),
    registered: new Set(["note_send", "note_post", "note_read"]), unstated: new Set<string>() };
  const call = (tool: string): Call => ({ stepId: "publish", kind: "passthrough", tool });
  const unjudged = "contains broken: its tool list cannot be read (the value is not a list)";
  const read = judgedStep({ listed: ["note_send", "note_read", "note_post"].map(call), unjudged: [unjudged] }, {}, [],
    known);
  expect(read.problems).toEqual([unjudged, "lists note_read, which states nothing about acting outward"]);
  // Every listed tool that acts outward is tried, not only the first.
  expect(read.writes).toEqual([call("note_send"), call("note_post")]);
  // A list or an items row on an input that takes no list is a failure, also at a step where no call is tried.
  for (const [kind, type] of [["list", "string"], ["artifacts", ["string", "null"]], ["artifacts", "object"]] as const) {
    const rows = [{ kind, input: "odd", columns: [] }] as unknown as PublishRowsMap[string];
    expect(judgedStep({ listed: [call("note_send")], unjudged: [] }, { inputs: [{ title: "odd", type: [...[type].flat()] }] },
      rows, known).problems, String(type))
      .toEqual([`has a ${kind} row on odd, an input declared ${[type].flat()[0]}, which this test cannot read`]);
    expect(judgedStep({ listed: [], unjudged: [] }, { inputs: [{ title: "odd", type: [...[type].flat()] }] }, rows, known)
      .problems).toEqual([`has a ${kind} row on odd, an input declared ${[type].flat()[0]}, which this test cannot read`,
      "names no outward tool"]);
    expect(judgedStep({ listed: [], unjudged: [] }, { inputs: [{ title: "odd", type: ["array", "null"] }] }, rows, known)
      .problems).toEqual(["names no outward tool"]);
  }
});

it("follows the declared type and default of each input of a step", () => {
  const items = [{ artifactId: "a", representationRevisionId: "a-1" }];
  const rows = { publish: [{ label: "Title", input: "title" }] } as unknown as PublishRowsMap;
  // A row shows the title, so its default gives way to the row's own value; no row shows the others.
  const gate = { inputs: [{ title: "title", default: "Draft" }, { title: "status", default: "draft" },
    { title: "count", type: "integer", default: 0 }, { title: "note" }, { title: "tags", type: "array" },
    { title: "meta", type: "object" }, { title: "open", type: "boolean" },
    { title: "limit", type: ["integer", "null"] }, { title: "size", type: "number" }, { title: "body", type: "string" }] };
  const trial = { nodeId: "publish", gate, rows } as unknown as Trial;
  expect(inputs(trial, items, { outward: {} }).values).toEqual({ title: "row-1@example.test", status: "draft", count: 0,
    note: "value-4", tags: ["value-5"], meta: { made: "value-6" }, open: true, limit: 14, size: 15, body: "value-10" });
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

it.skipIf(!enabled)("each pinned writer delivers nothing on Do not allow and the approved call once on Allow", async () => {
  const { forEachPinnedAgentFlow, readOutwardSet, REPO_ROOT } =
    await import("../../../../scripts/audit/outward-tool-publishing-step-gate.mjs");
  const { readBuiltinToolKinds } = await import("../../../../scripts/audit/step-tools-provided-gate.mjs");
  const { collectPublishingSteps, collectPublishRows } = await import("../../../../packages/agents/src/oas-compiler");
  const agents: Agent[] = [];
  const { notRead } = forEachPinnedAgentFlow(REPO_ROOT, (name: string, flow: Agent["flow"], pkg: Pack) => {
    agents.push({ name, flow, pkg });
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
  const writing: string[] = [];
  for (const { name, flow, pkg } of agents) {
    const { tools: named }: { tools: Call[] } = namedIn(flow);
    failures.push(...unidentified(flow).map(problem => `${name} ${problem}`));
    const reasons = writerReasons(flow, pkg, named, recorded);
    if (!reasons.length) continue;
    writing.push(name);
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
      // The lifecycle boot can already have seeded the package's unique template. It is installed for the
      // organization, so the person's Allow is inside its scope.
      const template = await admin.query(`INSERT INTO "${schema}".agent_templates
        (id,name,package_name,source_nl,compiled_plan,input_schema,output_schema,approval_policy,org_id,publishing_steps,
        publish_rows,owner_level,owner_id)
        VALUES ($1,$2,$2,'','[]','{}','{}','{}',$3,$4,$5,'organization',$3)
        ON CONFLICT (package_name) WHERE package_name IS NOT NULL DO UPDATE SET
          publishing_steps=excluded.publishing_steps, publish_rows=excluded.publish_rows, org_id=excluded.org_id,
          owner_level=excluded.owner_level, owner_id=excluded.owner_id
        RETURNING id`,
        [randomUUID(), name, orgId, JSON.stringify(publishing.steps), JSON.stringify(compiled.rows)]);
      const templateId: string = template.rows[0].id;
      for (const nodeId of publishing.steps) {
        const gate = partOf(flow as unknown as Flow, nodeId) as Step;
        const { problems, writes } = judgedStep(
          insideStep(flow as unknown as Flow, nodeId, { tools: named }, builtins), gate,
          compiled.rows[nodeId] ?? []);
        failures.push(...problems.map(problem => `${name} ${nodeId} ${problem}`));
        const trial = (call: Call) => ({ ...call, nodeId, gate, templateId, flow, rows: compiled.rows });
        failures.push(...await tryEach(`${name} ${nodeId}`, writes, call => exercise(trial(call), "decline")));
        failures.push(...await tryEach(`${name} ${nodeId}`, writes, call => exercise(trial(call), "approve"), "Allow"));
      }
    } catch (error) {
      failures.push(`${name} — ${String(error)}`);
    }
  }
  if (!notRead.length) expect(writing.length, "No pinned writers found").toBeGreaterThan(0);
  for (const gap of KNOWN_GAPS) console.info("Known gap", gap.pack, gap.issue, gap.reason);
  // Stage B: the tests of the flow runtime run the whole flow of each pack that carries a made-up run
  // (docker/wayflow/tests/run_scenario.py). Which agents write is known here, so the writers without one are named
  // here. One that has none yet does not fail; no writer with one does.
  const { pinnedPacks, readPinnedPack } = await import("../../../../scripts/audit/lib/assert-extensions-cloned.mjs");
  const pins = new Map(pinnedPacks(REPO_ROOT).map(pin => [pin.name, pin]));
  const without = writing.filter(name =>
    !readPinnedPack(REPO_ROOT, pins.get(name)!).files.includes("test/run-scenario.json"));
  console.info("Writers without a run scenario:", without.join(", ") || "none");
  expect(judgeGaps(failures, KNOWN_GAPS, agents.map(agent => agent.name), notRead)).toEqual([]);
  if (!notRead.length) {
    expect(writing.length - without.length, "no pinned writer carries a run scenario").toBeGreaterThan(0);
  }
}, 300_000);
