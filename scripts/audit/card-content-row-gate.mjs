/**
 * Confirmation card row check (cinatra#7511, check 1, first stage; epic cinatra#5056).
 *
 * THE RULE. Core puts the approved item on the confirmation card. An agent whose run has
 * a review does not show the text of that item a second time in a row of its own.
 *
 * WHAT IT READS (the stated scope of this stage).
 *   - The pinned packs, as the outward tool publishing step check reads them
 *     (`forEachPinnedAgentFlow`, outward-tool-publishing-step-gate.mjs): the
 *     `cinatra/oas.json` of each pinned agent at its pinned commit.
 *   - THE ROWS: `metadata.cinatra.publishRows` of kind text (also without a kind) and list,
 *     on a step that declares `publishes: true`. The compile takes rows nowhere else.
 *   - A REVIEW: an InputMessageNode that declares a readable artifact review
 *     (`readArtifactReviewTargetsInput`).
 *   - THE READ OF THE APPROVED ITEM: a passthrough step that calls `artifact_content_read`
 *     and takes an input from a review's answer, directly or through steps that only
 *     reshape a value (template, extract, regular expression). Its `data` is read as an
 *     object or as the text of one (`readStepData`), as the run reads it.
 *   - THE DATA EDGES, as the product reads them (`readStepDataEdges`).
 *
 * A ROW IS A FINDING when the item's text goes from that read straight into the input the
 * row shows: the output `text` in a text row, or the output `contents` in a list row that
 * has a column for the field `text`.
 *
 * NOT JUDGED (this stage; each is a note for the next one).
 *   - A text that passes another step on its way to the row: a template, an extract step, a
 *     model step or a sub-flow.
 *   - A text the agent files as an item in the same run (`artifact_materialize`,
 *     `contentFrom`), and the record of an item (`artifacts_get`).
 *   - A read at an address that does not come from the review's answer.
 *   - Rows of kind artifacts, and agents without a review of their own.
 *
 * AN ABSENT PACK. A pack pinned only for development that is not checked out is named on
 * the run and its recorded items are not judged; a pack of the required lock that is not
 * checked out is a scanner error. So is a reviewed flow with rows and no list of data edges.
 *
 * THE LIST. `scripts/audit/card-content-row-gate.recorded.json`: the findings at the pins
 * when the check landed, each `{ item, issue }`, sorted by item. An item is
 * `<package>: cinatra/oas.json <step> <input>`. A finding the list does not hold fails; a
 * listed item that is gone fails (remove it); an entry without an issue fails. On a pull
 * request's run the list is compared with the base's copy through the floor base guard
 * (own variable CARD_CONTENT_ROW_BASE). It may only shrink.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test of record
 * scripts/audit/__tests__/card-content-row-gate.test.mjs. Rules and the list:
 * scripts/audit/extension-coupling-gates.md.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ScannerError } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { isPassthroughUrl, readStepData } from "../ci/lib/passthrough-steps.mjs";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { FLOW_REL, forEachPinnedAgentFlow, listGrowth, parseList, REPO_ROOT } from "./outward-tool-publishing-step-gate.mjs";

export { REPO_ROOT };
export const GATE = "card-content-row";
export const ISSUE = "cinatra#7511";
export const GATE_REL = "scripts/audit/card-content-row-gate.mjs";
export const LIST_REL = "scripts/audit/card-content-row-gate.recorded.json";
export const BASE_VAR = "CARD_CONTENT_ROW_BASE";
const TAG = `[${GATE}]`;

/** The node kinds that only reshape a value. */
const RESHAPING_KINDS = new Set(["PluginTemplateNode", "PluginExtractNode", "PluginRegexNode"]);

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

const readsContent = (step) =>
  step.component_type === "ApiNode" && isPassthroughUrl(step.url) && readStepData(step.data).data?.tool === "artifact_content_read";

/** The text and list rows a publishing step declares. */
function rowsOf(step) {
  const cinatra = step.metadata?.cinatra;
  if (cinatra?.publishes !== true || !Array.isArray(cinatra.publishRows)) return [];
  return cinatra.publishRows.filter((row) => row && ["text", "list"].includes(row.kind ?? "text"));
}

/** Whether `row` shows the item's text when its input takes `output` of a content read. */
function showsText(row, output) {
  if (row.kind !== "list") return output === "text";
  return output === "contents" && Array.isArray(row.columns) && row.columns.some((column) => column?.field === "text");
}

/**
 * Judge one agent's flow: null when it has no review, else its text and list rows, each
 * `{ step, input, repeats }`, and the number of reads of an approved item.
 */
export function judgeDocument(product, document, label) {
  const steps = new Map();
  product.forEachRunStep(document, ({ node, id }) => steps.set(node, id));
  const isReview = (step) => step.component_type === "InputMessageNode" && product.readArtifactReviewTargetsInput(step) !== undefined;
  if (![...steps.keys()].some(isReview)) return null;

  const edges = product.readStepDataEdges(document);
  const into = new Map();
  for (const edge of edges) into.set(edge.destination, [...(into.get(edge.destination) ?? []), edge]);
  const takesAnswer = (step, seen = new Set()) => {
    if (seen.has(step)) return false;
    seen.add(step);
    return (into.get(step) ?? []).some(({ source }) => isReview(source) || (RESHAPING_KINDS.has(source.component_type) && takesAnswer(source, seen)));
  };
  const approvedReads = new Set([...into.keys()].filter((step) => readsContent(step) && takesAnswer(step)));

  const rows = [];
  for (const [step, id] of steps) {
    for (const row of rowsOf(step)) {
      if (!Array.isArray(document.data_flow_connections)) {
        throw new ScannerError(`${label} has a review and a row and writes no data_flow_connections list; the check cannot read where the row's value comes from`);
      }
      const repeats = (into.get(step) ?? []).some((edge) => edge.input === row.input && approvedReads.has(edge.source) && showsText(row, edge.output));
      rows.push({ step: id, input: row.input, repeats });
    }
  }
  return { rows, approvedReads: approvedReads.size };
}

/** Scan the pinned packs. Returns `{ found, notRead, counts }`; `found` maps each item to its reason. */
export function scan(root, product) {
  const found = new Map();
  let agentsJudged = 0;
  let rowsRead = 0;
  let approvedReads = 0;
  const { notRead, counts } = forEachPinnedAgentFlow(root, (name, flow) => {
    const judged = judgeDocument(product, flow, `${name}: ${FLOW_REL}`);
    if (judged === null) return;
    agentsJudged += 1;
    rowsRead += judged.rows.length;
    approvedReads += judged.approvedReads;
    for (const { step, input, repeats } of judged.rows) {
      if (repeats) found.set(`${name}: ${FLOW_REL} ${step} ${input}`, "the row shows the text of the approved item, which core shows on the card");
    }
  });
  return { found, notRead, counts: { ...counts, agentsJudged, rowsRead, approvedReads } };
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
  const { found, notRead, counts } = scanned;

  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: list, parse: parseList, grown: listGrowth, repoRoot, env });
  let ok = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => {
      const read = readFileAtBase(repoRoot, guard.ref, path);
      return !read.ok && read.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(LIST_REL)) {
      ok = true;
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${LIST_REL} (the change that introduces the check); the list is not compared on this run.`);
    }
  }
  if (guard.ok || !ok) lines.push(...guard.lines);

  const listed = new Set(list.items);
  const skip = new Set(notRead);
  const items = [...found.keys()].sort();
  const fresh = items.filter((i) => !listed.has(i));
  const stale = list.items.filter((i) => !found.has(i) && !skip.has(packOf(i)));
  const recorded = items.filter((i) => listed.has(i));
  if (fresh.length) lines.push(`${TAG} FAIL  a pinned agent shows the approved item's text in a row of its own (core puts the item on the card; remove the row):`, ...fresh.map((i) => `  + ${i}  ${found.get(i)}`));
  if (stale.length) lines.push(`${TAG} FAIL  recorded items that are gone (remove them from ${LIST_REL}):`, ...stale.map((i) => `  - ${i}`));
  if (recorded.length) lines.push(`${TAG} recorded (each with its issue in ${LIST_REL}):`, ...recorded.map((i) => `  = ${i}  ${found.get(i)}`));
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; their recorded items are not judged.`);
  ok &&= fresh.length + stale.length === 0;
  const summary = `${counts.packsRead} pack(s) read, ${counts.agentsRead} agent flow(s) read, ${counts.agentsJudged} of them with a review; ${counts.approvedReads} read(s) of an approved item, ${counts.rowsRead} text or list row(s); ${found.size} of them repeat the item, ${recorded.length} of them recorded.`;
  lines.push(ok ? `${TAG} OK  ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, counts: { ...counts, found: found.size, recorded: recorded.length }, found, notRead };
}
