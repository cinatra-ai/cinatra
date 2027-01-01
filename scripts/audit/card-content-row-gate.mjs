/**
 * Confirmation card row check (cinatra#7511, check 1; epic cinatra#5056).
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
 *   - TWO WAYS THROUGH STEPS, each named in the same file and read in this one form. The
 *     row takes the output of one of these steps with no other step between:
 *     THE TITLE (`titles`): an extract step with the listed query. Its one data edge comes
 *     from a template step with the listed template, character for character. That step
 *     has two data edges: the text of the read, and the title of the item's record from
 *     the step that gives the address of this read, by the listed query.
 *     THE HTML (`html`): a model step (`isModelBridgeApiNode`) with the listed `system` and
 *     `user` texts, character for character, and an empty list `toolbox_ids` in its `data`.
 *     Its one data edge is the text of the read into the listed input, and the row takes the
 *     listed output. A publishing step is none.
 * Such a row is a finding. Only the edges from the read to the row prove it.
 *
 * NAMED, NEVER REFUSED ("not read in this stage"; each is a note for the next one). A text
 * or list row that `text` or `contents` of any content read can reach through steps in
 * between, one or more, of any kind, but for a text row that takes one of the two ways above: a template, an extract step, a model, a tool, a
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
 * THE LIST OF STEPS. Each entry of `card-content-row-gate.steps.json`, of every kind, is
 * matched by a step of a pinned agent with a review, recognised as above, whether or not
 * a row takes what that step gives: else it fails, as an agent that changes the words of
 * a step leaves its entry behind. An entry that says `unused`, with the reason, passes
 * without a match, and fails once a step matches it. While a pinned pack is not checked
 * out, an unmatched entry is named and not judged.
 *
 * THE TWO LISTS. `scripts/audit/card-content-row-gate.recorded.json`: the findings at the
 * pins when the check landed, each `{ item, issue }`, sorted by item.
 * `scripts/audit/card-content-row-gate.recorded-through-steps.json`: the ones at the pins
 * when it began to read the two ways through steps, in the same form. An item is
 * `<package>: cinatra/oas.json <step> <input>`. A finding that neither holds fails; a
 * listed item that is gone fails (remove it), but not while its row is only not read in
 * this stage; an entry without an issue fails. On a pull
 * request's run each list is compared with the base's copy through the floor base guard
 * (own variable CARD_CONTENT_ROW_BASE). They may only shrink.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test of record
 * scripts/audit/__tests__/card-content-row-gate.test.mjs. Rules and the lists:
 * scripts/audit/extension-coupling-gates.md.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isModelBridgeApiNode } from "../../packages/extensions/check/src/agent-flow.mjs";
import { isPassthroughUrl, readStepData } from "../ci/lib/passthrough-steps.mjs";
import { compareFloorWithBase, introducesList } from "./lib/floor-base-guard.mjs";
import { FLOW_REL, forEachPinnedAgentFlow, listGrowth, parseList, REPO_ROOT } from "./outward-tool-publishing-step-gate.mjs";

export { REPO_ROOT };
export const GATE = "card-content-row";
export const ISSUE = "cinatra#7511";
export const GATE_REL = "scripts/audit/card-content-row-gate.mjs";
export const LIST_REL = "scripts/audit/card-content-row-gate.recorded.json";
export const THROUGH_LIST_REL = "scripts/audit/card-content-row-gate.recorded-through-steps.json";
const STEPS_REL = "scripts/audit/card-content-row-gate.steps.json";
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

/**
 * As the pinned agents write them, each whole: the extract steps that give the address of the approved item
 * (`steps`), the pairs of steps that make the title (`titles`), and the model steps that write the HTML (`html`).
 */
const LISTED_STEPS = JSON.parse(readFileSync(new URL("card-content-row-gate.steps.json", import.meta.url), "utf8"));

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
 * `{ step, input, repeats, notRead }`, the number of reads of an approved item, and the entries of the list
 * that a step of it matches.
 */
export function judgeDocument(product, document, list = LISTED_STEPS) {
  const { steps: listedAddresses = [], titles: listedTitles = [], html: listedWriters = [] } = list;
  const steps = new Map();
  product.forEachRunStep(document, ({ node, id }) => steps.set(node, id));
  const isReview = (step) => step.component_type === "InputMessageNode" && product.readArtifactReviewTargetsInput(step) !== undefined;
  if (![...steps.keys()].some(isReview)) return null;

  const edges = product.readStepDataEdges(document);
  /** The edges that fill this input of a step. */
  const into = (step, input) => (input === undefined ? [] : edges.filter((edge) => edge.destination === step && edge.input === input));
  /** The listed `steps` that this output of a step is: its query, the template of its text, and the review's answer in that template. */
  const addressEntries = ({ source, output }) =>
    source.component_type !== "PluginExtractNode"
      ? []
      : listedAddresses.filter(
          ({ query, template, answer }) =>
            source.output_values?.[output] === query && into(source, "text").some(({ source: text }) => text.template === template && into(text, answer).some((edge) => isReview(edge.source))),
        );
  const givesAddress = (edge) => addressEntries(edge).length > 0;
  const reads = [...steps.keys()].filter(isContentRead);
  /** The edges that give a read the address of an approved item. */
  const addressesOf = (step) => into(step, addressInput(step)).filter(givesAddress);
  const approvedReads = new Set(reads.filter((step) => addressesOf(step).length > 0));

  const isApprovedText = ({ source, output }) => output === "text" && approvedReads.has(source);
  /** All data edges into a step. */
  const allInto = (step) => edges.filter((edge) => edge.destination === step);
  /** Whether a template step takes the text of an approved read and the title of the same item's record, and nothing else. */
  const takesTitleSources = (step, { template, text, title, titleQuery }) => {
    const given = allInto(step);
    const read = given.find((edge) => edge.input === text && isApprovedText(edge))?.source;
    const named = given.find((edge) => edge.input === title);
    return step.component_type === "PluginTemplateNode" && step.template === template && given.length === 2 && read !== undefined
      && named?.source.output_values?.[named.output] === titleQuery && addressesOf(read).some((edge) => edge.source === named.source);
  };
  /** The listed `titles` that this output of a step is. */
  const titleEntries = ({ source, output }) => {
    const [edge, ...more] = allInto(source);
    if (source.component_type !== "PluginExtractNode" || edge === undefined || more.length > 0) return [];
    return listedTitles.filter((way) => source.output_values?.[output] === way.query && takesTitleSources(edge.source, way));
  };
  const isTitle = (edge) => titleEntries(edge).length > 0;
  /** The listed `html` model steps that this output of a step is. */
  const htmlEntries = ({ source, output }) => {
    const [edge, ...more] = allInto(source);
    const data = isModelBridgeApiNode(source) && goesThrough(source) ? readStepData(source.data).data : null;
    if (!Array.isArray(data?.toolbox_ids) || data.toolbox_ids.length > 0 || edge === undefined || more.length > 0 || !isApprovedText(edge)) return [];
    return listedWriters.filter((way) => output === way.output && edge.input === way.text && data.system === way.system && data.user === way.user);
  };
  const isHtml = (edge) => htmlEntries(edge).length > 0;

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
      const repeats = row.kind !== "list" && ways.some((edge) => isApprovedText(edge) || isTitle(edge) || isHtml(edge));
      rows.push({ step: id, input: row.input, repeats, notRead: !repeats && ways.some((edge) => isReadText(edge) || reached.has(edge.source)) });
    }
  }
  const matched = edges.flatMap((edge) => [...addressEntries(edge), ...titleEntries(edge), ...htmlEntries(edge)]);
  return { rows, approvedReads: approvedReads.size, matched };
}

/** Scan the pinned packs. Returns `{ found, otherForms, notRead, counts, matched }`: `found` maps each item to its reason, `otherForms` are the rows this stage does not read, `matched` the entries of the list that a step matches. */
export function scan(root, product, list = LISTED_STEPS) {
  const matched = new Set();
  const found = new Map();
  const otherForms = [];
  let agentsJudged = 0;
  let rowsRead = 0;
  let approvedReads = 0;
  const { notRead, counts } = forEachPinnedAgentFlow(root, (name, flow) => {
    const judged = judgeDocument(product, flow, list);
    if (judged === null) return;
    for (const entry of judged.matched) matched.add(entry);
    agentsJudged += 1;
    rowsRead += judged.rows.length;
    approvedReads += judged.approvedReads;
    for (const { step, input, repeats, notRead: otherForm } of judged.rows) {
      const item = `${name}: ${FLOW_REL} ${step} ${input}`;
      if (repeats) found.set(item, "the row shows the text of the approved item, which core shows on the card");
      if (otherForm) otherForms.push(item);
    }
  });
  return { found, otherForms: otherForms.sort(), notRead, counts: { ...counts, agentsJudged, rowsRead, approvedReads }, matched };
}

/** Every entry of every kind of the list, each with a name for the run's lines: its kind, its place and its short values. */
function entriesOf(list) {
  return Object.entries(list).filter(([, entries]) => Array.isArray(entries)).flatMap(([kind, entries]) =>
    entries.map((entry, n) => {
      const short = Object.entries(entry).filter(([key, value]) => key !== "unused" && typeof value === "string" && value.length <= 40);
      return { entry, label: `${kind} ${n + 1} (${short.map(([key, value]) => `${key} ${value}`).join(", ")})` };
    }));
}

/** THE LIST OF STEPS: the entries no step matches, those given as unused that one matches, and the ones rightly unused. */
function judgeList(list, matched) {
  const reasoned = ({ unused }) => typeof unused === "string" && unused.trim() !== "";
  const entries = entriesOf(list);
  return {
    unmatched: entries.filter(({ entry }) => !matched.has(entry) && !reasoned(entry)).map(({ label }) => label),
    stale: entries.filter(({ entry }) => matched.has(entry) && "unused" in entry).map(({ label }) => label),
    unused: entries.filter(({ entry }) => !matched.has(entry) && reasoned(entry)),
  };
}

const packOf = (item) => item.slice(0, item.indexOf(": "));

/** Run the check. Returns `{ ok, lines, counts, found, notRead, unmatched }`; never throws for a finding. */
export async function runCheck({ repoRoot = REPO_ROOT, env = process.env, product, list: steps = LISTED_STEPS, everyEntry = true } = {}) {
  const lines = [];
  const lists = [];
  let scanned;
  for (const path of [LIST_REL, THROUGH_LIST_REL]) {
    try {
      lists.push({ path, ...parseList(readFileSync(join(repoRoot, path), "utf8")) });
    } catch (e) {
      return { ok: false, lines: [`${TAG} FAIL  ${path} is not a readable list: ${e?.message ?? e}`], counts: null };
    }
  }
  try {
    scanned = scan(repoRoot, product ?? (await loadProduct()), steps);
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { found, otherForms, notRead, counts, matched } = scanned;

  let ok = true;
  for (const list of lists) {
    const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: list.path, headFloor: list, parse: parseList, grown: listGrowth, repoRoot, env });
    // The second list came after the check: a base whose check does not name it yet does not hold it either.
    if (guard.status === "unreadable" && guard.ref && introducesList(repoRoot, guard.ref, { list: list.path, script: GATE_REL, unnamed: list.path === THROUGH_LIST_REL })) {
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" does not hold ${list.path}, and its check does not name it (the change that introduces it); the list is not compared on this run.`);
      continue;
    }
    ok &&= guard.ok;
    lines.push(...guard.lines);
  }

  const listed = new Set(lists.flatMap(({ items }) => items));
  const skip = new Set(notRead);
  const items = [...found.keys()].sort();
  const fresh = items.filter((i) => !listed.has(i));
  const isGone = (i) => !found.has(i) && !otherForms.includes(i) && !skip.has(packOf(i));
  const recorded = items.filter((i) => listed.has(i));
  if (fresh.length) lines.push(`${TAG} FAIL  a pinned agent shows the approved item's text in a row of its own (core puts the item on the card; remove the row):`, ...fresh.map((i) => `  + ${i}  ${found.get(i)}`));
  for (const { path, items: held } of lists) {
    const stale = held.filter(isGone);
    if (stale.length) lines.push(`${TAG} FAIL  recorded items that are gone (remove them from ${path}):`, ...stale.map((i) => `  - ${i}`));
    ok &&= stale.length === 0;
  }
  if (recorded.length) lines.push(`${TAG} recorded (each with its issue in ${LIST_REL} or ${THROUGH_LIST_REL}):`, ...recorded.map((i) => `  = ${i}  ${found.get(i)}`));
  if (otherForms.length) lines.push(`${TAG} not read in this stage (the row takes its text from a content read in another form, or through steps in between; not judged):`, ...otherForms.map((i) => `  ? ${i}`));
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; their recorded items are not judged.`);
  ok &&= fresh.length === 0;
  let unmatched = [];
  if (everyEntry) {
    const judged = judgeList(steps, matched);
    // A pack that is not checked out may hold the step that an entry names.
    if (notRead.length === 0) ({ unmatched } = judged);
    else if (judged.unmatched.length) lines.push(`${TAG} not judged while a pinned pack is not checked out: ${judged.unmatched.join("; ")}`);
    if (unmatched.length) lines.push(`${TAG} FAIL  entries of ${STEPS_REL} that no step of a pinned agent matches (write the entry as the step is pinned, or give it \`unused\` with the reason):`, ...unmatched.map((label) => `  - ${label}`));
    if (judged.stale.length) lines.push(`${TAG} FAIL  entries given as unused that a step of a pinned agent matches (remove \`unused\`):`, ...judged.stale.map((label) => `  - ${label}`));
    if (judged.unused.length) lines.push(`${TAG} unused:`, ...judged.unused.map(({ entry, label }) => `  ~ ${label}  ${entry.unused}`));
    ok &&= unmatched.length === 0 && judged.stale.length === 0;
  }
  const summary = `${counts.packsRead} pack(s) read, ${counts.agentsRead} agent flow(s) read, ${counts.agentsJudged} of them with a review; ${counts.approvedReads} read(s) of an approved item, ${counts.rowsRead} text or list row(s); ${found.size} of them repeat the item, ${recorded.length} of them recorded; ${otherForms.length} not read in this stage.`;
  lines.push(ok ? `${TAG} OK  ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, counts: { ...counts, found: found.size, recorded: recorded.length }, found, otherForms, notRead, unmatched };
}
