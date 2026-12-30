/**
 * Confirmation card row check (cinatra#7511, check 1, first stage; epic cinatra#5056).
 *
 * THE RULE. Core puts the approved item on the confirmation card. An agent whose run has
 * a review does not show the text of that item a second time in a row of its own.
 *
 * WHAT IT READS (the stated scope of this stage).
 *   - The pinned packs, as the outward tool publishing step check reads them
 *     (`forEachPinnedAgentFlow`, outward-tool-publishing-step-gate.mjs): the
 *     `cinatra/oas.json` of each pinned agent at its pinned commit. An agent is judged when
 *     it has a REVIEW: an InputMessageNode that declares a readable artifact review
 *     (`readArtifactReviewTargetsInput`).
 *   - THE ROW: an entry of kind text (also without a kind) in `metadata.cinatra.publishRows`
 *     of a step that declares `publishes: true`, whose input takes the output `text` of a
 *     content read, with no step between.
 *   - THE READ: a passthrough step whose `data` is an object with the tool
 *     `artifact_content_read`, no `references`, and an `artifactId` that is one placeholder
 *     `{{ name }}` and nothing else but spaces around it.
 *   - THE ADDRESS: the input `name` of that read comes from an output of an extract step
 *     that is one of the whole steps in `scripts/audit/card-content-row-gate.steps.json`:
 *     the query of the output and the template that writes the text of the step, both
 *     character for character, and the review's answer in the input of the template that the
 *     entry names. They are the steps of the pinned agents that read one approved item. No
 *     query and no template is parsed.
 *   - THE DATA EDGES, as the product reads them (`readStepDataEdges`): a flow without a
 *     list of them gives none, though the run connects it by equal names.
 * Such a row is a finding. Only an edge from the read to the row proves it.
 *
 * NAMED, NEVER REFUSED ("not read in this stage"; each is a note for the next one). A text
 * or list row that `text` or `contents` of any content read can reach through steps in
 * between, one or more, of any kind: a template, an extract step, a model, a tool, a
 * sub-flow, also one that takes a start value, a context pick or another item beside it.
 * What such a step makes of the text is not read. Two kinds end the way: a publishing step,
 * which answers what it did, and a question to a person, which gives the person's answer.
 * Another content read ends it too: what it answers is the item it reads. And a text or
 * list row that takes `text` or `contents` straight from any other content read: an address from an extract step with another query
 * or another template, also one that differs in a space, or from another step or a start
 * value; an answer that takes another way into the extract step; an `artifactId` that is more than one placeholder or is written out; a batch
 * (`references`); `data` that is written as text. Whether a step is a content read is
 * decided by the value of the key `tool` of its `data`; a text that is JSON only once it is
 * rendered is read with a mark in place of each `{{ }}`, up to its first `}}`. Not seen at
 * all: a step whose `tool` is a template itself, whole or in part, or whose text is no JSON
 * object with these marks in it (one with `{% if %}`, one with a `}}` inside an expression,
 * one that is a single placeholder); a step that is written into the list `nodes` itself, where the product's own walk does not go; a text the agent files as an item in the
 * same run (`artifact_materialize`, `contentFrom`) and shows from that item, when no edge leads from the text to the row; the record of an item
 * (`artifacts_get`); rows of kind artifacts, and agents without a review of their own.
 *
 * AN ABSENT PACK. A pack pinned only for development that is not checked out is named on
 * the run and its recorded items are not judged; a pack of the required lock that is not
 * checked out is a scanner error.
 *
 * THE LIST. `scripts/audit/card-content-row-gate.recorded.json`: the findings at the pins
 * when the check landed, each `{ item, issue }`, sorted by item. An item is
 * `<package>: cinatra/oas.json <step> <input>`. A finding the list does not hold fails; a
 * listed item that is gone fails (remove it), but not while its row is only not read in
 * this stage; an entry without an issue fails. On a pull
 * request's run the list is compared with the base's copy through the floor base guard
 * (own variable CARD_CONTENT_ROW_BASE). It may only shrink.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test of record
 * scripts/audit/__tests__/card-content-row-gate.test.mjs. Rules and the list:
 * scripts/audit/extension-coupling-gates.md.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isPassthroughUrl, readStepData } from "../ci/lib/passthrough-steps.mjs";
import { compareFloorWithBase, introducesList } from "./lib/floor-base-guard.mjs";
import { FLOW_REL, forEachPinnedAgentFlow, listGrowth, parseList, REPO_ROOT } from "./outward-tool-publishing-step-gate.mjs";

export { REPO_ROOT };
export const GATE = "card-content-row";
export const ISSUE = "cinatra#7511";
export const GATE_REL = "scripts/audit/card-content-row-gate.mjs";
export const LIST_REL = "scripts/audit/card-content-row-gate.recorded.json";
export const BASE_VAR = "CARD_CONTENT_ROW_BASE";
const TAG = `[${GATE}]`;

/** The product's own readers. Loaded where the TypeScript sources load (vitest). */
export async function loadProduct() {
  const [invariants, binding] = await Promise.all([
    import("../../packages/agents/src/validate-oas-runtime-invariants.ts"),
    import("../../packages/agents/src/artifact-binding.ts"),
  ]);
  return {
    forEachRunStep: invariants.forEachRunStep,
    readStepDataEdges: invariants.readStepDataEdges,
    readArtifactReviewTargetsInput: binding.readArtifactReviewTargetsInput,
  };
}

/** The extract steps that give the address of the approved item, each whole, as the pinned agents write them. */
const STEPS = JSON.parse(readFileSync(new URL("card-content-row-gate.steps.json", import.meta.url), "utf8")).steps;

/**
 * The `data` of a passthrough step as an object. A text that is JSON only once it is rendered is
 * read with a mark for each `{{ }}`, up to its first `}}`: inside a text of it as it stands, elsewhere as a text of its own.
 */
function dataOf(step) {
  const { data, text } = readStepData(step.data);
  if (data || !text) return data;
  const MARK = "\uFFFF";
  let quoted = false;
  let filled = "";
  for (const [n, part] of step.data.split(/\{\{[\s\S]*?\}\}/).entries()) {
    if (n > 0) filled += quoted ? MARK : `"${MARK}"`;
    for (const [sign] of part.matchAll(/\\[\s\S]|"/g)) if (sign === '"') quoted = !quoted;
    filled += part;
  }
  return readStepData(filled).data;
}

/** Whether a step reads the content of items: by the value of the key `tool` of its `data`, where the product takes it from. */
const isContentRead = (step) => step.component_type === "ApiNode" && isPassthroughUrl(step.url) && dataOf(step)?.tool === "artifact_content_read";

/** The input that names the one item a content read reads, when its `data` is an object that writes just that. */
function addressInput({ data }) {
  if (typeof data !== "object" || data.input?.references !== undefined || typeof data.input?.artifactId !== "string") return undefined;
  return /^\{\{\s*(\w+)\s*\}\}$/.exec(data.input.artifactId.trim())?.[1];
}

/** The text and list rows a publishing step declares. */
function rowsOf(step) {
  const cinatra = step.metadata?.cinatra;
  if (cinatra?.publishes !== true || !Array.isArray(cinatra.publishRows)) return [];
  return cinatra.publishRows.filter((row) => row && ["text", "list"].includes(row.kind ?? "text"));
}

/**
 * Judge one agent's flow: null when it has no review, else its text and list rows, each
 * `{ step, input, repeats, notRead }`, and the number of reads of an approved item.
 */
export function judgeDocument(product, document) {
  const steps = new Map();
  product.forEachRunStep(document, ({ node, id }) => steps.set(node, id));
  const isReview = (step) => step.component_type === "InputMessageNode" && product.readArtifactReviewTargetsInput(step) !== undefined;
  if (![...steps.keys()].some(isReview)) return null;

  const edges = product.readStepDataEdges(document);
  /** The edges that fill this input of a step. */
  const into = (step, input) => (input === undefined ? [] : edges.filter((edge) => edge.destination === step && edge.input === input));
  /** Whether this output of a step is one of STEPS: its query, the template of its text, and the review's answer in that template. */
  const givesAddress = ({ source, output }) =>
    source.component_type === "PluginExtractNode" &&
    STEPS.some(
      ({ query, template, answer }) =>
        source.output_values?.[output] === query && into(source, "text").some(({ source: text }) => text.template === template && into(text, answer).some((edge) => isReview(edge.source))),
    );
  const reads = [...steps.keys()].filter(isContentRead);
  const approvedReads = new Set(reads.filter((step) => into(step, addressInput(step)).some(givesAddress)));

  const isReadText = ({ source, output }) => reads.includes(source) && ["text", "contents"].includes(output);
  /** Whether a text can go on through a step: not when it is a read, publishes or asks a person. */
  const goesThrough = (step) => !reads.includes(step) && step.metadata?.cinatra?.publishes !== true && !["InputMessageNode", "PluginInputMessageNode"].includes(step.component_type);
  /** The steps that a text of a content read can reach. A step added while the set is walked is walked too. */
  const reached = new Set(edges.filter(isReadText).map((edge) => edge.destination).filter(goesThrough));
  for (const step of reached) for (const { source, destination } of edges) if (source === step && goesThrough(destination)) reached.add(destination);

  const rows = [];
  for (const [step, id] of steps) {
    for (const row of rowsOf(step)) {
      const ways = into(step, row.input);
      const repeats = row.kind !== "list" && ways.some(({ source, output }) => output === "text" && approvedReads.has(source));
      rows.push({ step: id, input: row.input, repeats, notRead: !repeats && ways.some((edge) => isReadText(edge) || reached.has(edge.source)) });
    }
  }
  return { rows, approvedReads: approvedReads.size };
}

/** Scan the pinned packs. Returns `{ found, otherForms, notRead, counts }`: `found` maps each item to its reason, `otherForms` are the rows this stage does not read. */
export function scan(root, product) {
  const found = new Map();
  const otherForms = [];
  let agentsJudged = 0;
  let rowsRead = 0;
  let approvedReads = 0;
  const { notRead, counts } = forEachPinnedAgentFlow(root, (name, flow) => {
    const judged = judgeDocument(product, flow);
    if (judged === null) return;
    agentsJudged += 1;
    rowsRead += judged.rows.length;
    approvedReads += judged.approvedReads;
    for (const { step, input, repeats, notRead: otherForm } of judged.rows) {
      const item = `${name}: ${FLOW_REL} ${step} ${input}`;
      if (repeats) found.set(item, "the row shows the text of the approved item, which core shows on the card");
      if (otherForm) otherForms.push(item);
    }
  });
  return { found, otherForms: otherForms.sort(), notRead, counts: { ...counts, agentsJudged, rowsRead, approvedReads } };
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
    return { ok: false, lines: [`${TAG} FAIL  ${LIST_REL} is not a readable list: ${e?.message ?? e}`], counts: null };
  }
  try {
    scanned = scan(repoRoot, product ?? (await loadProduct()));
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { found, otherForms, notRead, counts } = scanned;

  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: list, parse: parseList, grown: listGrowth, repoRoot, env });
  let ok = guard.ok;
  if (guard.status === "unreadable" && guard.ref && introducesList(repoRoot, guard.ref, { list: LIST_REL, script: GATE_REL })) {
    ok = true;
    lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${LIST_REL} (the change that introduces the check); the list is not compared on this run.`);
  }
  if (guard.ok || !ok) lines.push(...guard.lines);

  const listed = new Set(list.items);
  const skip = new Set(notRead);
  const items = [...found.keys()].sort();
  const fresh = items.filter((i) => !listed.has(i));
  const stale = list.items.filter((i) => !found.has(i) && !otherForms.includes(i) && !skip.has(packOf(i)));
  const recorded = items.filter((i) => listed.has(i));
  if (fresh.length) lines.push(`${TAG} FAIL  a pinned agent shows the approved item's text in a row of its own (core puts the item on the card; remove the row):`, ...fresh.map((i) => `  + ${i}  ${found.get(i)}`));
  if (stale.length) lines.push(`${TAG} FAIL  recorded items that are gone (remove them from ${LIST_REL}):`, ...stale.map((i) => `  - ${i}`));
  if (recorded.length) lines.push(`${TAG} recorded (each with its issue in ${LIST_REL}):`, ...recorded.map((i) => `  = ${i}  ${found.get(i)}`));
  if (otherForms.length) lines.push(`${TAG} not read in this stage (the row takes its text from a content read in another form, or through steps in between; not judged):`, ...otherForms.map((i) => `  ? ${i}`));
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; their recorded items are not judged.`);
  ok &&= fresh.length + stale.length === 0;
  const summary = `${counts.packsRead} pack(s) read, ${counts.agentsRead} agent flow(s) read, ${counts.agentsJudged} of them with a review; ${counts.approvedReads} read(s) of an approved item, ${counts.rowsRead} text or list row(s); ${found.size} of them repeat the item, ${recorded.length} of them recorded; ${otherForms.length} not read in this stage.`;
  lines.push(ok ? `${TAG} OK  ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, counts: { ...counts, found: found.size, recorded: recorded.length }, found, otherForms, notRead };
}
