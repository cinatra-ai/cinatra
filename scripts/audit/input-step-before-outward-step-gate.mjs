/**
 * Input step before an outward step check (cinatra#6424, second stage; epic cinatra#5056).
 *
 * THE RULE. The person's decision to publish or send is taken on core's one publish
 * card. A flow's own input step may not stand in front of an outward step in place of
 * that card: an input step whose answer decides whether the next outward step runs is
 * a second implementation of the publish decision, also when the outward step declares
 * `metadata.cinatra.publishes: true` and the card follows (the person is then asked
 * the same question twice). An input step that asks for a VALUE the work takes (an
 * address, a sender, a text) is fine: the flow may refuse a bad value before the card.
 *
 * THE ONE EXCEPTION (cinatra#6472): an outward step that files a drafted agent's proposal after a person's answer. It is
 * a passthrough step that calls `agent_creation_request_propose`, declares `metadata.cinatra.filesAfterAnswer` (read by
 * the run's own reader `readFilingAnswer`) and no `publishes: true`. The input step whose own form offers the declared
 * value in the declared field may decide in front of it: no card follows, and the host itself holds the decision. It
 * stored the digest of the draft when the run paused, and files only that draft, only after a person gave that answer, and once. Every
 * other input step in front of the same outward step is judged as before, and so is finding 3 below.
 *
 * WHAT IT READS (the stated scope of this stage).
 *   - The pinned packs, as the outward tool publishing step check reads them
 *     (`forEachPinnedAgentFlow`, outward-tool-publishing-step-gate.mjs): both extension
 *     locks and `cinatra.devExtensions`, each pack at its pinned commit; the
 *     `cinatra/oas.json` of each pack whose pinned `package.json` says `cinatra.kind`
 *     "agent". No word list, no per-extension data and no extension name in core.
 *   - In it, the root flow and each flow its listed nodes embed at any depth (`subflow`,
 *     each of `subflows`, a PluginCatchExceptionNode's `flow`), each judged on its own
 *     `nodes`, `control_flow_connections` and `data_flow_connections`.
 *   - AN OUTWARD STEP is a listed node that declares `metadata.cinatra.publishes: true`
 *     on an action kind (ApiNode, AgentNode, FlowNode, ParallelFlowNode), or an ApiNode
 *     that names a tool of core's outward set (`readOutwardSet`, `namedTools`), or a node
 *     that embeds a flow holding one of these. A step that names a tool a CONNECTOR
 *     states as outward must declare `publishes: true` already (the connector stage of
 *     cinatra#6422), so it is read by its declaration.
 *   - AN INPUT STEP is a listed InputMessageNode. One that declares a readable artifact
 *     review (`readArtifactReviewTargetsInput`) is core's review card and is not judged.
 *   - "IN FRONT OF": a control path leads from the input step to the outward step and
 *     passes no other outward step.
 *   - WHERE THE ANSWER GOES: along the data edges from the input step's outputs, through
 *     the nodes that only reshape a value (PluginTemplateNode, PluginExtractNode,
 *     PluginRegexNode). A step that works (any other node that is no start, end, branch,
 *     message or input step) takes the answer; the answer is not followed through it.
 *
 * AN INPUT STEP IS A FINDING when one of these holds for an outward step it stands in
 * front of:
 *   1. IT DECIDES AND IS NO VALUE. The answer feeds a BranchingNode on the way, one of
 *      whose branches leads to the outward step while another does not (a way back
 *      through the input step itself does not count), and the answer is taken neither
 *      by the outward step nor by a step that works on the way to it.
 *   2. ITS OWN OPTIONS DECIDE. As in 1, and the branch is keyed by the options the input
 *      step itself declares (an `enum` of a property of its form, read in the two places
 *      the compiler reads it: `metadata.cinatra.inputMessageSchema`, else
 *      `inputs[0].schema`; see `readInputSchema`): one option leads to the outward step
 *      and another does not. This holds also when the
 *      form asks for a value beside it that the outward step takes.
 *   3. IT ONLY HOLDS THE RUN. No step that works and no branch takes the answer, so the
 *      step does nothing but hold the outward step until the person goes on.
 *
 * STATED LIMITS (this stage). Each is a note for the next stage.
 *   - THE EXCEPTION reads the form's field (an `enum` or a `oneOf` of `const` values) and the
 *     declaration. Which answer the branch lets through is not read: the host refuses a filing
 *     after any other answer. A filing step inside an embedded flow counts only against the
 *     input steps of that flow.
 *   - An input step inside an embedded flow in front of an outward step of the flow
 *     around it is not judged against that step.
 *   - An answer that a model or tool step reads on the way counts as that step's input,
 *     also when that step only interprets a yes or a no.
 *   - A reshaping node is read as a whole: when it hands the outward step a value beside
 *     the verdict, the answer counts as taken. So a yes or no field (a boolean, or
 *     options whose words the flow maps to others before the branch) on a form that also
 *     asks for a value the outward step takes is not seen.
 *   - A step's wording is never read. The rows of a declared choice come from the run
 *     and are not read.
 *   - An outward step that the check does not know as one (it declares no
 *     `publishes: true` and names no tool list) is not seen: the step tools check and
 *     the checks of cinatra#6422 and cinatra#6423 close that. Flow files other than
 *     `cinatra/oas.json` and a child agent's own flow (judged in its own pack) are not
 *     read.
 *   - Deliberate disguise is outside the rule (an answer wired into a step that does not
 *     use it).
 *
 * AN ABSENT PACK. A pack pinned only for development that is not checked out is named on
 * the run and its recorded items are not judged; a pack of the required lock that is not
 * checked out is a scanner error.
 *
 * THE LIST. `scripts/audit/input-step-before-outward-step-gate.recorded.json`: the
 * findings at the pins when the check landed, each `{ item, issue }`, sorted by item. An
 * item is `<package>: cinatra/oas.json <input step> before <outward step>`; a step of an
 * embedded flow is named by the ids on the way down, joined by "/". A finding the list
 * does not hold fails; a listed item that is gone fails (remove it); an entry without an
 * issue fails. On a pull request's run the list is compared with the base's copy through
 * the floor base guard (own variable INPUT_STEP_BEFORE_OUTWARD_STEP_BASE). It may only
 * shrink.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test of record
 * scripts/audit/__tests__/input-step-before-outward-step-gate.test.mjs. Rules and the
 * list: scripts/audit/extension-coupling-gates.md.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { ScannerError } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { FLOW_REL, forEachPinnedAgentFlow, listGrowth, loadProduct as loadStepReaders, parseList, readOutwardSet } from "./outward-tool-publishing-step-gate.mjs";
import { namedTools } from "./step-tools-provided-gate.mjs";

export const GATE = "input-step-before-outward-step";
export const ISSUE = "cinatra#6424";
export const GATE_REL = "scripts/audit/input-step-before-outward-step-gate.mjs";
export const LIST_REL = "scripts/audit/input-step-before-outward-step-gate.recorded.json";
export const BASE_VAR = "INPUT_STEP_BEFORE_OUTWARD_STEP_BASE";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TAG = `[${GATE}]`;

/** The node kinds that can be the publishing action (the run's set, validate-oas-runtime-invariants.ts). */
const ACTION_KINDS = new Set(["ApiNode", "AgentNode", "FlowNode", "ParallelFlowNode"]);
/** The node kinds that only reshape a value. */
const RESHAPING_KINDS = new Set(["PluginTemplateNode", "PluginExtractNode", "PluginRegexNode"]);
/** The node kinds that take no value for work. */
const IDLE_KINDS = new Set(["StartNode", "EndNode", "BranchingNode", "InputMessageNode", "OutputMessageNode", ...RESHAPING_KINDS]);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const listOf = (v) => (Array.isArray(v) ? v : []);
const refsOf = (flow) => (isPlainObject(flow.$referenced_components) ? flow.$referenced_components : {});
const works = (node) => isPlainObject(node) && !IDLE_KINDS.has(node.component_type);

/** The run's own readers. Loaded where the TypeScript sources load (vitest). */
export async function loadProduct() {
  const [readers, binding] = await Promise.all([loadStepReaders(), import("../../packages/agents/src/artifact-binding.ts")]);
  return { ...readers, readArtifactReviewTargetsInput: binding.readArtifactReviewTargetsInput };
}

/** The component `value` is, or the one its reference names in the nearest of `scopes`. */
function resolve(value, scopes) {
  const ref = typeof value === "string" ? value : isPlainObject(value) ? value.$component_ref : undefined;
  if (typeof ref !== "string") return value;
  return scopes.find((s) => hasOwn(s, ref))?.[ref];
}

/** The id an edge's end or a `nodes` entry names. */
const idOf = (value) => (typeof value === "string" ? value : (value?.$component_ref ?? value?.id));

/** The Flows a node embeds, each with the path part that names it. */
function embeddedFlows(node, scopes) {
  const named = [["", node.subflow], ...listOf(node.subflows).map((s, n) => [`[${n}]`, s])];
  if (node.component_type === "PluginCatchExceptionNode") named.push(["", node.flow]);
  return named.map(([part, value]) => ({ part, flow: resolve(value, scopes) })).filter(({ flow }) => isPlainObject(flow) && flow.component_type === "Flow");
}

/** Whether `node` is an outward step, or embeds a flow that holds one. */
function isOutward(node, scopes, outwardIds, around = []) {
  if (!isPlainObject(node)) return false;
  if (ACTION_KINDS.has(node.component_type) && node.metadata?.cinatra?.publishes === true) return true;
  if (node.component_type === "ApiNode" && outwardIds.has(node.id)) return true;
  return embeddedFlows(node, scopes).some(({ flow }) => {
    if (around.includes(flow)) return false;
    const inner = [refsOf(flow), ...scopes];
    return listOf(flow.nodes).some((n) => isOutward(resolve(n, inner), inner, outwardIds, [...around, flow]));
  });
}

/** Every node reached from `starts` (themselves included) over `next`, not entering a node of `closed`; a node of `stops` is reached and not left. */
function reach(starts, next, closed, stops = new Set()) {
  const seen = new Set();
  const stack = [...starts];
  while (stack.length > 0) {
    const id = stack.pop();
    if (seen.has(id) || closed.has(id)) continue;
    seen.add(id);
    if (!stops.has(id)) stack.push(...(next.get(id) ?? []).map((e) => e.to));
  }
  return seen;
}

/**
 * The form an input step declares, read as the compiler reads it (the InputMessageNode
 * branch of `compileOasAgentJson`, packages/agents/src/oas-compiler.ts): the step's
 * `metadata.cinatra.inputMessageSchema`, else the `schema` of its first declared input
 * (`inputs[0].schema`); a form with no key stands for `{ type: "object" }`. The first
 * position wins whenever it is present, also when it is empty (the second is then not
 * read). The test of this check compiles each form with the real compiler and holds the
 * two readings to the same answer.
 */
export function readInputSchema(node) {
  const declared = node.metadata?.cinatra?.inputMessageSchema ?? node.inputs?.[0]?.schema;
  return declared && Object.keys(declared).length > 0 ? declared : { type: "object" };
}

/** The sets of options an input step declares: the `enum` of each property of its form (`readInputSchema`). */
function declaredOptions(node) {
  const properties = readInputSchema(node).properties;
  return Object.values(isPlainObject(properties) ? properties : {})
    .map((p) => p?.enum)
    .filter((e) => Array.isArray(e) && e.length > 1)
    .map((e) => e.map(String));
}

/** Whether `step` files after a person's answer that the form of the input step `node` offers (cinatra#6472). */
function asksForFiling(product, node, step) {
  const answer = step?.metadata?.cinatra?.publishes === true ? null : product.readFilingAnswer(step);
  const properties = readInputSchema(node).properties;
  if (answer === null || !isPlainObject(properties) || !hasOwn(properties, answer.field)) return false;
  const field = properties[answer.field];
  return listOf(field?.enum).includes(answer.value) || listOf(field?.oneOf).some((o) => o?.const === answer.value);
}

/**
 * Judge one flow's own graph. Returns `[{ input, outward, why }]`, one entry per
 * finding, by the node ids of the flow. `label` names the flow in a scanner error.
 */
export function judgeFlow(product, flow, outerScopes, outwardIds, label) {
  const scopes = [refsOf(flow), ...outerScopes];
  const nodes = new Map();
  for (const entry of listOf(flow.nodes)) {
    const node = resolve(entry, scopes);
    if (isPlainObject(node) && typeof idOf(entry) === "string") nodes.set(idOf(entry), node);
  }
  const inputs = [...nodes].filter(([, n]) => n.component_type === "InputMessageNode" && product.readArtifactReviewTargetsInput(n) === undefined);
  const outward = new Set([...nodes].filter(([, n]) => isOutward(n, scopes, outwardIds)).map(([id]) => id));
  if (inputs.length === 0 || outward.size === 0) return [];
  if (!Array.isArray(flow.data_flow_connections)) {
    throw new ScannerError(`${label} holds an input step and an outward step and writes no data_flow_connections list; the check cannot read where the answer goes`);
  }
  const next = new Map();
  for (const value of listOf(flow.control_flow_connections)) {
    const e = resolve(value, scopes);
    const from = idOf(e?.from_node);
    next.set(from, [...(next.get(from) ?? []), { to: idOf(e?.to_node), branch: e?.from_branch ?? "next" }]);
  }
  const takers = new Map();
  for (const value of flow.data_flow_connections) {
    const e = resolve(value, scopes);
    const from = idOf(e?.source_node);
    takers.set(from, [...(takers.get(from) ?? []), idOf(e?.destination_node)]);
  }

  const out = [];
  for (const [input, node] of inputs) {
    // Every node the answer reaches; it is followed through the reshaping nodes only.
    const taking = new Set();
    const stack = [...(takers.get(input) ?? [])];
    while (stack.length > 0) {
      const id = stack.pop();
      if (taking.has(id)) continue;
      taking.add(id);
      if (RESHAPING_KINDS.has(nodes.get(id)?.component_type)) stack.push(...(takers.get(id) ?? []));
    }
    const self = new Set([input]);
    const starts = (next.get(input) ?? []).map((e) => e.to);
    const ahead = reach(starts, next, self, outward);
    for (const step of [...ahead].filter((id) => outward.has(id)).sort()) {
      const leads = (id) => reach([id], next, self).has(step);
      const taken = [...taking].some((id) => id === step || (works(nodes.get(id)) && ahead.has(id) && !outward.has(id) && leads(id)));
      const why = (() => {
        for (const id of asksForFiling(product, node, nodes.get(step)) ? [] : ahead) {
          const branch = nodes.get(id);
          if (branch?.component_type !== "BranchingNode" || !taking.has(id)) continue;
          const ways = next.get(id) ?? [];
          if (!ways.some((e) => leads(e.to)) || ways.every((e) => leads(e.to))) continue;
          if (!taken) return `its answer decides at ${id} whether the outward step runs, and no step on the way takes it as a value`;
          const mapping = isPlainObject(branch.mapping) ? branch.mapping : {};
          const leadsBy = (option) => ways.some((e) => e.branch === (hasOwn(mapping, option) ? mapping[option] : "default") && leads(e.to));
          for (const options of declaredOptions(node)) {
            if (options.some((o) => hasOwn(mapping, o)) && options.some(leadsBy) && !options.every(leadsBy)) {
              return `its own options (${options.join(", ")}) decide at ${id} whether the outward step runs`;
            }
          }
        }
        if (![...taking].some((id) => works(nodes.get(id)) || nodes.get(id)?.component_type === "BranchingNode")) {
          return "no step and no branch takes its answer, so it only holds the outward step until the person goes on";
        }
        return null;
      })();
      if (why !== null) out.push({ input, outward: step, why });
    }
  }
  return out;
}

/** Judge an agent's flow document: the root flow and every flow its listed nodes embed. */
export function judgeDocument(product, document, outwardNames, label) {
  const outwardIds = new Set(namedTools(product, document).tools.filter((t) => outwardNames.has(t.tool)).map((t) => t.stepId));
  const out = [];
  const read = (flow, prefix, outerScopes, around) => {
    for (const f of judgeFlow(product, flow, outerScopes, outwardIds, `${label} ${prefix || "(root flow)"}`)) {
      out.push({ item: `${label} ${prefix}${f.input} before ${prefix}${f.outward}`, why: f.why });
    }
    const scopes = [refsOf(flow), ...outerScopes];
    for (const entry of listOf(flow.nodes)) {
      const node = resolve(entry, scopes);
      if (!isPlainObject(node)) continue;
      for (const sub of embeddedFlows(node, scopes)) if (!around.includes(sub.flow)) read(sub.flow, `${prefix}${idOf(entry)}${sub.part}/`, scopes, [...around, sub.flow]);
    }
  };
  if (isPlainObject(document)) read(document, "", [], [document]);
  return out;
}

/** Scan the pinned packs. Returns `{ found, notRead, counts }`; `found` maps each item to its reason. */
export function scan(root, product) {
  const outwardNames = readOutwardSet(root);
  const found = new Map();
  let inputSteps = 0;
  const { notRead, counts } = forEachPinnedAgentFlow(root, (name, flow) => {
    product.forEachRunStep(flow, ({ node }) => {
      if (node.component_type === "InputMessageNode") inputSteps += 1;
    });
    for (const f of judgeDocument(product, flow, outwardNames, `${name}: ${FLOW_REL}`)) found.set(f.item, f.why);
  });
  return { found, notRead, counts: { ...counts, inputSteps } };
}

const packOf = (item) => item.slice(0, item.indexOf(": "));

/** Run the check. Returns `{ ok, lines, counts, found, notRead }`; never throws for a finding. */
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
    scanned = scan(repoRoot, product ?? (await loadProduct()));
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

  const listed = new Set(list.items);
  const skip = new Set(notRead);
  const fresh = [...found.keys()].sort().filter((i) => !listed.has(i));
  const stale = list.items.filter((i) => !found.has(i) && !skip.has(packOf(i)));
  if (fresh.length) {
    lines.push(`${TAG} FAIL — a pinned agent's own input step stands in front of an outward step in place of core's publish card (the card is the one place where a person decides to publish or send; remove the input step and declare metadata.cinatra.publishes: true on the outward step):`, ...fresh.map((i) => `  + ${i} — ${found.get(i)}`));
  }
  if (stale.length) lines.push(`${TAG} FAIL — recorded items that are gone (remove them from ${LIST_REL}):`, ...stale.map((i) => `  - ${i}`));
  ok &&= fresh.length + stale.length === 0;
  const recorded = [...found.keys()].sort().filter((i) => listed.has(i));
  if (recorded.length) lines.push(`${TAG} recorded (each with its issue in ${LIST_REL}):`, ...recorded.map((i) => `  = ${i} — ${found.get(i)}`));
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; their recorded items are not judged.`);
  const summary = `${counts.packsRead} pack(s) read, ${counts.agentsRead} agent flow(s) read; ${counts.inputSteps} input step(s); ${found.size} of them stand in place of the publish card, ${recorded.length} of them recorded.`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, counts: { ...counts, found: found.size, recorded: recorded.length }, found, notRead };
}
