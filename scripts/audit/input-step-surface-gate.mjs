/**
 * Input step surface check (cinatra#5850, first stage; epic cinatra#5056).
 *
 * THE RULE. When an agent needs input from a person, it asks through a declared
 * step that core draws as a surface of catalogue components (A2UI). Today the
 * run publishes such a surface for a declared choice (`metadata.cinatra.choice`
 * on a gate of the root flow) and for a plain step of the root flow whose form
 * asks exactly fields the catalogue draws; any other human-input step and every
 * required start input are drawn by core's generic schema form or a renderer of
 * their own. This check lists every such input over the pinned extensions. It
 * fails on main, so it starts with a RECORDED LIST that may only shrink: `scripts/audit/input-step-surface-gate.recorded.json`.
 *
 * HOW IT DECIDES, WITHOUT NAMES. The check reads the product's own result,
 * never a name:
 *   1. Each flow is compiled by the product's compiler, `compileOasAgentJson`
 *      (packages/agents/src/oas-compiler.ts), from its bytes at the pinned
 *      commit. A flow that does not compile is a scanner error.
 *   2. For each input, the check calls the product's A2UI adapter,
 *      `A2UiAdapter.onInterrupt` (packages/agent-ui-protocol/src/a2ui-adapter.ts),
 *      with the arguments the run would pass, and keeps the frames it publishes.
 *      A root gate's step passes its compiled `xRenderer`, `inputMessageSchema`,
 *      `inputMessageField` and `choice` (oas-compiler.ts, the InputMessageNode
 *      branch); the adapter publishes a choice surface only for a step with a
 *      choice (a2ui-adapter.ts, the `if (choice)` branch). A plain step of the
 *      root flow is read as the run reads it, see PLAIN STEPS. A start input passes
 *      what setup passes (packages/agents/src/execution.ts, the per-field and
 *      the grouped setup interrupt). The mid-run translator resolver is built
 *      the way the host builds it (`buildA2UiMidRunTranslatorResolver`,
 *      packages/agents/src/field-renderer-bindings.server.ts): a binding id of a
 *      pinned pack's `cinatra.fieldRenderers` that names an `a2uiTranslator`
 *      kind maps to `A2UI_MID_RUN_TRANSLATOR_KINDS[kind]`.
 *   3. The frames are read by the product's own frame reader `readA2UiFrame`
 *      (a2ui-messages.ts) and surface reader `readA2UiSurface`
 *      (a2ui-surface-reader.ts). THE CATALOGUE IS THE SURFACE READER: it accepts
 *      only the components the renderer draws and refuses any other, so a
 *      surface "of catalogue components" is one the reader returns `ok` for.
 *      The check keeps no list of components.
 * An input is an ITEM when the adapter publishes no surface for it, or a
 * surface the reader refuses. A declared choice is read three times, with no
 * readable rows, with an empty list of rows and with as many made-up rows as
 * its minimum asks (at least one); all three must read `ok`.
 *
 * PLAIN STEPS. The run gives the adapter of a flow's pause the host's reader of
 * a step's form, `readSchemaFieldGateForm`
 * (packages/agents/src/hitl-gate-submit.ts; execution.ts, where the adapter of
 * the input-required leg is built). For a root gate that declares no choice and
 * that the generic schema form draws, the check gives the adapter that same
 * function, and calls it with the schema and the values the run would pass:
 *   - The schema is enriched first by the product's `enrichSchemaWithResolvedData`,
 *     as the run does, for a person who has sender addresses: a sender field then
 *     carries a list of addresses, which the reader refuses.
 *   - The values. The reader refuses a value the field's input cannot hold, so
 *     the check passes, for each field, the values the run can give it
 *     (execution.ts, `enrichedValues`), by the DECLARED type of their source:
 *     `stepNumber`, the compiled step's number; `output`, a text or no value; a
 *     key the step surfaces (`surfaceGateInputKeys`), a value of the declared
 *     input's type or none (the runtime writes null for an empty one); a start
 *     input of the same name, a value of its type, and also none when a run may
 *     start without it: setup does not ask for it, and the product's own check
 *     before a run starts (`assertUnsatisfiableHiddenInputs`,
 *     packages/agents/src/input-schema-resolver.ts) accepts a run that leaves it
 *     out, as it does for an input with a default; any other field, no value.
 *     Every reading must give a surface.
 * A declared choice is published before the schema and the values are read, so
 * neither counts for it. The setup adapters are built without the form reader, so
 * a start input is read without it here. A gate of a child flow (P2) is read
 * without it too: the compiler copies no schema of the child's gate into the
 * parent's step, so the run has no form to read.
 *
 * WHAT IS AN INPUT, AND WHAT IS NOT (lifecycle pauses). An item is only an
 * input the AGENT asks a person for. Core's own lifecycle cards are not
 * counted, and the check tells them apart by the step's own declaration:
 *   - An InputMessageNode that declares an artifact review
 *     (`metadata.cinatra.artifactReview.targetsInput`, a non-empty string, read
 *     by the product's `readArtifactReviewTargetsInput`,
 *     packages/agents/src/artifact-binding.ts; on a root gate the compiler puts
 *     it on the step as `artifactReviewTargetsInput`) is core's review card:
 *     the run routes its pause to the review surface (execution.ts, the branch
 *     on `wayflowArtifactReviewTargetsInput`). Not an item.
 *   - A publishing step (`metadata.cinatra.publishes: true`) is an ApiNode,
 *     AgentNode, FlowNode or ParallelFlowNode, never an InputMessageNode (the
 *     compiler refuses it elsewhere: `PUBLISHES_MISPLACED`); core raises its
 *     publish card in front of it. The check reads only InputMessageNodes and
 *     start inputs, so it never counts one.
 *   - The run's other pauses (a trigger wait, a hold for produced output) are
 *     no InputMessageNode and not read.
 *   - A CONTEXT ASK is core's context step. The run tells it by the message the
 *     pause carries, never by a name (execution.ts, `gateAsksForContext`:
 *     `isContextSelectorInterruptPayload`, orchestrator-gate-predicate.ts) and
 *     publishes no surface for it. The check asks the same function about the
 *     message the flow declares: the `message` of each OutputMessageNode a
 *     control edge of the same flow leads to the gate from. An input of that
 *     node that a data edge of the same flow feeds is read with one made-up
 *     value of its declared type; an input nothing feeds is rendered empty by
 *     the loader and is read as null, which the run's predicate refuses. A
 *     message is read when, without its comments, it is JSON with whole values
 *     `{{ <input> }}` or `{{ <input> | tojson }}`; any other message, or a
 *     second way to the gate that sends none, makes the gate an input like any
 *     other. A gate that surfaces its own inputs (`surfaceGateInputs: true`) is
 *     never read as a context ask: the loader renders an empty list or object
 *     of such an input as null, and what the flow feeds it is known only at run
 *     time (fail closed: it counts).
 *
 * THE BORDER (cinatra#5941). A surface of step data fills only the body of the
 * agent input card. Every other lifecycle card (the review, the publish
 * decision, the context step, the skill recommendation, the schedule, the
 * verification) is core's own and no item here, and this list reaches zero
 * without one of them being drawn from step data. The run keeps them out of the
 * surface path: packages/agents/src/__tests__/lifecycle-pause-publishes-no-surface-5941.test.ts
 * holds that. A flow cannot put a step of its own in a card's place: the
 * compiler refuses a choice on a review and a misplaced or reserved publishing
 * step, and this check refuses a gate whose `metadata.cinatra.artifactReview`
 * is there and names no readable `targetsInput`. The run takes such a gate for
 * an ordinary step, so a step's form would stand where core's review card
 * belongs. That finding has no recorded list.
 * Whether a required start input is the agent's input or a screen of core's is
 * open under cinatra#5850; until that is decided it counts.
 * Everything else that pauses for a person is an input: a plain gate, a gate
 * with its own renderer, and a gate that reviews the agent's own output without
 * declaring an artifact review.
 *
 * POSITIONS READ:
 *   - P1, a root gate: an InputMessageNode the root flow lists in its own
 *     `nodes`, as the compiler compiles it (paired with its compiled step in the
 *     compiler's step order: the nodes reachable from the start node in
 *     breadth-first order, `readFlowControlTopology`, then the other listed
 *     nodes in list order). Item `<package>: <flow file> <node id>`.
 *   - P2, a gate of an embedded flow at any depth. The compiler reads the whole
 *     flow a FlowNode embeds, however deep a gate sits in it
 *     (`subflowFiresNonContextRuntimeGate`, oas-compiler.ts), and the run
 *     pauses at such a gate; the check goes down the same way. From each node
 *     the root flow lists that embeds a Flow (`subflow` of a FlowNode or a
 *     MapNode, `subflows` of a ParallelFlowNode; by `$component_ref` or inline)
 *     it reads the nodes that Flow lists, and goes on into each of those that
 *     embeds a Flow itself. A reference resolves in the
 *     `$referenced_components` of the Flow that holds it first, then in those
 *     of the flows around it, out to the root's. A flow that embeds itself is
 *     not entered again. The run draws the pause of such a gate by the compiled
 *     step of the ROOT node that embeds it (its renderer, through a positional
 *     gate index: oas-compiler.ts, the FlowNode branch; execution.ts, the
 *     renderer-gate walk), never by the gate's own renderer or schema, and the
 *     check cannot reproduce that. So such a gate is an item (fail closed)
 *     unless the run reads its pause as a context ask. A review declared on it
 *     is not read by the run (only a root gate's review is compiled), so it is
 *     no lifecycle pause. Item `<package>: <flow file> <node id>/<node
 *     id>`, one part for each level; a branch of `subflows` is named by its
 *     place, `<node id>[<n>]/<node id>`.
 *   - Start inputs: each input of the compiled `inputSchema` that `required`
 *     names and whose property is not `x-hidden` (the filter of setup's
 *     `pendingFields`, execution.ts). Item `<package>: <flow file> <input name>`.
 *     With two or more such inputs and one of them on the grouped setup form
 *     renderer, setup asks them in one grouped form, and the check calls the
 *     adapter once for all of them as setup does.
 * NOT READ: an InputMessageNode in a tool flow, or one that no flow lists in its
 * `nodes` (the run never reaches it; the compiler, which reads the embedded
 * flow's text, counts it). Their number is reported on every run. Also not read: a value the run's message
 * carries (the `presentation` road of the adapter), an optional start input
 * that the grouped setup form shows beside the required ones, and a flow
 * assembled at run time.
 *
 * FLOW FILES. The files the agent code gate reads for its flow classes
 * (`cinatra/*.json` at the pack root, at the lock's pinned commit, through the
 * same discovery: `pinnedPacks`, `packCheckout`, `packFiles`,
 * scripts/audit/agent-extension-code-gate.mjs). A file whose root object is
 * not a Flow (`component_type` "Flow") is not a flow and is not compiled.
 *
 * STATED LIMITS. Except for the fields of a plain step, the adapter is called
 * with empty run values; a surface that appears only for a value the run supplies
 * is not seen. For a plain step, the keys of a JSON object that an earlier step
 * of the flow sends as its message are not read: they can reach a field of the
 * same name at run time, and no declaration names them. The same holds for what
 * the caller who starts a run sends (`agent_run`, the API): any key, declared or
 * not, and for a declared one a value of another type. The run lays those values
 * into the step's fields too (execution.ts, `gateRunInputs`), and a value the
 * field cannot hold then gives the generic form instead of a surface. Any name
 * can come that way, so no flow could be told apart by it: the check judges a
 * step by what its flow declares. The sibling
 * `package.json` the compiler reads is the pack's checkout on disk (in CI a
 * depth-1 checkout at the pinned commit). For a START INPUT the schema
 * enrichment of setup (`enrichSchemaWithResolvedData`) is not applied; it adds
 * values to a field, not a surface. For a plain step it is applied, see PLAIN
 * STEPS.
 *
 * AN ABSENT PACK. A pack pinned only by the dev lock or `cinatra.devExtensions`
 * that is not checked out is not read: it is named on the run, and its
 * recorded items are neither new nor gone. A pack pinned by the required lock
 * that is not checked out is a scanner error. So the same list holds for the
 * full pinned set and for the required set alone.
 *
 * THE LIST. Two sorted arrays, `steps` (P1 and P2) and `startInputs`. An item
 * found that the list does not hold fails; a listed item of a pack that was
 * read and is gone fails (remove it from the list). On a pull request's run,
 * the list is compared with the base's copy through the floor base guard
 * (scripts/audit/lib/floor-base-guard.mjs): an item the base does not hold is
 * growth and fails.
 *
 * WHERE IT RUNS. The check imports the product's TypeScript sources, so it runs
 * where they load: the root vitest suite (`pnpm test:root`), through its test of
 * record in scripts/audit/__tests__/input-step-surface-gate.test.mjs, and on its
 * own with `pnpm exec vitest run scripts/audit/__tests__/input-step-surface-gate.test.mjs`.
 * Rules and the list: scripts/audit/extension-coupling-gates.md.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson, ScannerError } from "./agent-extension-code-gate.mjs";

export const GATE = "input-step-surface";
export const ISSUE = "cinatra#5850";
export const GATE_REL = "scripts/audit/input-step-surface-gate.mjs";
export const LIST_REL = "scripts/audit/input-step-surface-gate.recorded.json";
export const BASE_VAR = "INPUT_STEP_SURFACE_BASE";
export const KINDS = Object.freeze(["steps", "startInputs"]);
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
// The flow files the agent code gate reads (its FLOW_RE).
const FLOW_RE = /^cinatra\/[^/]+\.json$/;
const TAG = `[${GATE}]`;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** The product's own functions the check calls. Loaded where the TypeScript sources load (vitest). */
export async function loadProduct() {
  const [compiler, binding, ids, adapter, messages, reader, gateForm, enricher, inputs, predicate] = await Promise.all([
    import("../../packages/agents/src/oas-compiler.ts"),
    import("../../packages/agents/src/artifact-binding.ts"),
    import("../../packages/agents/src/agent-builder-ids.ts"),
    import("../../packages/agent-ui-protocol/src/a2ui-adapter.ts"),
    import("../../packages/agent-ui-protocol/src/a2ui-messages.ts"),
    import("../../packages/agent-ui-protocol/src/a2ui-surface-reader.ts"),
    import("../../packages/agents/src/hitl-gate-submit.ts"),
    import("../../packages/agent-ui-protocol/src/schema-enricher.ts"),
    import("../../packages/agents/src/input-schema-resolver.ts"),
    import("../../packages/agents/src/orchestrator-gate-predicate.ts"),
  ]);
  return {
    compile: compiler.compileOasAgentJson,
    readFlowControlTopology: binding.readFlowControlTopology,
    readArtifactReviewTargetsInput: binding.readArtifactReviewTargetsInput,
    fallbackRendererId: ids.SCHEMA_FIELD_FALLBACK_RENDERER_ID,
    groupedSetupRendererId: ids.GROUPED_SETUP_FORM_RENDERER_ID,
    A2UiAdapter: adapter.A2UiAdapter,
    translatorKinds: adapter.A2UI_MID_RUN_TRANSLATOR_KINDS,
    readA2UiFrame: messages.readA2UiFrame,
    a2uiGateSurfaceId: messages.a2uiGateSurfaceId,
    readA2UiSurface: reader.readA2UiSurface,
    readSchemaFieldGateForm: gateForm.readSchemaFieldGateForm,
    enrichSchemaWithResolvedData: enricher.enrichSchemaWithResolvedData,
    assertUnsatisfiableHiddenInputs: inputs.assertUnsatisfiableHiddenInputs,
    isContextSelectorInterruptPayload: predicate.isContextSelectorInterruptPayload,
    NESTING_KEYS: binding.NESTING_KEYS,
  };
}

const RUN_ID = "input-step-surface-check";
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A person with a sender address: the enrichment then gives each sender field its list of addresses. */
const PERSON_WITH_SENDERS = Object.freeze({
  userId: "input-step-surface-check",
  resolveEmailSendProviders: () => [{ listFromAddresses: async () => [{ email: "sender@example.invalid" }] }],
});

/** One value of each declared type. A type that is not one of these gives an object, which no drawn field holds. */
const SAMPLES = Object.freeze({ string: "text", boolean: true, number: 1, integer: 1, array: [], object: {}, null: null });
const samplesOf = (type) => (Array.isArray(type) && type.length > 0 ? type : [type]).map((t) => (typeof t === "string" && hasOwn(SAMPLES, t) ? SAMPLES[t] : {}));

/**
 * The start inputs a run may reach a step without: setup does not ask for them,
 * and the product's check before a run starts accepts a run that has every
 * other input but leaves this one out.
 */
export async function startInputsThatMayBeAbsent(product, parsed, inputSchema, packageName) {
  const properties = isPlainObject(inputSchema?.properties) ? inputSchema.properties : {};
  const required = Array.isArray(inputSchema?.required) ? inputSchema.required : [];
  const declared = (Array.isArray(parsed?.inputs) ? parsed.inputs : []).map((i) => i?.title).filter((t) => typeof t === "string");
  const all = Object.fromEntries([...Object.keys(properties), ...declared].map((name) => [name, null]));
  const out = new Set();
  for (const name of Object.keys(properties)) {
    if (required.includes(name) && !properties[name]?.["x-hidden"]) continue;
    const { [name]: _left, ...alreadySupplied } = all;
    const accepted = await product.assertUnsatisfiableHiddenInputs({ properties, alreadySupplied, packageName, readOas: async () => parsed }).then(() => true, () => false);
    if (accepted) out.add(name);
  }
  return out;
}

/**
 * The readings of the values the run can give the fields of a plain step (see
 * PLAIN STEPS above); `mayBeAbsent` holds the start inputs a run may lack. The
 * form reader reads each field by itself, so reading n gives every field its
 * nth possible value (its last one when it has fewer).
 */
export function plainStepValues(step, gate, inputSchema, mayBeAbsent) {
  const fields = isPlainObject(step.inputMessageSchema?.properties) ? Object.keys(step.inputMessageSchema.properties) : [];
  const surfaced = new Set(step.surfaceGateInputKeys ?? []);
  const started = isPlainObject(inputSchema?.properties) ? inputSchema.properties : {};
  const possible = fields.map((f) => {
    if (f === "stepNumber") return [step.stepNumber];
    if (f === "output") return [undefined, ...samplesOf("string")];
    if (surfaced.has(f)) return [undefined, ...samplesOf(gate.inputs.find((i) => i?.title === f)?.type)];
    if (!hasOwn(started, f)) return [undefined];
    return [...(mayBeAbsent.has(f) ? [undefined] : []), ...samplesOf(started[f]?.type)];
  });
  return Array.from({ length: Math.max(1, ...possible.map((v) => v.length)) }, (_, n) =>
    Object.fromEntries(fields.map((f, i) => [f, possible[i][Math.min(n, possible[i].length - 1)]])),
  );
}

/** True when the adapter publishes a catalogue surface for a plain root step, with every reading of its values. */
async function plainStepYieldsSurface(product, resolver, step, gate, inputSchema, mayBeAbsent) {
  const schema = await product.enrichSchemaWithResolvedData(step.inputMessageSchema, PERSON_WITH_SENDERS);
  for (const values of plainStepValues(step, gate, inputSchema, mayBeAbsent)) {
    if (!(await yieldsCatalogueSurface(product, resolver, { schema, xRenderer: step.xRenderer, field: step.inputMessageField, values, formReader: product.readSchemaFieldGateForm }))) return false;
  }
  return true;
}

/**
 * True when the adapter, called as the run calls it, publishes a surface the
 * surface reader accepts. `choice` is the compiled declaration or undefined;
 * `formReader` is the host's reader of a step's form where the run gives one.
 */
export async function yieldsCatalogueSurface(product, resolver, { schema, xRenderer, field, choice, values = {}, formReader }) {
  const rowsVariants = choice
    ? [null, [], Array.from({ length: Math.max(1, choice.minSelected) }, (_, i) => ({ id: `row-${i + 1}`, title: `Row ${i + 1}` }))]
    : [undefined];
  for (const [n, rows] of rowsVariants.entries()) {
    const reviewTaskId = `gate-${n}`;
    const published = [];
    const adapter = new product.A2UiAdapter(RUN_ID, RUN_ID, async (m) => void published.push(m), resolver, formReader);
    adapter.onInterrupt(schema ?? { type: "object" }, xRenderer, values, reviewTaskId, field, choice ? { declaration: choice, rows } : undefined);
    await flush();
    await flush();
    const surfaceId = product.a2uiGateSurfaceId(RUN_ID, reviewTaskId);
    const frames = published.map((m) => product.readA2UiFrame(m, RUN_ID));
    if (frames.length === 0 || frames.some((f) => f === null || f.surfaceId !== surfaceId)) return false;
    if (!product.readA2UiSurface(frames).ok) return false;
  }
  return true;
}

/** The mid-run translator resolver the host builds, from the bindings of the packs that were read. */
export function translatorResolver(product, manifests) {
  const byId = new Map();
  for (const pkg of manifests) {
    const declared = pkg?.cinatra?.fieldRenderers;
    if (!Array.isArray(declared)) continue;
    for (const b of declared) {
      if (!isPlainObject(b) || typeof b.id !== "string" || typeof b.a2uiTranslator !== "string" || byId.has(b.id)) continue;
      byId.set(b.id, b.a2uiTranslator);
    }
  }
  return (xRenderer) => (byId.has(xRenderer) && hasOwn(product.translatorKinds, byId.get(xRenderer)) ? product.translatorKinds[byId.get(xRenderer)] : undefined);
}

/** Every InputMessageNode object in a parsed flow, each once. */
function allInputNodes(doc) {
  const out = new Set();
  const seen = new WeakSet();
  const walk = (v) => {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) return v.forEach(walk);
    if (v.component_type === "InputMessageNode") out.add(v);
    for (const c of Object.values(v)) walk(c);
  };
  walk(doc);
  return out;
}

const listedIds = (flow) => (Array.isArray(flow?.nodes) ? flow.nodes.map((n) => n?.$component_ref).filter((r) => typeof r === "string") : []);
const refsOf = (flow) => (isPlainObject(flow?.$referenced_components) ? flow.$referenced_components : {});

/** The component `value` is, or the one its `$component_ref` names in the nearest of `scopes` that holds it. */
function resolveComponent(value, scopes) {
  const ref = isPlainObject(value) ? value.$component_ref : undefined;
  if (typeof ref !== "string") return value;
  return scopes.find((s) => hasOwn(s, ref))?.[ref];
}

/** The Flows a node embeds: its `subflow`, and each branch of its `subflows`, which is named by its place. */
function embeddedFlows(node, id, scopes) {
  const named = [[id, node.subflow], ...(Array.isArray(node.subflows) ? node.subflows.map((s, n) => [`${id}[${n}]`, s]) : [])];
  return named.map(([path, value]) => ({ path, flow: resolveComponent(value, scopes) })).filter(({ flow }) => isPlainObject(flow) && flow.component_type === "Flow");
}

/**
 * The gates of every Flow the root flow's nodes embed, at any depth, in list
 * order, each as `{ itemId, id, gate }`. `around` holds the flows on the way
 * down, so a flow that embeds itself is not entered again.
 */
function embeddedGates(parsed) {
  const out = [];
  const readFlow = (flow, prefix, outerScopes, around) => {
    const scopes = [refsOf(flow), ...outerScopes];
    for (const entry of Array.isArray(flow.nodes) ? flow.nodes : []) {
      const node = resolveComponent(entry, scopes);
      const id = entry?.$component_ref ?? node?.id;
      if (!isPlainObject(node) || typeof id !== "string") continue;
      const itemId = `${prefix}${id}`;
      if (node.component_type === "InputMessageNode" && around.length > 1) out.push({ itemId, id, gate: node });
      for (const sub of embeddedFlows(node, itemId, scopes)) if (!around.includes(sub.flow)) readFlow(sub.flow, `${sub.path}/`, scopes, [...around, sub.flow]);
    }
  };
  readFlow(parsed, "", [], [parsed]);
  return out;
}

/** One made-up value of an input's declared type, in the shape a context message has where the type is an object. */
const messageValue = (type) => (type === "array" ? [] : type === "object" ? { slotId: "slot", resolutionMode: "override" } : "text");
const typesByTitle = (node) => new Map((Array.isArray(node?.inputs) ? node.inputs : []).filter(isPlainObject).map((i) => [i.title, i.type]));

/**
 * The object a declared message template sends; null when it is no such JSON.
 * An input a data edge of the flow feeds (`fed`) takes one made-up value of its
 * declared type; any other input is rendered empty by the loader, so it reads
 * as null here, and the run's predicate then takes the pause for an ordinary one.
 */
function declaredMessage(node, fed) {
  if (typeof node?.message !== "string") return null;
  const types = typesByTitle(node);
  const text = node.message.replace(/\{#[\s\S]*?#\}/g, "").replace(/\{\{\s*(\w+)\s*(?:\|\s*tojson\s*)?\}\}/g, (all, name) => (!types.has(name) ? all : fed.has(name) ? JSON.stringify(messageValue(types.get(name))) : "null"));
  try {
    const message = JSON.parse(text);
    return isPlainObject(message) ? message : null;
  } catch {
    return null;
  }
}

/**
 * The gates of a flow document, at any depth, whose pause the run reads as a
 * context ask (see A CONTEXT ASK above). Only the flows the document holds are
 * read (the compiler's NESTING_KEYS): a flow in a step's payload is data.
 */
export function contextAsks(product, parsed) {
  const messages = new Map();
  const walk = (value, scopes) => {
    if (Array.isArray(value)) return value.forEach((v) => walk(v, scopes));
    if (!isPlainObject(value)) return;
    const here = value.component_type === "Flow" ? [refsOf(value), ...scopes] : scopes;
    const at = (end) => resolveComponent(typeof end === "string" ? { $component_ref: end } : end, here);
    for (const edge of value.component_type === "Flow" && Array.isArray(value.control_flow_connections) ? value.control_flow_connections : []) {
      const gate = at(edge?.to_node);
      if (gate?.component_type !== "InputMessageNode") continue;
      const from = at(edge.from_node);
      // A gate that surfaces its own inputs sends them as the loader renders
      // them: an empty list, an empty object or an absent value as null. What
      // the flow feeds them is known only at run time, so such a gate is never
      // read as a context ask (fail closed: it counts).
      const surfaced = gate.metadata?.cinatra?.surfaceGateInputs === true;
      const fed = new Set(
        (Array.isArray(value.data_flow_connections) ? value.data_flow_connections : [])
          .filter((d) => isPlainObject(d) && at(d.destination_node) === from && typeof d.destination_input === "string" && at(d.source_node) !== undefined)
          .map((d) => d.destination_input),
      );
      const sent = !surfaced && from?.component_type === "OutputMessageNode" ? declaredMessage(from, fed) : null;
      messages.set(gate, [...(messages.get(gate) ?? []), sent]);
    }
    for (const key of product.NESTING_KEYS) walk(key === "$referenced_components" ? Object.values(refsOf(value)) : value[key], here);
  };
  walk(parsed, []);
  return new Set([...messages].filter(([, sent]) => sent.every((m) => m !== null && product.isContextSelectorInterruptPayload(m))).map(([gate]) => gate));
}

/** A gate that carries a review declaration core cannot read: the run would take it for an ordinary step. */
const reviewIsUnreadable = (product, gate) => gate.metadata?.cinatra?.artifactReview !== undefined && product.readArtifactReviewTargetsInput(gate) === undefined;

/**
 * The items of one compiled flow. `label` is `<package>: <flow file>`. Returns
 * `{ steps, startInputs, lifecycle, unreadableReviews, read }`: the item ids,
 * the ids of the lifecycle pauses left out, the gates whose review declaration
 * core cannot read, and the InputMessageNode objects read (P1 and P2).
 */
export async function flowItems(product, resolver, parsed, compiled, label) {
  const out = { steps: [], startInputs: [], lifecycle: [], unreadableReviews: [], read: new Set() };
  const asks = contextAsks(product, parsed);
  const refs = refsOf(parsed);
  const arrayIds = listedIds(parsed);

  // P1: the root gates, paired with their compiled steps in the compiler's order.
  const { reachable } = product.readFlowControlTopology(parsed);
  const order = [...reachable, ...arrayIds.filter((id) => !reachable.includes(id))];
  const gateIds = order.filter((id) => hasOwn(refs, id) && refs[id]?.component_type === "InputMessageNode");
  const steps = Array.isArray(compiled?.approvalPolicy?.steps) ? compiled.approvalPolicy.steps : [];
  const gateSteps = steps.filter((s) => s?.nodeType === "input_message" && typeof s.inputMessageField === "string");
  if (gateSteps.length !== gateIds.length) {
    throw new ScannerError(`${label}: the compiler gives ${gateSteps.length} gate step(s) for ${gateIds.length} root InputMessageNode(s); the check cannot pair them`);
  }
  const mayBeAbsent = await startInputsThatMayBeAbsent(product, parsed, compiled.inputSchema, packOf(label));
  for (const [i, id] of gateIds.entries()) {
    const s = gateSteps[i];
    out.read.add(refs[id]);
    if (reviewIsUnreadable(product, refs[id])) out.unreadableReviews.push(id);
    if ((typeof s.artifactReviewTargetsInput === "string" && s.artifactReviewTargetsInput.length > 0) || asks.has(refs[id])) {
      out.lifecycle.push(id);
      continue;
    }
    const plain = s.choice === undefined && s.xRenderer === product.fallbackRendererId;
    const ok = plain
      ? await plainStepYieldsSurface(product, resolver, s, refs[id], compiled.inputSchema, mayBeAbsent)
      : await yieldsCatalogueSurface(product, resolver, { schema: s.inputMessageSchema, xRenderer: s.xRenderer, field: s.inputMessageField, choice: s.choice });
    if (!ok) out.steps.push(id);
  }

  // P2: the gates of the flows the root flow's nodes embed, at any depth. The
  // run draws such a pause by the compiled ROOT step and a positional gate
  // index, never by the gate itself, so the check cannot reproduce what it
  // publishes: every such gate is an item (fail closed), unless the run reads
  // its pause as a context ask by the message it carries. A review declared on
  // it is not read by the run (only a root gate's is compiled), so it is no
  // lifecycle pause either.
  for (const { itemId, gate } of embeddedGates(parsed)) {
    out.read.add(gate);
    if (reviewIsUnreadable(product, gate)) out.unreadableReviews.push(itemId);
    if (asks.has(gate)) {
      out.lifecycle.push(itemId);
      continue;
    }
    out.steps.push(itemId);
  }

  // Start inputs: what setup asks for (execution.ts, `pendingFields` and the grouped opt-in).
  const props = isPlainObject(compiled?.inputSchema?.properties) ? compiled.inputSchema.properties : {};
  const required = Array.isArray(compiled?.inputSchema?.required) ? compiled.inputSchema.required.filter((f) => typeof f === "string") : [];
  const pending = required.filter((f) => !(isPlainObject(props[f]) && props[f]["x-hidden"]));
  const grouped = pending.length >= 2 && pending.some((f) => props[f]?.["x-renderer"] === product.groupedSetupRendererId);
  if (grouped) {
    const groupedProperties = Object.fromEntries(pending.map((f) => [f, props[f] ?? {}]));
    for (const [f, p] of Object.entries(props)) if (!required.includes(f) && !(isPlainObject(p) && p["x-hidden"])) groupedProperties[f] = p;
    const ok = await yieldsCatalogueSurface(product, resolver, { schema: { type: "object", properties: groupedProperties, required: pending }, xRenderer: product.groupedSetupRendererId, field: undefined, choice: undefined });
    if (!ok) out.startInputs.push(...pending);
  } else {
    for (const f of pending) {
      const p = isPlainObject(props[f]) ? props[f] : {};
      const ok = await yieldsCatalogueSurface(product, resolver, { schema: { ...p, "x-required": true }, xRenderer: typeof p["x-renderer"] === "string" ? p["x-renderer"] : product.fallbackRendererId, field: f, choice: undefined });
      if (!ok) out.startInputs.push(f);
    }
  }
  return out;
}

// Git reads only objects, as in the agent code gate.
const GIT_ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_NO_LAZY_FETCH: "1" };
function pinnedBlob(dir, sha, rel, label) {
  try {
    return execFileSync("git", ["--no-replace-objects", "-C", dir, "cat-file", "blob", `${sha}:${rel}`], { env: GIT_ENV, maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    throw new ScannerError(`cannot read ${label} at the pinned commit ${sha}: ${String(e?.stderr ?? e?.message ?? e).trim()}`);
  }
}

function requiredNames(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
    return new Set((lock?.packages ?? []).map((p) => p?.packageName));
  } catch (e) {
    throw new ScannerError(`cannot read ${REQUIRED_LOCK}: ${e?.message ?? e}`);
  }
}

/** Scan the pinned packs. Returns the items found, the packs read and not read, and counts. */
export async function scan(root, product) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const required = requiredNames(root);
  const packs = [];
  const notRead = [];
  for (const { name, sha } of pinnedPacks(root)) {
    if (!existsSync(join(root, "extensions", name.slice(1)))) {
      if (required.has(name)) throw new ScannerError(`the pack ${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { dir, rel } = packCheckout(root, name, sha);
    const entries = packFiles(dir, sha, rel);
    const byPath = new Map(entries.map((e) => [e.rel, e]));
    const pkg = readPinnedJson(dir, sha, byPath.get("package.json"), `${rel}/package.json`);
    packs.push({ name, sha, dir, rel, entries, pkg });
  }
  const resolver = translatorResolver(product, packs.map((p) => p.pkg));
  const found = { steps: [], startInputs: [] };
  const unreadableReviews = [];
  const counts = { packsRead: packs.length, flowsRead: 0, lifecyclePauses: 0, inputNodesNotRead: 0 };
  for (const { name, sha, dir, rel, entries } of packs) {
    for (const e of entries.filter((x) => FLOW_RE.test(x.rel)).sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
      const parsed = readPinnedJson(dir, sha, e, `${rel}/${e.rel}`);
      if (!isPlainObject(parsed) || parsed.component_type !== "Flow") continue;
      const label = `${name}: ${e.rel}`;
      const result = await product.compile({ packageName: name, oasSourcePath: join(dir, e.rel), oasSource: pinnedBlob(dir, sha, e.rel, `${rel}/${e.rel}`) });
      if (!result?.ok) throw new ScannerError(`${label} does not compile: ${String(result?.error ?? "no result").split("\n")[0]}`);
      const items = await flowItems(product, resolver, parsed, result.value, label);
      counts.flowsRead += 1;
      counts.lifecyclePauses += items.lifecycle.length;
      unreadableReviews.push(...items.unreadableReviews.map((id) => `${label} ${id}`));
      for (const node of allInputNodes(parsed)) if (!items.read.has(node)) counts.inputNodesNotRead += 1;
      for (const k of KINDS) found[k].push(...items[k].map((id) => `${label} ${id}`));
    }
  }
  for (const k of KINDS) found[k].sort();
  return { found, unreadableReviews, notRead: notRead.sort(), counts };
}

/** Parse the recorded list: `steps` and `startInputs`, each a sorted array of distinct strings. Throws otherwise. */
export function parseList(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw)) throw new Error("the list is not an object");
  const out = {};
  for (const k of KINDS) {
    const items = raw[k];
    if (!Array.isArray(items) || items.some((i) => typeof i !== "string")) throw new Error(`the list has no array of strings "${k}"`);
    if (new Set(items).size !== items.length) throw new Error(`the list "${k}" names an item twice`);
    if (items.some((i, n) => n > 0 && items[n - 1] > i)) throw new Error(`the list "${k}" is not sorted`);
    out[k] = [...items];
  }
  return out;
}

const packOf = (item) => item.slice(0, item.indexOf(": "));

/** Per kind: items found that the list does not hold (`fresh`), and listed items of a read pack that are gone (`stale`). */
export function diffWithList(found, list, notRead = []) {
  const skip = new Set(notRead);
  const out = {};
  for (const k of KINDS) {
    const has = new Set(list[k]);
    const now = new Set(found[k]);
    out[k] = {
      fresh: found[k].filter((i) => !has.has(i)),
      stale: list[k].filter((i) => !now.has(i) && !skip.has(packOf(i))),
    };
  }
  return out;
}

/** Growth of the head list against the base list: an item the base does not hold. */
export function listGrowth(base, head) {
  const lines = [];
  for (const k of KINDS) {
    const was = new Set(base?.[k] ?? []);
    for (const i of head[k]) if (!was.has(i)) lines.push(`[${k}] ${i} (the base does not hold it)`);
  }
  return lines;
}

const RULE = "an agent asks a person through a declared step that core draws as a surface of catalogue components";

/**
 * Run the check. `product` defaults to the product's own functions. Returns
 * `{ ok, lines, counts, found, notRead }`; never throws for a finding.
 */
export async function runCheck({ repoRoot = REPO_ROOT, env = process.env, product } = {}) {
  const lines = [];
  let list;
  let scanned;
  try {
    list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${LIST_REL} is not a readable list: ${e?.message ?? e}`], counts: null };
  }
  try {
    scanned = await scan(repoRoot, product ?? (await loadProduct()));
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { found, unreadableReviews, notRead, counts } = scanned;
  let ok = true;
  if (unreadableReviews.length) {
    ok = false;
    lines.push(`${TAG} FAIL — steps that declare an artifact review core cannot read, so a step's form would stand where core's review card belongs (cinatra#5941). Name the input that carries the review targets in metadata.cinatra.artifactReview.targetsInput:`, ...unreadableReviews.map((i) => `  ! ${i}`));
  }

  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: list, parse: parseList, grown: listGrowth, repoRoot, env });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => {
      const read = readFileAtBase(repoRoot, guard.ref, path);
      return !read.ok && read.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(LIST_REL)) {
      guardOk = true;
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${LIST_REL} (the change that introduces the check); the list is not compared on this run.`);
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);
  ok &&= guardOk;

  const diff = diffWithList(found, list, notRead);
  for (const k of KINDS) {
    if (diff[k].fresh.length) lines.push(`${TAG} FAIL — [${k}] inputs that are no surface of catalogue components and that the list does not hold (${RULE}):`, ...diff[k].fresh.map((i) => `  + ${i}`));
    if (diff[k].stale.length) lines.push(`${TAG} FAIL — [${k}] recorded items that are gone (remove them from ${LIST_REL}):`, ...diff[k].stale.map((i) => `  - ${i}`));
    ok &&= diff[k].fresh.length + diff[k].stale.length === 0;
  }
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; their recorded items are not judged.`);
  const summary = `${counts.packsRead} pack(s) read, ${counts.flowsRead} flow(s) compiled; ${found.steps.length} input step(s) and ${found.startInputs.length} start input(s) are no surface of catalogue components; ${counts.lifecyclePauses} lifecycle pause(s) left out; ${counts.inputNodesNotRead} input step(s) in positions this stage does not read.`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, counts: { ...counts, steps: found.steps.length, startInputs: found.startInputs.length }, found, notRead };
}
