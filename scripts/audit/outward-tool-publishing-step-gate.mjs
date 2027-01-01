/**
 * Outward tool publishing step check (cinatra#6422, first stage; epic cinatra#5056).
 *
 * THE RULE. A step of a pinned agent's flow that names a tool that acts outward
 * on a person's behalf (it sends a message or publishes) is a publishing step,
 * or sits under one: the run puts core's publish card in front of a top-level
 * node that declares `metadata.cinatra.publishes: true` (the loader's gate
 * `cinatra_publish_gate__<node>`, docker/wayflow/agent_loader.py), and only
 * there. A step that names such a tool and declares `publishes: false`, or the
 * risk class `read_only`, fails too: the pack's own word may not take the step
 * off that road. A step that names such a tool also fails when it declares
 * `metadata.cinatra.optional` (an agent's declaration that the step may fail and
 * the run go on, cinatra#6415), or sits inside a node that does: a step that acts
 * outward is never one a run carries on past. Today only a refusal at run time
 * catches such a step; this check joins the three facts "this step names tool X",
 * "X acts outward" and "this step is a publishing step" over ALL pinned agents on
 * every change.
 *
 * THE SECOND ROAD, for one case (cinatra#6472): a passthrough step that calls
 * `agent_creation_request_propose` and declares `metadata.cinatra.filesAfterAnswer`, one
 * field with its one value, needs no publish card. The host itself holds the person's
 * decision there: when the run pauses it stores the digest of the draft, and the step files only that draft,
 * only after a person gave the declared answer to that pause, and once. Filing puts a
 * proposal in front of an administrator, who decides. A declaration of any other form,
 * and the same declaration on a step that calls another tool, count for nothing.
 *
 * WHAT IT READS (the stated scope of this stage). No word list and no
 * per-extension data in core: the outward names come from core's own set, the
 * steps from the pinned packages' own flows.
 *   - The OUTWARD SET: the names of `OUTWARD_EFFECT_TOOL_NAMES` in
 *     scripts/audit/lib/outward-effect-tool-names.mjs, tools the MCP boundary holds behind a
 *     person's recorded decision, read from the file's syntax tree. Its census
 *     test (src/lib/authz/__tests__/send-tools-carry-recorded-decision.test.ts)
 *     holds its members. An entry the reader cannot read as a plain text value
 *     is a scanner error.
 *   - The pinned packs: both extension locks and `cinatra.devExtensions`, each
 *     pack at its lock's commit, through the shared reading of the pinned packs
 *     (scripts/audit/lib/assert-extensions-cloned.mjs). Only git objects at the
 *     pinned commit are read.
 *   - An AGENT is a pack whose pinned `package.json` says `cinatra.kind`
 *     "agent". Its flow is `cinatra/oas.json` at the pinned commit.
 *   - WHICH TOOL A STEP NAMES: the step tools check's reader `namedTools`
 *     (scripts/audit/step-tools-provided-gate.mjs): the tool list the run allows
 *     each model step (`findStepToolDeclaration`) and the `data.tool` of each
 *     passthrough step.
 *   - A MODEL STEP WITHOUT A TOOL LIST gets the whole toolbox (cinatra#7458).
 *     It names an outward tool when the tool's exact name stands in a text of
 *     its `data.system` or `data.user`, with no letter, digit or underscore
 *     directly before or after it. The step is then judged like any other. The
 *     name counts wherever it stands, also in a sentence that tells the model
 *     not to call the tool; such a step declares its tool list.
 *   - WHETHER IT IS A PUBLISHING STEP: the run's own reader
 *     `findPublishingAncestor` (packages/agents/src/validate-oas-runtime-invariants.ts),
 *     which the decision consumption calls: the top-level node of the flow whose
 *     subtree holds the step must declare `metadata.cinatra.publishes: true` (the
 *     JSON boolean) on a node of an action kind. A top-level step is its own
 *     ancestor.
 *   - WHETHER IT FILES AFTER A PERSON'S ANSWER: the run's own reader `readFilingAnswer`
 *     (the same file) on every ApiNode with the step's id. It takes the place of the
 *     publishing ancestor only; the step's own word and the optional declaration are
 *     judged as for any other step.
 *   - THE STEP'S OWN WORD: `metadata.cinatra.publishes` and
 *     `metadata.cinatra.riskClass` of every ApiNode with the step's id (the
 *     run's traversal `forEachRunStep`). `publishes: false` or the risk class
 *     `read_only` on it is a finding, also under a publishing ancestor.
 *   - THE OPTIONAL DECLARATION: whether the step's own node, or any node that
 *     holds it on its way down from the flow root (through the links the compile
 *     reads when it judges a declared step, which the loader reads too: a
 *     reference written as an object or as a bare id, the references' registries,
 *     subflow, subflows, nodes, start_node and a catch node's flow), carries the
 *     key `metadata.cinatra.optional`,
 *     by the run's own reader `findOptionalDeclarationOnPath`
 *     (packages/agents/src/validate-oas-runtime-invariants.ts, which the
 *     decision consumption calls too). Only the key is read, whatever its value:
 *     the compile judges the declaration itself (checkOptionalSteps). Such a
 *     step is a finding, also when it publishes and sits under a publishing
 *     node: the pack's own word may not make an outward step optional.
 *
 * STATED LIMITS (this stage).
 *   - A tool acts outward here only when core's set names it. A connector
 *     states that its tool acts outward with `outward` on the tool's
 *     registration, in code at run time (packages/sdk-extensions/src/mcp-connector-contract.ts,
 *     read by packages/mcp-server/src/capability-plan.ts); no pinned manifest
 *     carries it, and the generated authorization inventory
 *     (src/lib/authz/__generated__/inventory.json) carries no outward mark. Such
 *     a tool is not judged here; the connector stage
 *     (outward-tool-publishing-step-connectors-gate.mjs) judges the tools the
 *     pinned connectors state as outward (every tool states it, cinatra#6423).
 *   - A model step without a tool list whose written prompt asks for a write
 *     without naming an outward tool, or gets the tool's name only from an
 *     input at run time or from a skill delivered to it, is not seen; a
 *     step's toolbox is not read; a tool whose name
 *     cannot be read is the step tools check's finding, not this one; the inner
 *     name of `extension_tool` is not read.
 *   - Of a step that files after an answer only the declaration is read. Whether the draft
 *     comes from a model step through one written data edge, and whether the flow asks the
 *     question the declaration names, is not read; the host refuses the filing otherwise.
 *   - A passthrough step on a connector's tool declared `passthroughStep` must
 *     be the publishing node itself at run time; that declaration is in code and
 *     is not read, so such a step is judged by the ancestor rule only.
 *   - The flags of the nodes between a nested step and its top-level ancestor
 *     are not read, except the key `metadata.cinatra.optional`; a child agent's
 *     own flow is judged in its own pack; flow files other than
 *     `cinatra/oas.json` are not read.
 *   - A step that declares `optional` and names no tool of the outward set is
 *     not judged here (the compile refuses what is not provably a read).
 *   - A step's wording is never read: a pack's own confirm step (an input step
 *     in front of the step) does not count as the publish card, and the step
 *     behind it is judged by the rule above. A step that names no tool of the
 *     set behind such a confirm step is not seen (see the first limit).
 *   - Deliberate disguise is outside the rule: a tool name built at run time is
 *     not seen.
 *
 * AN ABSENT PACK. A pack pinned only for development that is not checked out
 * is not read and is named on the run; its recorded items are neither new nor
 * gone. A pack of the required lock that is not checked out is a scanner error.
 * So the same list holds for the full pinned set and for the required set alone.
 *
 * THE LIST. `scripts/audit/outward-tool-publishing-step-gate.recorded.json`:
 * the findings at the pins when the check landed, each `{ item, issue }`,
 * sorted by item, with the issue that removes it. An item is
 * `<package>: cinatra/oas.json <step id> <tool>`. A finding the list does not
 * hold fails; a listed item of a pack that was read and is gone fails (remove
 * it); an entry without an issue fails. On a pull request's run the list is
 * compared with the base's copy through the floor base guard
 * (scripts/audit/lib/floor-base-guard.mjs, own variable
 * OUTWARD_TOOL_PUBLISHING_STEP_BASE): an item the base does not hold is growth
 * and fails. The list may only shrink.
 *
 * WHERE IT RUNS. The check imports core's TypeScript source, so it runs in the
 * root vitest suite (`pnpm test:root`) through its test of record
 * scripts/audit/__tests__/outward-tool-publishing-step-gate.test.mjs, and on its
 * own with `pnpm exec vitest run scripts/audit/__tests__/outward-tool-publishing-step-gate.test.mjs`.
 * Rules and the list: scripts/audit/extension-coupling-gates.md.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { ScannerError } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "./lib/assert-extensions-cloned.mjs";
import { namedTools } from "./step-tools-provided-gate.mjs";

export const GATE = "outward-tool-publishing-step";
export const ISSUE = "cinatra#6422";
export const GATE_REL = "scripts/audit/outward-tool-publishing-step-gate.mjs";
export const LIST_REL = "scripts/audit/outward-tool-publishing-step-gate.recorded.json";
export const OUTWARD_SET_REL = "scripts/audit/lib/outward-effect-tool-names.mjs";
export const OUTWARD_SET_NAME = "OUTWARD_EFFECT_TOOL_NAMES";
export const BASE_VAR = "OUTWARD_TOOL_PUBLISHING_STEP_BASE";
export const FLOW_REL = "cinatra/oas.json";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/;
const TAG = `[${GATE}]`;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The run's own readers of a flow's steps. Loaded where the TypeScript sources load (vitest). */
export async function loadProduct() {
  const invariants = await import("../../packages/agents/src/validate-oas-runtime-invariants.ts");
  return {
    forEachRunStep: invariants.forEachRunStep,
    findStepToolDeclaration: invariants.findStepToolDeclaration,
    isModelBridgeApiNode: invariants.isModelBridgeApiNode,
    findPublishingAncestor: invariants.findPublishingAncestor,
    findOptionalDeclarationOnPath: invariants.findOptionalDeclarationOnPath,
    readFilingAnswer: invariants.readFilingAnswer,
  };
}

/** An expression without parentheses, `as`, `satisfies` and `!`. */
function unwrap(node) {
  let n = node;
  for (;;) {
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n)) n = n.expression;
    else return n;
  }
}

/**
 * The names of core's outward set, read from the syntax tree of `text`: the one
 * declaration `OUTWARD_EFFECT_TOOL_NAMES = new Set([...])` whose every entry is a
 * text value. Throws a ScannerError on anything else, and on an empty set.
 */
export function readOutwardSetFromText(text, file = OUTWARD_SET_REL) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const decls = [];
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === OUTWARD_SET_NAME) decls.push(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (decls.length !== 1) throw new ScannerError(`${file} declares ${OUTWARD_SET_NAME} ${decls.length} times; the reader needs exactly one declaration`);
  const init = decls[0].initializer && unwrap(decls[0].initializer);
  if (!init || !ts.isNewExpression(init) || !ts.isIdentifier(init.expression) || init.expression.text !== "Set") {
    throw new ScannerError(`${OUTWARD_SET_NAME} in ${file} is not written as new Set([...])`);
  }
  const arg = init.arguments?.[0] && unwrap(init.arguments[0]);
  if (!arg || !ts.isArrayLiteralExpression(arg)) throw new ScannerError(`${OUTWARD_SET_NAME} in ${file} is not built from a list written in place`);
  const names = new Set();
  for (const el of arg.elements) {
    const e = unwrap(el);
    if (!ts.isStringLiteral(e) && !ts.isNoSubstitutionTemplateLiteral(e)) {
      throw new ScannerError(`an entry of ${OUTWARD_SET_NAME} in ${file} is not a text value the reader can read (line ${sf.getLineAndCharacterOfPosition(el.getStart(sf)).line + 1})`);
    }
    names.add(e.text);
  }
  if (names.size === 0) throw new ScannerError(`${OUTWARD_SET_NAME} in ${file} names no tool; refusing to pass vacuously`);
  return names;
}

/** Core's outward set in the tree at `root`. */
export function readOutwardSet(root) {
  let text;
  try {
    text = readFileSync(join(root, OUTWARD_SET_REL), "utf8");
  } catch (e) {
    throw new ScannerError(`cannot read ${OUTWARD_SET_REL}: ${e?.message ?? e}`);
  }
  return readOutwardSetFromText(text);
}

function requiredNames(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
    return new Set((lock?.packages ?? []).map((p) => p?.packageName));
  } catch (e) {
    throw new ScannerError(`cannot read ${REQUIRED_LOCK}: ${e?.message ?? e}`);
  }
}

const cinatraOf = (node) => (isPlainObject(node?.metadata) && isPlainObject(node.metadata.cinatra) ? node.metadata.cinatra : null);

/** Whether every ApiNode with the step's id is a filing step that declares a valid `filesAfterAnswer` (the run's reader). */
function filesAfterAnswer(product, flow, stepId) {
  const nodes = [];
  product.forEachRunStep(flow, ({ node, id }) => {
    if (node.component_type === "ApiNode" && id === stepId) nodes.push(node);
  });
  return nodes.length > 0 && nodes.every((node) => product.readFilingAnswer(node) !== null);
}

/**
 * Judge one step that names an outward tool. Returns null when it is a
 * publishing step (or under one) or files after a person's answer
 * (`filesAfterAnswer`), declares neither `publishes: false` nor
 * `riskClass: "read_only"`, and neither it nor a node that holds it declares
 * `optional`, else the reasons.
 */
export function judgeStep(product, flow, stepId) {
  const reasons = [];
  const ancestor = product.findPublishingAncestor(flow, stepId);
  if (ancestor.kind === "not_publishing" && filesAfterAnswer(product, flow, stepId)) {
    // The second road: nothing to add.
  } else if (ancestor.kind === "not_publishing") {
    reasons.push(ancestor.nodeId === stepId
      ? "it is not a publishing step (it declares no metadata.cinatra.publishes: true)"
      : `it is not a publishing step and its top-level node ${JSON.stringify(ancestor.nodeId)} declares no metadata.cinatra.publishes: true`);
  } else if (ancestor.kind === "ambiguous") {
    reasons.push("more than one top-level node holds the step, so no publishing node covers it");
  } else if (ancestor.kind === "unresolved") {
    reasons.push("no top-level node of the flow holds the step, so no publishing node covers it");
  }
  let saysNotPublishing = false;
  let saysReadOnly = false;
  product.forEachRunStep(flow, ({ node, id }) => {
    if (node.component_type !== "ApiNode" || id !== stepId) return;
    const c = cinatraOf(node);
    if (c?.publishes === false) saysNotPublishing = true;
    if (c?.riskClass === "read_only") saysReadOnly = true;
  });
  if (saysNotPublishing) reasons.push("it declares metadata.cinatra.publishes: false");
  if (saysReadOnly) reasons.push("it declares metadata.cinatra.riskClass \"read_only\"");
  const optional = product.findOptionalDeclarationOnPath(flow, stepId);
  if (optional.kind === "declared") {
    reasons.push(optional.own
      ? "it declares metadata.cinatra.optional (a step that acts outward cannot be optional)"
      : `its node ${optional.nodeId === null ? "(without a text id)" : JSON.stringify(optional.nodeId)} declares metadata.cinatra.optional (a step that acts outward cannot sit in an optional step)`);
  }
  return reasons.length ? reasons.join("; ") : null;
}

/**
 * Call `visit(name, flow, pkg)` for the `cinatra/oas.json` and the `package.json` of every pinned
 * agent, read at its pinned commit. Returns `{ notRead, counts }`. The input step check of cinatra#6424
 * (input-step-before-outward-step-gate.mjs) reads the pinned flows through it too.
 */
export function forEachPinnedAgentFlow(root, visit) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const required = requiredNames(root);
  const notRead = [];
  const counts = { packsRead: 0, agentsRead: 0, agentsWithoutFlow: 0 };
  for (const { name, sha } of pinnedPacks(root)) {
    if (!existsSync(join(root, "extensions", name.slice(1)))) {
      if (required.has(name)) throw new ScannerError(`the pack ${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { dir, rel } = packCheckout(root, name, sha);
    const entries = new Map(packFiles(dir, sha, rel).map((e) => [e.rel, e]));
    const pkg = readPinnedJson(dir, sha, entries.get("package.json"), `${rel}/package.json`);
    counts.packsRead += 1;
    if (pkg?.cinatra?.kind !== "agent") continue;
    const flowEntry = entries.get(FLOW_REL);
    if (!flowEntry) {
      counts.agentsWithoutFlow += 1;
      continue;
    }
    const flow = readPinnedJson(dir, sha, flowEntry, `${rel}/${FLOW_REL}`);
    counts.agentsRead += 1;
    visit(name, flow, pkg);
  }
  return { notRead: notRead.sort(), counts };
}

/**
 * Scan the pinned packs. Returns `{ found, notRead, counts }`; `found` maps each
 * item (`<package>: cinatra/oas.json <step> <tool>`) to its reason. `outwardNames`
 * (a Set of tool names) replaces core's outward set: the connector stage of the
 * check (outward-tool-publishing-step-connectors-gate.mjs) passes the tools the
 * pinned connectors state as outward.
 */
/** Every text a model step is written with: the strings of its `data.system` and `data.user`. */
function writtenPrompt(product, flow, stepId) {
  const texts = [];
  const take = (v) => {
    if (typeof v === "string") texts.push(v);
    else if (v !== null && typeof v === "object") Object.values(v).forEach(take);
  };
  product.forEachRunStep(flow, ({ node, id }) => {
    if (node.component_type !== "ApiNode" || id !== stepId) return;
    take(node.data?.system);
    take(node.data?.user);
  });
  return texts.join("\n");
}

/** Whether `tool` stands in `text` as a whole name: no letter, digit or underscore before or after it. */
function namesTool(text, tool) {
  const name = tool.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{Nd}_])${name}(?![\\p{L}\\p{Nd}_])`, "u").test(text);
}

export function scan(root, product, outwardNames) {
  const outward = outwardNames ?? readOutwardSet(root);
  const found = new Map();
  let toolsNamed = 0;
  let outwardSteps = 0;
  const { notRead, counts } = forEachPinnedAgentFlow(root, (name, flow) => {
    const { tools, withoutList } = namedTools(product, flow);
    toolsNamed += tools.length;
    // A model step without a tool list gets the whole toolbox (cinatra#7458): it names the outward tools
    // that its written prompt names.
    for (const stepId of withoutList) {
      const prompt = writtenPrompt(product, flow, stepId);
      for (const tool of outward) {
        if (!namesTool(prompt, tool)) continue;
        outwardSteps += 1;
        const why = judgeStep(product, flow, stepId);
        if (why !== null) found.set(`${name}: ${FLOW_REL} ${stepId} ${tool}`, `model step without a tool list names an outward tool in its prompt: ${why}`);
      }
    }
    for (const t of tools) {
      if (!outward.has(t.tool)) continue;
      outwardSteps += 1;
      const why = judgeStep(product, flow, t.stepId);
      if (why !== null) found.set(`${name}: ${FLOW_REL} ${t.stepId} ${t.tool}`, `${t.kind} step names an outward tool: ${why}`);
    }
  });
  return { found, notRead, counts: { ...counts, outwardTools: outward.size, toolsNamed, outwardSteps } };
}

/** Parse the recorded list: `findings`, a sorted array of distinct `{ item, issue }`. Throws otherwise. */
export function parseList(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw) || !Array.isArray(raw.findings)) throw new Error("the list has no array \"findings\"");
  const items = [];
  for (const f of raw.findings) {
    if (!isPlainObject(f) || typeof f.item !== "string" || f.item === "") throw new Error(`an entry names no item: ${JSON.stringify(f)}`);
    if (typeof f.issue !== "string" || !ISSUE_RE.test(f.issue)) throw new Error(`the entry "${f.item}" names no issue (such as "cinatra#123")`);
    items.push(f.item);
  }
  if (new Set(items).size !== items.length) throw new Error("the list names an item twice");
  if (items.some((i, n) => n > 0 && items[n - 1] > i)) throw new Error("the list is not sorted by item");
  return { items };
}

/** Growth of the head list against the base list: an item the base does not hold. */
export function listGrowth(base, head) {
  const was = new Set(base?.items ?? []);
  return head.items.filter((i) => !was.has(i)).map((i) => `${i} (the base does not hold it)`);
}

const packOf = (item) => item.slice(0, item.indexOf(": "));

/**
 * Run the check. `product` defaults to the run's own readers. Returns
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
    lines.push(`${TAG} FAIL — a pinned agent's step names a tool that acts outward and is off the publish road (core's publish card is shown only in front of a top-level node that declares metadata.cinatra.publishes: true, and a step declared optional is never on it):`, ...fresh.map((i) => `  + ${i} — ${found.get(i)}`));
  }
  if (stale.length) lines.push(`${TAG} FAIL — recorded items that are gone (remove them from ${LIST_REL}):`, ...stale.map((i) => `  - ${i}`));
  ok &&= fresh.length + stale.length === 0;
  const recorded = [...found.keys()].sort().filter((i) => listed.has(i));
  if (recorded.length) lines.push(`${TAG} recorded (each with its issue in ${LIST_REL}):`, ...recorded.map((i) => `  = ${i} — ${found.get(i)}`));
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; their recorded items are not judged.`);
  const summary =
    `${counts.outwardTools} tool(s) in core's outward set; ${counts.packsRead} pack(s) read, ${counts.agentsRead} agent flow(s) read (${counts.agentsWithoutFlow} agent(s) without ${FLOW_REL}); ` +
    `${counts.toolsNamed} named tool(s), ${counts.outwardSteps} of them outward; ${found.size} step(s) off the publish road, ${recorded.length} of them recorded.`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, counts: { ...counts, found: found.size, recorded: recorded.length }, found, notRead };
}
