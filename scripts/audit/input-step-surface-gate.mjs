/**
 * Input step surface check (cinatra#5850, first stage; epic cinatra#5056).
 *
 * THE RULE. When an agent needs input from a person, it asks through a declared
 * step that core draws as a surface of catalogue components (A2UI). Today only
 * a declared choice (`metadata.cinatra.choice` on a gate of the root flow) is
 * drawn that way; a plain human-input step and every required start input are
 * drawn by core's generic schema form. This check lists every such input over
 * the pinned extensions. It fails on main, so it starts with a RECORDED LIST
 * that may only shrink: `scripts/audit/input-step-surface-gate.recorded.json`.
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
 *      choice (a2ui-adapter.ts, the `if (choice)` branch). A start input passes
 *      what setup passes (packages/agents/src/execution.ts, the per-field and
 *      the grouped setup interrupt).
 *      THE ADAPTER IS BUILT AS THE RUN BUILDS THE ONE THAT PUBLISHES THE PAUSE.
 *      The run's mid-run adapter (execution.ts, the gate of a flow) takes the
 *      host's reader of a gate's form, `readSchemaFieldGateForm`
 *      (packages/agents/src/hitl-gate-submit.ts); setup's two adapters take
 *      none. The check imports that same function (no copy of its rule) and
 *      gives it to the adapter for a step of a flow; for a start input it gives
 *      none. So a plain input step whose generic form asks exactly short text,
 *      long text or yes/no fields (and no number, enum, default, bound or other
 *      key, no renderer of its own) is published as a form surface and is no
 *      item, and a start input is still one (a setup question gets no form: the
 *      reader refuses a setup gate's id, and setup's adapters have none).
 *      Whether the run panel DRAWS the surface the run publishes is the mount of
 *      cinatra#5649, not this check: the issue's test is the compiler's result.
 *      THE RULE OF THE CHECK: it says "compiles" only where the run publishes. A
 *      value the check cannot know is read on the side that publishes NOTHING (the
 *      item stays an item). Every value the run passes to `onInterrupt` for a gate
 *      (execution.ts, `buildArtifact` and `emitInterrupt`), and where the check
 *      gets it:
 *        - `schema`: the run takes the resolved step's `schema ?? inputMessageSchema`
 *          (`wayflowSchema`), cuts the host's list of withheld keys
 *          (`withoutGateKeysList`) and enriches it with per-user data
 *          (`enrichSchemaWithResolvedData`). The check takes the compiled step's
 *          same two fields, and calls the product's own two functions. The
 *          enrichment depends on whether the run's user has sender aliases: the
 *          check cannot know it and calls the function with a user who HAS them,
 *          the reading that publishes nothing (an allowlisted sender field, or a
 *          field with an `x-data-source` of sender aliases, gets an `enum`, which
 *          the form reader refuses). The host's own list of withheld keys is
 *          added to the schema after that and does not change the reader's answer.
 *        - `xRenderer`: the step's string `xRenderer`, else the generic schema
 *          form's renderer (`wayflowXRenderer`); the compiler always gives a root
 *          gate a string.
 *        - `values`: run inputs (minus the gate's own keys), the gate's message
 *          values, the preceding message's JSON and two reserved keys
 *          (`enrichedValues`). The check passes none. A field a declared source
 *          can fill (named like a start input of the flow, like a declared input
 *          of the gate, or `output` or `stepNumber`) stays an item. What it
 *          cannot read from the flow: the JSON a preceding model or tool message
 *          carries at run time; a value of the wrong kind there makes the run
 *          publish nothing for that run, which a declaration cannot show.
 *        - `reviewTaskId`: the run's `wayflow-<task id>` (a gate) or `setup-<run
 *          id>` (setup); the reader only tells a setup id from another.
 *        - `fieldName`: none for a gate (the adapter ignores it); setup's names it.
 *        - `choice`: the compiled declaration; its rows are in the gate's message
 *          at run time, so a choice is read three times (see below).
 *      The mid-run translator resolver is built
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
 * Everything else that pauses for a person is an input: a plain gate, a gate
 * with its own renderer, a gate that reviews the agent's own output without
 * declaring an artifact review, and a context selection gate. Context
 * selection is a lifecycle screen of the host by decision (the Context step,
 * drawn by core, planned and not built); today the flow AUTHORS the pause: a
 * gate that names the pack's own `...:context-selector` renderer and a node
 * before it that sends the payload, and the run tells a context ask only by
 * the payload's shape (`isContextSelectorInterruptPayload`,
 * orchestrator-gate-predicate.ts). A package can write all of that, so no
 * fact of the declaration says "the host raised this", and these gates stay
 * items until the Context step is in core and the author-placed subflows are
 * removed.
 *
 * POSITIONS READ:
 *   - P1, a root gate: an InputMessageNode the root flow lists in its own
 *     `nodes`, as the compiler compiles it (paired with its compiled step in the
 *     compiler's step order: the nodes reachable from the start node in
 *     breadth-first order, `readFlowControlTopology`, then the other listed
 *     nodes in list order). Item `<package>: <flow file> <node id>`.
 *   - P2, a gate of an embedded child flow: an InputMessageNode listed in the
 *     `nodes` of the Flow that a FlowNode of the root flow's own `nodes` names
 *     as its `subflow` (by `$component_ref` into the root's
 *     `$referenced_components`, or inline). The child's references resolve in
 *     the child's own `$referenced_components` first, then in the root's. The
 *     compiler admits no choice on such a gate (CHOICE_GATE_NOT_IN_ROOT_FLOW),
 *     and it copies nothing of the gate into the parent's FlowNode step (no
 *     schema; the renderer the parent names or the child agent's own), so the
 *     run has no schema for it from the compiler and takes the pause's pending
 *     approval, a value of the running flow. The check cannot make the run's
 *     call, so such a gate is ALWAYS an item (the reading that publishes
 *     nothing), until the compiler resolves a child gate's own step. Item
 *     `<package>: <flow file> <FlowNode id>/<node id>`.
 *   - Start inputs: each input of the compiled `inputSchema` that `required`
 *     names and whose property is not `x-hidden` (the filter of setup's
 *     `pendingFields`, execution.ts). Item `<package>: <flow file> <input name>`.
 *     With two or more such inputs and one of them on the grouped setup form
 *     renderer, setup asks them in one grouped form, and the check calls the
 *     adapter once for all of them as setup does.
 * NOT READ (next stage): an InputMessageNode in a Flow embedded below P2 (a
 * FlowNode inside a child flow), in the branches of a MapNode or a
 * ParallelFlowNode, in a tool flow, or one that no listed node names. Their
 * number is reported on every run. Also not read: a value the run's message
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
 * STATED LIMITS. The adapter is called with empty run values; a surface that
 * appears only for a value the run supplies is not seen (a yes/no field's form
 * needs its value given, so a step with one stays an item). The sibling
 * `package.json` the compiler reads is the pack's checkout on disk (in CI a
 * depth-1 checkout at the pinned commit). The schema enrichment setup applies
 * to a start input before it asks (`enrichSchemaWithResolvedData`) is not
 * applied: it adds values to a field, and setup's adapters publish no form
 * either way. The enrichment of a gate's schema IS applied, as above.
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
  const [compiler, binding, ids, adapter, messages, reader, gateForm, enricher, gateKeys] = await Promise.all([
    import("../../packages/agents/src/oas-compiler.ts"),
    import("../../packages/agents/src/artifact-binding.ts"),
    import("../../packages/agents/src/agent-builder-ids.ts"),
    import("../../packages/agent-ui-protocol/src/a2ui-adapter.ts"),
    import("../../packages/agent-ui-protocol/src/a2ui-messages.ts"),
    import("../../packages/agent-ui-protocol/src/a2ui-surface-reader.ts"),
    // The run's own reader of a gate's form (execution.ts imports it from this same file).
    import("../../packages/agents/src/hitl-gate-submit.ts"),
    // The two steps the run applies to a gate's schema before it calls the adapter (execution.ts, `buildArtifact`).
    import("../../packages/agent-ui-protocol/src/schema-enricher.ts"),
    import("../../packages/agents/src/gate-keys-not-from-run-inputs.ts"),
  ]);
  return {
    readSchemaFieldGateForm: gateForm.readSchemaFieldGateForm,
    enrichSchemaWithResolvedData: enricher.enrichSchemaWithResolvedData,
    withoutGateKeysList: gateKeys.withoutGateKeysList,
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
  };
}

const RUN_ID = "input-step-surface-check";
// The worst case of the run's user for the enrichment: they have sender aliases (see `yieldsCatalogueSurface`).
const USER_WITH_SENDER_ALIASES = Object.freeze({
  userId: "check-user",
  resolveEmailSendProviders: () => [{ listFromAddresses: async () => [{ email: "alias@example.invalid" }] }],
});
// Reserved keys the run sets on a gate's values itself (execution.ts, `RESERVED_ENRICHED_KEYS`).
const RESERVED_VALUE_KEYS = Object.freeze(["output", "stepNumber"]);
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * True when the adapter, called as the run calls it, publishes a surface the
 * surface reader accepts. `choice` is the compiled declaration or undefined.
 * `gateForm` is true for a step of a flow (the run's mid-run adapter is built
 * with the form reader, execution.ts) and false for a start input (setup's two
 * adapters are built without it): the adapter is built the way the run builds
 * the one that publishes that pause.
 */
export async function yieldsCatalogueSurface(product, resolver, { schema, xRenderer, field, choice, gateForm = false }) {
  const rowsVariants = choice
    ? [null, [], Array.from({ length: Math.max(1, choice.minSelected) }, (_, i) => ({ id: `row-${i + 1}`, title: `Row ${i + 1}` }))]
    : [undefined];
  // A step of a flow: the schema is the one the run hands the adapter, after the two steps the run applies
  // (execution.ts, `buildArtifact`): the host's list of withheld keys is cut off, then the schema is enriched
  // with per-user data by the product's own `enrichSchemaWithResolvedData`. What the enrichment adds depends on
  // the run's user (whether they have sender aliases): the check cannot know it, so it takes the reading
  // that publishes nothing, a user who HAS aliases (every allowlisted sender field then gets an enum, which the
  // form reader refuses).
  const gateSchema = gateForm
    ? await product.enrichSchemaWithResolvedData(product.withoutGateKeysList(schema ?? { type: "object" }), USER_WITH_SENDER_ALIASES)
    : (schema ?? { type: "object" });
  for (const [n, rows] of rowsVariants.entries()) {
    // The run's ids: a gate's `wayflow-<task id>`, and setup's `setup-<run id>` (execution.ts).
    const reviewTaskId = gateForm ? `wayflow-check-${n}` : `setup-${RUN_ID}`;
    const published = [];
    const adapter = new product.A2UiAdapter(RUN_ID, RUN_ID, async (m) => void published.push(m), resolver, gateForm ? product.readSchemaFieldGateForm : undefined);
    // The run's mid-run call names no field (the fifth argument is undefined, also for a choice); setup's names it.
    adapter.onInterrupt(gateSchema, xRenderer, {}, reviewTaskId, gateForm ? undefined : field, choice ? { declaration: choice, rows } : undefined);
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

/**
 * The items of one compiled flow. `label` is `<package>: <flow file>`. Returns
 * `{ steps, startInputs, lifecycle, read }`: the item ids, the ids of the
 * lifecycle pauses left out, and the InputMessageNode objects read (P1 and P2).
 */
export async function flowItems(product, resolver, parsed, compiled, label) {
  const out = { steps: [], startInputs: [], lifecycle: [], read: new Set() };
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
  for (const [i, id] of gateIds.entries()) {
    const s = gateSteps[i];
    out.read.add(refs[id]);
    if (typeof s.artifactReviewTargetsInput === "string" && s.artifactReviewTargetsInput.length > 0) {
      out.lifecycle.push(id);
      continue;
    }
    // The renderer and the schema as the run takes them from the step (execution.ts, `wayflowXRenderer` and
    // `wayflowSchema`): a step that names no renderer is drawn by the generic schema form's.
    const xRenderer = typeof s.xRenderer === "string" ? s.xRenderer : product.fallbackRendererId;
    const schema = s.schema ?? s.inputMessageSchema;
    // The values the run puts on a gate's fields come from run inputs, the gate's own declared inputs and two
    // reserved keys (execution.ts, `enrichedValues`); a value that is not text on a text field, or not given
    // on a yes/no field, gives no form. The check calls the adapter with no values, so a field a run value can
    // reach stays an item (the reading that publishes nothing): a field named like a start input of the flow,
    // like a declared input of the gate, or like a reserved key.
    const fieldNames = isPlainObject(schema?.properties) ? Object.keys(schema.properties) : [];
    const reachable = new Set([
      ...(isPlainObject(compiled?.inputSchema?.properties) ? Object.keys(compiled.inputSchema.properties) : []),
      ...(Array.isArray(refs[id]?.inputs) ? refs[id].inputs.map((i) => i?.title) : []),
      ...RESERVED_VALUE_KEYS,
    ]);
    if (fieldNames.some((f) => reachable.has(f))) {
      out.steps.push(id);
      continue;
    }
    const ok = await yieldsCatalogueSurface(product, resolver, { schema, xRenderer, field: s.inputMessageField, choice: s.choice, gateForm: true });
    if (!ok) out.steps.push(id);
  }

  // P2: the gates of a Flow that a root FlowNode embeds as its subflow.
  for (const flowNodeId of arrayIds) {
    const node = hasOwn(refs, flowNodeId) ? refs[flowNodeId] : undefined;
    if (node?.component_type !== "FlowNode") continue;
    const sub = isPlainObject(node.subflow) && typeof node.subflow.$component_ref === "string" ? refs[node.subflow.$component_ref] : node.subflow;
    if (!isPlainObject(sub) || sub.component_type !== "Flow") continue;
    const subRefs = refsOf(sub);
    for (const id of listedIds(sub)) {
      const gate = hasOwn(subRefs, id) ? subRefs[id] : hasOwn(refs, id) ? refs[id] : undefined;
      if (gate?.component_type !== "InputMessageNode") continue;
      out.read.add(gate);
      const itemId = `${flowNodeId}/${id}`;
      if (product.readArtifactReviewTargetsInput(gate) !== undefined) {
        out.lifecycle.push(itemId);
        continue;
      }
      // A gate of an embedded child flow is an item. The compiler turns the parent FlowNode into ONE step and
      // copies nothing of the child gate into it (oas-compiler.ts, the FlowNode arm: no `schema`, no
      // `inputMessageSchema`, the renderer the parent names or the child agent's own), so the run resolves the
      // gate's schema to nothing and takes the pause's pending approval instead (execution.ts,
      // `wayflowSchema ?? interruptPayload`), a value of the running flow the check cannot know. The one call
      // the check could make for such a gate would use values the run does not have, so it makes none: the
      // item stays until the compiler resolves a child gate's own step.
      out.steps.push(itemId);
    }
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
      for (const node of allInputNodes(parsed)) if (!items.read.has(node)) counts.inputNodesNotRead += 1;
      for (const k of KINDS) found[k].push(...items[k].map((id) => `${label} ${id}`));
    }
  }
  for (const k of KINDS) found[k].sort();
  return { found, notRead: notRead.sort(), counts };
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
  const { found, notRead, counts } = scanned;
  let ok = true;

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
