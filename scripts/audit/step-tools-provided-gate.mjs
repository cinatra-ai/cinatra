/**
 * Step tools check (cinatra#6402, first stage; epic cinatra#5056).
 *
 * THE RULE. Every tool a pinned agent's flow names is provided: by core, or by
 * a connector the agent declares as a dependency. A step that names a tool
 * nothing provides fails at run time without a word: core removed a tool that a
 * pinned agent's send step still named, no check failed, and no mail went out.
 * This check runs over ALL pinned agents on every change. It is the complement
 * of the pin-advance host-tool check (scripts/ci/pin-advance-host-tools.mjs),
 * which reads only the passthrough steps of the pins a change moves.
 *
 * SECOND RULE (cinatra#6431, first stage). Every MODEL step of a pinned agent's
 * flow declares the tools it may use (`metadata.cinatra.tools`; an empty list
 * for a step that needs none). A model step without the list is offered the
 * whole toolbox at run time (the bridge falls back to its default toolbox and
 * offers it unrestricted), so the step's prompt text alone decides which tools
 * it uses. Such a step is a finding of the second rule. It reads the same
 * packs as the first rule and keeps its own recorded list (see "THE LIST").
 *
 * WHAT IT READS (the stated scope of this stage). No word list and no
 * per-extension data in core: the names come from core's own registrations and
 * from the pinned packages' own declarations.
 *   - The pinned packs: both extension locks and `cinatra.devExtensions`, each
 *     pack at its lock's commit, through the shared reading of the pinned packs
 *     (`pinnedPacks`, `packCheckout`, `packFiles`, `readPinnedJson`,
 *     scripts/audit/lib/assert-extensions-cloned.mjs). Only git objects at the
 *     pinned commit are read.
 *   - An AGENT is a pack whose pinned `package.json` says `cinatra.kind`
 *     "agent". Its flow is `cinatra/oas.json` at the pinned commit. Other flow
 *     files of a pack (`cinatra/<other>.json`) are not read.
 *   - A MODEL STEP's tools: for every ApiNode id of the flow (the run's own
 *     traversal, `forEachRunStep`), the list the run allows that step, read by
 *     the run's own reader `findStepToolDeclaration`
 *     (packages/agents/src/validate-oas-runtime-invariants.ts; the run's tool
 *     policy calls it, packages/agents/src/agent-run-serde.ts): the names of
 *     `metadata.cinatra.tools` of the model-bridge steps with that id. A step
 *     whose list the reader refuses is a finding (`<unreadable>`).
 *   - A MODEL STEP WITHOUT A LIST (second rule): an ApiNode with a string `id`
 *     among the steps the run reads (`forEachRunStep`) that the run's own test
 *     `isModelBridgeApiNode` takes for a model step (its url path ends at the
 *     bridge route), whose reading by `findStepToolDeclaration` is `undeclared`
 *     (no model-bridge step with that id carries the key
 *     `metadata.cinatra.tools`). A declared list, an empty list too, passes
 *     this rule. A step that is not a model step (a passthrough step, an input
 *     step, an ApiNode of another route) is not read by it. A model step
 *     without a string `id` is not read (it cannot be named in a list); a model
 *     step in a holder the run does not read steps from is judged by the
 *     runtime invariant OAS-RUNTIME-016, not here. Whether a declared list is
 *     right is the first rule's question and the outward tool check's, not
 *     this rule's.
 *   - A PASSTHROUGH STEP's tool: `data.tool` of every passthrough ApiNode, read
 *     by the pin-advance check's reader `collectPassthroughHostTools`. A step
 *     whose tool cannot be read (a template, a missing name, text that is no
 *     JSON object) is a finding (`<unreadable>`).
 *   - The agent's DECLARED DEPENDENCIES: the `packageName` of each entry of
 *     `cinatra.dependencies` in its pinned `package.json`.
 *
 * WHAT PROVIDES A TOOL.
 *   - For a passthrough step: the passthrough route's allow-list of this tree
 *     (`ALLOWED_TOOLS` in src/app/api/agents/passthrough/route.ts and every set
 *     it spreads), read by the pin-advance check's `readPassthroughAllowlist`.
 *   - For a model step: a tool core registers on its MCP server, read from the
 *     generated authorization inventory src/lib/authz/__generated__/inventory.json:
 *     its rows of the roads "mcp" and "register_ctx" whose registering file is
 *     core's (not under `extensions/`). The inventory's drift test
 *     (src/lib/authz/__tests__/drift-gate.test.ts) holds the file equal to the
 *     registrations in the source, so a tool core stops registering leaves it.
 *     Rows of a pack are never read here.
 *   - For a model step: a built-in tool of the run, named by its kind (for
 *     example "shell", the tool that delivers and reads a skill, and
 *     "container_skills"): the kinds of `STEP_BUILTIN_TOOL_TYPES`, the list the
 *     run's offer filter keeps a built-in tool by (`restrictStepToolOffers`,
 *     packages/llm/src/index.ts), read from that file's syntax tree with the
 *     run's own readers (`loadProduct`). The filter keeps such a tool when the
 *     step's list carries its kind, and only then, so a step that declares a
 *     list and needs its skill names the kind (cinatra#6431).
 *   - For either step: a tool of a CONNECTOR THE AGENT DECLARES. A connector
 *     registers its tools in code at run time; the one static declaration of
 *     them a connector carries is `cinatra.mcpPrimitivePrefixes` of its pinned
 *     `package.json` (cinatra#5317), the starts of the names of the tools it
 *     owns, read by the shared rule (`connectorConnectionDeclarationOf`,
 *     `connectorConnectionProblems`, scripts/extensions/lib/connector-connection-fields.mjs).
 *     A tool is provided when its name starts with a prefix that a pinned
 *     connector the agent declares declares.
 *
 * STATED LIMITS (this stage).
 *   - A connector's tool is matched by its declared NAME PREFIX only, not by
 *     the tool's own name: a connector that declares no prefixes provides no
 *     tool here, and a name under a declared prefix that the connector does not
 *     register passes. Next stage: a static declaration of each connector's
 *     tool names, read at its pin.
 *   - For a passthrough step, a tool outside the allow-list that the route
 *     serves because its registration declares `passthroughStep` is accepted
 *     only under a declared connector's prefix; the registration's
 *     `passthroughStep` itself is not read.
 *   - The step's toolbox (`data.toolbox_ids`, `metadata.cinatra.toolboxes`) is
 *     not read; whether the run authorizes a provided tool is not judged. A
 *     built-in kind passes whether or not the run of that step mounts the tool
 *     (a skill, a web search or a sandbox), and under whichever provider.
 *   - The inner `input.name` of the `extension_tool` passthrough tool (the
 *     pack's own declared tool) is not read; a model step without a tool list
 *     names no tool and is a finding of the second rule only;
 *     `cinatra.consumes` is not read here (scripts/audit/extension-produces-deps-gate.mjs
 *     reads it); a dependency is read only where the agent itself declares it,
 *     not through the dependencies of its dependencies.
 *   - Deliberate disguise is outside the rule: a tool name built at run time
 *     is not seen.
 *
 * AN EMBEDDED COPY (cinatra#6391). An agent may run in its own flow a copy of
 * another agent's flow; the embedded copy check (scripts/audit/embedded-copy-gate.mjs,
 * cinatra#6403) proves such a copy equal to its source except for the
 * differences it declares. A step of a PROVEN COPY is the source's step and is
 * judged as that step: its item is covered exactly when the source step's same
 * item (`<source>: cinatra/oas.json <source step id>`, plus the tool for the
 * first rule) is recorded, and is a new finding otherwise. What is read for it:
 *   - the copies through the embedded copy check's own reading `readCopy`
 *     (nested Flow objects of the agent's `cinatra/oas.json` with a source
 *     record, the source a declared agent dependency pinned by core at the
 *     recorded version, compared by the shared rule
 *     packages/agents/src/embedded-copy-equality.ts) and its declared
 *     differences (`metadata.cinatra.embeddedDifferences`);
 *   - a copy step is an entry of the copy's `$referenced_components` (under the
 *     source step's key, read back from the prefix `<source name>__` as the rule
 *     reads it). It is a proven copy when the comparison finds no undeclared
 *     difference in it, no declared difference of that step lies at, above or
 *     below a place this check reads (`TOOL_READING_PATHS`: `component_type`,
 *     `id`, `name`, `url`, `data`, `metadata.cinatra.tools`; the whole step ""
 *     included), both steps carry a string id, and no other step of the flow
 *     the run reads carries the copy step's id: the copy step must BE the node
 *     the run reads as that step (a copy inside a payload, such as a step's
 *     `data`, is not a runnable copy and exempts nothing).
 *   - Only the source step's item covers a proven copy's item; a recorded item
 *     of the copy itself does not. A copy whose source agent this check does
 *     not judge (it declares a pack that is not checked out) is judged on its
 *     own.
 * Every other step, a copy step that is not proven included, is judged on its
 * own as before. Stated limits: whether a tool of a proven copy's step is
 * provided is judged with the embedding agent's own dependencies (the item is
 * then covered when the source's same item is recorded); a step nested inside
 * a copy's step (a subflow or a wrapped step of it) is judged on its own; the
 * recorded lists are not changed and a copy's item is never added to them.
 *
 * AN ABSENT PACK. A pack pinned only for development that is not checked out
 * is not read and is named on the run; its recorded items are neither new nor
 * gone. An agent that declares such a pack is not judged either (the
 * connector's declaration cannot be read), and is named. A pack of the
 * required lock that is not checked out is a scanner error. So the same list
 * holds for the full pinned set and for the required set alone.
 *
 * THE LIST. `scripts/audit/step-tools-provided-gate.recorded.json`: the
 * findings at the pins when the check landed, each `{ item, issue }`, sorted by
 * item, with the issue that removes it. An item is
 * `<package>: cinatra/oas.json <step id> <tool>`. A finding the list does not
 * hold fails; a listed item of a pack that was read and is gone fails (remove
 * it); an entry without an issue fails. On a pull request's run the list is
 * compared with the base's copy through the floor base guard
 * (scripts/audit/lib/floor-base-guard.mjs, own variable
 * STEP_TOOLS_PROVIDED_BASE): an item the base does not hold is growth and
 * fails. The list may only shrink.
 *
 * THE SECOND LIST. `scripts/audit/step-tools-no-list.recorded.json` (second
 * rule): the model steps without a list at the pins when the rule landed, each
 * `{ item, issue }`, sorted by item. An item is `<package>: cinatra/oas.json <step id>`.
 * A model step without a list that the list does not hold fails; a listed step
 * of a pack that was read that now declares its list, or is gone, fails (remove
 * it from the list); an entry without an issue fails. Same pack rules and same
 * floor base guard, own variable MODEL_STEP_TOOL_LIST_BASE. On the pull request
 * that introduces the file the base does not hold it and it is not compared; on
 * every later run the list may only shrink.
 *
 * WHERE IT RUNS. The check imports core's TypeScript source, so it runs in the
 * root vitest suite (`pnpm test:root`) through its test of record
 * scripts/audit/__tests__/step-tools-provided-gate.test.mjs, and on its own
 * with `pnpm exec vitest run scripts/audit/__tests__/step-tools-provided-gate.test.mjs`.
 * Rules and the list: scripts/audit/extension-coupling-gates.md.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { ScannerError } from "../extensions/lib/conformance-rules.mjs";
import { connectorConnectionDeclarationOf, connectorConnectionProblems } from "../extensions/lib/connector-connection-fields.mjs";
import { collectPassthroughHostTools, readPassthroughAllowlist } from "../ci/pin-advance-host-tools.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "./lib/assert-extensions-cloned.mjs";

export const GATE = "step-tools-provided";
export const ISSUE = "cinatra#6402";
export const GATE_REL = "scripts/audit/step-tools-provided-gate.mjs";
export const LIST_REL = "scripts/audit/step-tools-provided-gate.recorded.json";
export const INVENTORY_REL = "src/lib/authz/__generated__/inventory.json";
export const BASE_VAR = "STEP_TOOLS_PROVIDED_BASE";
export const FLOW_REL = "cinatra/oas.json";
export const BUILTIN_KINDS_REL = "packages/llm/src/index.ts";
export const BUILTIN_KINDS_NAME = "STEP_BUILTIN_TOOL_TYPES";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const MCP_ROADS = new Set(["mcp", "register_ctx"]);
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/;
const UNREADABLE = "<unreadable>";
export const NO_LIST_REL = "scripts/audit/step-tools-no-list.recorded.json";
export const NO_LIST_BASE_VAR = "MODEL_STEP_TOOL_LIST_BASE";
const NO_LIST_GATE = "model-step-tool-list";
const TAG = `[${GATE}]`;
const NO_LIST_REASON = "model step declares no metadata.cinatra.tools, so the run offers it the whole toolbox";

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The run's own readers of a flow's steps. Loaded where the TypeScript sources load (vitest). */
export async function loadProduct() {
  const invariants = await import("../../packages/agents/src/validate-oas-runtime-invariants.ts");
  const copies = await import("./embedded-copy-gate.mjs");
  return {
    forEachRunStep: invariants.forEachRunStep,
    findStepToolDeclaration: invariants.findStepToolDeclaration,
    isModelBridgeApiNode: invariants.isModelBridgeApiNode,
    builtinToolKinds: readBuiltinToolKinds(REPO_ROOT),
    // The embedded copy check's own reading of a copy (cinatra#6403): which nested flow is a copy of which source,
    // its declared differences, and its comparison with the source at core's pin.
    copies: { readCopy: copies.readCopy, readPack: copies.readPack, nestedFlows: copies.nestedFlows, isPrefixedCopy: copies.isPrefixedCopy },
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
 * The built-in tool kinds the run's offer filter keeps by name, read from the syntax tree of `text`: the one
 * declaration `STEP_BUILTIN_TOOL_TYPES = [...]` or `Object.freeze([...])` whose every entry is a text value.
 * Throws a ScannerError on anything else, and on an empty list.
 */
export function readBuiltinToolKindsFromText(text, file = BUILTIN_KINDS_REL) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const decls = [];
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === BUILTIN_KINDS_NAME) decls.push(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (decls.length !== 1) throw new ScannerError(`${file} declares ${BUILTIN_KINDS_NAME} ${decls.length} times; the reader needs exactly one declaration`);
  let init = decls[0].initializer && unwrap(decls[0].initializer);
  if (init && ts.isCallExpression(init) && init.arguments.length === 1 && ts.isPropertyAccessExpression(init.expression) &&
      ts.isIdentifier(init.expression.expression) && init.expression.expression.text === "Object" && init.expression.name.text === "freeze") {
    init = unwrap(init.arguments[0]);
  }
  if (!init || !ts.isArrayLiteralExpression(init)) throw new ScannerError(`${BUILTIN_KINDS_NAME} in ${file} is not a list written in place`);
  const kinds = new Set();
  for (const el of init.elements) {
    const e = unwrap(el);
    if (!ts.isStringLiteral(e) && !ts.isNoSubstitutionTemplateLiteral(e)) {
      throw new ScannerError(`an entry of ${BUILTIN_KINDS_NAME} in ${file} is not a text value the reader can read (line ${sf.getLineAndCharacterOfPosition(el.getStart(sf)).line + 1})`);
    }
    kinds.add(e.text);
  }
  if (kinds.size === 0) throw new ScannerError(`${BUILTIN_KINDS_NAME} in ${file} names no kind; refusing to pass vacuously`);
  return kinds;
}

/** The built-in tool kinds of the offer filter in the tree at `root`. */
export function readBuiltinToolKinds(root) {
  let text;
  try {
    text = readFileSync(join(root, BUILTIN_KINDS_REL), "utf8");
  } catch (e) {
    throw new ScannerError(`cannot read ${BUILTIN_KINDS_REL}: ${e?.message ?? e}`);
  }
  return readBuiltinToolKindsFromText(text);
}

/** The tools core registers on its MCP server: the core rows of the roads "mcp" and "register_ctx" of the generated inventory. */
export function readCoreMcpTools(root) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(join(root, INVENTORY_REL), "utf8"));
  } catch (e) {
    throw new ScannerError(`cannot read ${INVENTORY_REL}: ${e?.message ?? e}`);
  }
  if (!isPlainObject(raw) || !Array.isArray(raw.primitives)) throw new ScannerError(`${INVENTORY_REL} carries no primitives array`);
  const names = new Set();
  for (const row of raw.primitives) {
    if (!isPlainObject(row) || typeof row.primitiveName !== "string" || typeof row.file !== "string" || typeof row.road !== "string") {
      throw new ScannerError(`${INVENTORY_REL} holds a row without a primitiveName, file and road: ${JSON.stringify(row)}`);
    }
    if (MCP_ROADS.has(row.road) && !row.file.startsWith("extensions/")) names.add(row.primitiveName);
  }
  if (names.size === 0) throw new ScannerError(`${INVENTORY_REL} records no tool that core registers on its MCP server; refusing to pass vacuously`);
  return names;
}

/** The passthrough allow-list of the tree at `root`, through the pin-advance check's reader. */
function readPassthroughTools(root) {
  try {
    return readPassthroughAllowlist(root);
  } catch (e) {
    throw new ScannerError(`cannot read the passthrough allow-list: ${e?.message ?? e}`);
  }
}

/** The prefixes a connector manifest declares: a list, or null when it declares none. Throws on a declaration the shared rule refuses. */
export function declaredPrefixes(name, pkg) {
  const declaration = connectorConnectionDeclarationOf("connector", pkg?.cinatra);
  const problems = connectorConnectionProblems(declaration, name);
  if (problems.length) throw new ScannerError(`the connector ${name} declares fields the shared rule refuses: ${problems.join(" ")}`);
  if (!declaration || !Object.prototype.hasOwnProperty.call(declaration, "mcpPrimitivePrefixes")) return null;
  return [...declaration.mcpPrimitivePrefixes];
}

/** The package names an agent declares in `cinatra.dependencies`. Throws on an entry without a package name. */
export function declaredDependencies(name, pkg) {
  const deps = pkg?.cinatra?.dependencies;
  if (deps === undefined) return [];
  if (!Array.isArray(deps)) throw new ScannerError(`${name}: cinatra.dependencies is not a list`);
  return deps.map((d) => {
    if (!isPlainObject(d) || typeof d.packageName !== "string" || d.packageName === "") {
      throw new ScannerError(`${name}: an entry of cinatra.dependencies names no packageName: ${JSON.stringify(d)}`);
    }
    return d.packageName;
  });
}

/**
 * Every tool a flow names: `{ kind: "model"|"passthrough", stepId, tool, reason? }`, distinct by kind, step and tool.
 * Also `withoutList`, the sorted ids of the model steps the run's reader finds without a declared list (second
 * rule), and the counts: `modelSteps` (model steps with a readable or refused list), `modelStepsWithoutList`
 * (the same ids) and `otherApiSteps` (ApiNodes that are not model steps).
 */
export function namedTools(product, flow) {
  const out = [];
  const seen = new Set();
  const add = (entry) => {
    const key = `${entry.kind}\u0000${entry.stepId}\u0000${entry.tool}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };
  const ids = new Set();
  const modelIds = new Set();
  product.forEachRunStep(flow, ({ node, id }) => {
    if (node.component_type !== "ApiNode" || id === null) return;
    ids.add(id);
    if (product.isModelBridgeApiNode(node)) modelIds.add(id);
  });
  let modelSteps = 0;
  const withoutList = [];
  let otherApiSteps = 0;
  for (const id of [...ids].sort()) {
    const reading = product.findStepToolDeclaration(flow, id);
    if (reading.kind === "declared") {
      modelSteps += 1;
      for (const tool of reading.tools) add({ kind: "model", stepId: id, tool });
    } else if (reading.kind === "invalid") {
      modelSteps += 1;
      add({ kind: "model", stepId: id, tool: UNREADABLE, reason: `its tool list cannot be read (${reading.reason})` });
    } else if (modelIds.has(id)) withoutList.push(id);
    else otherApiSteps += 1;
  }
  for (const call of collectPassthroughHostTools(flow)) {
    if (call.tool === null) add({ kind: "passthrough", stepId: call.nodeId, tool: UNREADABLE, reason: `its tool cannot be read (${call.unreadable})` });
    else add({ kind: "passthrough", stepId: call.nodeId, tool: call.tool });
  }
  return { tools: out, modelSteps, modelStepsWithoutList: withoutList.length, otherApiSteps, withoutList };
}

function requiredNames(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
    return new Set((lock?.packages ?? []).map((p) => p?.packageName));
  } catch (e) {
    throw new ScannerError(`cannot read ${REQUIRED_LOCK}: ${e?.message ?? e}`);
  }
}

const startsWithAny = (tool, prefixes) => prefixes.some((p) => tool.startsWith(p));

/**
 * The places of a step that this check's readers read: whether it is a step and of which kind (`component_type`,
 * `url`), its name (`id`, and `name` where a passthrough step has no id), its passthrough tool (`data`) and its
 * model tool list (`metadata.cinatra.tools`). A declared difference of an embedded copy at, above or below one of
 * them changes what this check reads, so such a copy step is judged on its own.
 */
export const TOOL_READING_PATHS = Object.freeze(["/component_type", "/id", "/name", "/url", "/data", "/metadata/cinatra/tools"]);
export const touchesToolReading = (path) => path === "" || TOOL_READING_PATHS.some((r) => r === path || r.startsWith(`${path}/`) || path.startsWith(`${r}/`));

/**
 * The steps of an agent's flow that are a PROVEN COPY of a source agent's step: `Map<copy step id, { source,
 * sourceStepId }>`. A copy is read by the embedded copy check's own reading (`readCopy`,
 * scripts/audit/embedded-copy-gate.mjs): a nested flow with a source record whose source is a declared agent
 * dependency pinned by core at the recorded version, compared with that source by the shared rule. A step of such a
 * copy (an entry of its `$referenced_components`, under its source step's key, read back from the prefix the way
 * the rule reads it) is a proven copy of the source step when the comparison finds no undeclared difference in it,
 * no declared difference of that step touches what this check reads (`touchesToolReading`), both steps carry a
 * string id, and no other step of the agent's flow that the run reads carries the copy step's id. Anything else
 * (a copy without a record, a record problem, another version, a source not checked out) is no proven copy.
 */
export function provenCopySteps(product, flow, ctx, judgedSources = null) {
  const { readCopy, nestedFlows, isPrefixedCopy } = product.copies;
  // Every node the run reads as a step, by id: a copy step counts only when it IS the one step of its id that the
  // run reads (the same node), so a copy inside a payload (which the run does not read) exempts nothing.
  const runNodes = new Map();
  product.forEachRunStep(flow, ({ node, id }) => {
    if (id === null) return;
    if (!runNodes.has(id)) runNodes.set(id, []);
    runNodes.get(id).push(node);
  });
  const out = new Map();
  for (const copy of nestedFlows(flow)) {
    const reading = readCopy(copy, ctx);
    if (reading.kind !== "compared") continue;
    if (judgedSources && !judgedSources.has(reading.source)) continue;
    const copySteps = isPlainObject(copy.$referenced_components) ? copy.$referenced_components : {};
    const sourceSteps = isPlainObject(reading.sourceFlow?.$referenced_components) ? reading.sourceFlow.$referenced_components : {};
    const prefixed = isPrefixedCopy(copySteps, reading.prefix);
    for (const [step, sourceNode] of Object.entries(sourceSteps)) {
      const key = prefixed ? `${reading.prefix}${step}` : step;
      if (!Object.hasOwn(copySteps, key)) continue;
      const copyNode = copySteps[key];
      if (!isPlainObject(copyNode) || !isPlainObject(sourceNode)) continue;
      if (reading.result.found.some((d) => d.step === step)) continue;
      if (reading.declarations.some((d) => d.step === step && touchesToolReading(d.path))) continue;
      if (typeof copyNode.id !== "string" || copyNode.id === "" || typeof sourceNode.id !== "string" || sourceNode.id === "") continue;
      const nodes = runNodes.get(copyNode.id) ?? [];
      if (nodes.length !== 1 || nodes[0] !== copyNode) continue;
      out.set(copyNode.id, { source: reading.source, sourceStepId: sourceNode.id });
    }
  }
  return out;
}

/**
 * Judge one named tool. Returns null when it is provided, else the reason.
 * `connectors` maps every read connector to its declared prefixes (or null).
 */
export function judgeTool({ kind, tool, reason }, { passthrough, coreMcp, declared, connectors, builtinKinds = new Set() }) {
  if (tool === UNREADABLE) return reason;
  if (kind === "model" && builtinKinds.has(tool)) return null;
  const declaredConnectors = declared.filter((d) => connectors.has(d));
  if (declaredConnectors.some((d) => startsWithAny(tool, connectors.get(d) ?? []))) return null;
  if (kind === "passthrough" && passthrough.has(tool)) return null;
  if (kind === "model" && coreMcp.has(tool)) return null;
  const core = kind === "passthrough" ? "the passthrough allow-list does not carry it" : "core does not register it on its MCP server";
  // Only what the check reads: a declared prefix of a connector the agent does not declare matches the name. Who
  // registers the tool is not read (a connector registers in code), so the line names the prefix, not a provider.
  const matching = [...new Set([...connectors].flatMap(([, prefixes]) => (prefixes ?? []).filter((p) => tool.startsWith(p))))].sort();
  if (matching.length) {
    const which = matching.map((p) => `\`${p}\``).join(", ");
    return `${core}; a connector that declares the prefix ${which} is not declared by the agent`;
  }
  const silent = declaredConnectors.filter((d) => connectors.get(d) === null);
  const why = silent.length ? ` (${silent.join(", ")} declare${silent.length > 1 ? "" : "s"} no cinatra.mcpPrimitivePrefixes)` : "";
  return `${core}, and no connector the agent declares claims it by a declared prefix${why}`;
}

/**
 * Scan the pinned packs. Returns `{ found, noList, notRead, notJudged, counts }`;
 * `found` maps each item (`<package>: cinatra/oas.json <step> <tool>`) to its reason,
 * `noList` each model step without a list (`<package>: cinatra/oas.json <step>`).
 */
export function scan(root, product) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const passthrough = readPassthroughTools(root);
  const coreMcp = readCoreMcpTools(root);
  const builtinKinds = product.builtinToolKinds;
  if (!(builtinKinds instanceof Set) || builtinKinds.size === 0) throw new ScannerError("the run's readers carry no built-in tool kinds (loadProduct)");
  if (typeof product.copies?.readCopy !== "function") throw new ScannerError("the readers carry no reading of an embedded copy (loadProduct)");
  const required = requiredNames(root);
  const pinned = pinnedPacks(root);
  const pinnedNames = new Set(pinned.map((p) => p.name));
  const packs = new Map();
  const notRead = [];
  for (const { name, sha } of pinned) {
    if (!existsSync(join(root, "extensions", name.slice(1)))) {
      if (required.has(name)) throw new ScannerError(`the pack ${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { dir, rel } = packCheckout(root, name, sha);
    const entries = new Map(packFiles(dir, sha, rel).map((e) => [e.rel, e]));
    const pkg = readPinnedJson(dir, sha, entries.get("package.json"), `${rel}/package.json`);
    packs.set(name, { sha, dir, rel, entries, pkg });
  }
  const connectors = new Map();
  for (const [name, p] of packs) if (p.pkg?.cinatra?.kind === "connector") connectors.set(name, declaredPrefixes(name, p.pkg));
  const pins = new Map(pinned.map((p) => [p.name, p.sha]));
  const copyPacks = new Map();
  const copyContext = (name, pkg) => ({
    name,
    pkg,
    pins,
    required,
    present: (n) => existsSync(join(root, "extensions", n.slice(1))),
    packOf: (n) => {
      if (!copyPacks.has(n)) copyPacks.set(n, product.copies.readPack(root, n, pins.get(n)));
      return copyPacks.get(n);
    },
  });
  // Each item of a proven copy's step: the same item of its source step (`<source>: cinatra/oas.json <source step>`).
  const copySource = new Map();
  // The source agents this check judges (an agent with its flow that declares no pack that is not checked out): a
  // copy of any other source is judged on its own, as the source's items are not read.
  const judgedSources = new Set(
    [...packs].filter(([n, p]) => p.pkg?.cinatra?.kind === "agent" && p.entries.has(FLOW_REL) && !declaredDependencies(n, p.pkg).some((d) => pinnedNames.has(d) && !packs.has(d))).map(([n]) => n),
  );

  const found = new Map();
  const noList = new Map();
  const notJudged = [];
  const counts = { packsRead: packs.size, agentsRead: 0, agentsWithoutFlow: 0, modelSteps: 0, modelStepsWithoutList: 0, otherApiSteps: 0, toolsNamed: 0 };
  for (const [name, p] of packs) {
    if (p.pkg?.cinatra?.kind !== "agent") continue;
    const declared = declaredDependencies(name, p.pkg);
    const absent = declared.filter((d) => pinnedNames.has(d) && !packs.has(d));
    if (absent.length) {
      notJudged.push(`${name} (declares ${absent.join(", ")}, not checked out)`);
      continue;
    }
    const flowEntry = p.entries.get(FLOW_REL);
    if (!flowEntry) {
      counts.agentsWithoutFlow += 1;
      continue;
    }
    const flow = readPinnedJson(p.dir, p.sha, flowEntry, `${p.rel}/${FLOW_REL}`);
    counts.agentsRead += 1;
    const { tools, modelSteps, modelStepsWithoutList, otherApiSteps, withoutList } = namedTools(product, flow);
    counts.modelSteps += modelSteps;
    counts.modelStepsWithoutList += modelStepsWithoutList;
    counts.otherApiSteps += otherApiSteps;
    counts.toolsNamed += tools.length;
    const copies = provenCopySteps(product, flow, copyContext(name, p.pkg), judgedSources);
    const sourceItem = (stepId) => {
      const c = copies.get(stepId);
      return c ? `${c.source}: ${FLOW_REL} ${c.sourceStepId}` : null;
    };
    for (const id of withoutList) {
      const item = `${name}: ${FLOW_REL} ${id}`;
      noList.set(item, NO_LIST_REASON);
      if (sourceItem(id)) copySource.set(item, sourceItem(id));
    }
    for (const t of tools) {
      const why = judgeTool(t, { passthrough, coreMcp, declared, connectors, builtinKinds });
      if (why === null) continue;
      const item = `${name}: ${FLOW_REL} ${t.stepId} ${t.tool}`;
      found.set(item, `${t.kind} step: ${why}`);
      if (sourceItem(t.stepId)) copySource.set(item, `${sourceItem(t.stepId)} ${t.tool}`);
    }
  }
  return { found, noList, copySource, notRead: notRead.sort(), notJudged: notJudged.sort(), counts };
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
 * `{ ok, lines, counts, found, notRead, notJudged }`; never throws for a finding.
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
  let noListed;
  try {
    noListed = parseList(readFileSync(join(repoRoot, NO_LIST_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${NO_LIST_REL} is not a readable list: ${e?.message ?? e}`], counts: null };
  }
  try {
    scanned = scan(repoRoot, product ?? (await loadProduct()));
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { found, noList, copySource, notRead, notJudged, counts } = scanned;
  let ok = true;

  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: list, parse: parseList, grown: listGrowth, repoRoot, env });
  let guardOk = guard.ok;
  const notOnBaseAt = (ref) => (path) => {
    const read = readFileAtBase(repoRoot, ref, path);
    return !read.ok && read.reason.includes("is not on the base");
  };
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = notOnBaseAt(guard.ref);
    if (notOnBase(GATE_REL) && notOnBase(LIST_REL)) {
      guardOk = true;
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${LIST_REL} (the change that introduces the check); the list is not compared on this run.`);
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);
  ok &&= guardOk;

  const noListGuard = compareFloorWithBase({ gate: NO_LIST_GATE, envVar: NO_LIST_BASE_VAR, floorPath: NO_LIST_REL, headFloor: noListed, parse: parseList, grown: listGrowth, repoRoot, env });
  let noListGuardOk = noListGuard.ok;
  if (!noListGuard.ok && noListGuard.status === "unreadable" && noListGuard.ref && notOnBaseAt(noListGuard.ref)(NO_LIST_REL)) {
    noListGuardOk = true;
    lines.push(`${TAG} floor base guard: the base "${noListGuard.ref}" does not hold ${NO_LIST_REL} (the change that introduces the second rule); that list is not compared on this run.`);
  }
  if (noListGuard.ok || !noListGuardOk) lines.push(...noListGuard.lines);
  ok &&= noListGuardOk;

  const skip = new Set([...notRead, ...notJudged.map((n) => n.slice(0, n.indexOf(" ")))]);
  // A proven copy's step is its source's step: covered exactly when the source's same item is recorded.
  // Only the source's item covers it; a recorded item of the copy itself does not.
  const coveredBy = (set) => (i) => (copySource.has(i) ? set.has(copySource.get(i)) : set.has(i));
  const copyNote = (i) => (copySource.has(i) ? ` (a proven copy of ${copySource.get(i)})` : "");
  const listed = new Set(list.items);
  const isListed = coveredBy(listed);
  const fresh = [...found.keys()].sort().filter((i) => !isListed(i));
  const stale = list.items.filter((i) => !found.has(i) && !skip.has(packOf(i)));
  if (fresh.length) {
    lines.push(`${TAG} FAIL — a pinned agent's step names a tool that nothing provides (core, or a connector the agent declares as a dependency):`, ...fresh.map((i) => `  + ${i} — ${found.get(i)}`));
  }
  if (stale.length) lines.push(`${TAG} FAIL — recorded items that are gone (remove them from ${LIST_REL}):`, ...stale.map((i) => `  - ${i}`));
  ok &&= fresh.length + stale.length === 0;
  const recorded = [...found.keys()].sort().filter(isListed);
  if (recorded.length) lines.push(`${TAG} recorded (each with its issue in ${LIST_REL}):`, ...recorded.map((i) => `  = ${i} — ${found.get(i)}${copyNote(i)}`));

  const noListedSet = new Set(noListed.items);
  const isNoListed = coveredBy(noListedSet);
  const freshNoList = [...noList.keys()].sort().filter((i) => !isNoListed(i));
  const staleNoList = noListed.items.filter((i) => !noList.has(i) && !skip.has(packOf(i)));
  if (freshNoList.length) {
    lines.push(`${TAG} FAIL — a model step of a pinned agent declares no tool list (add metadata.cinatra.tools to the step, an empty list for a step that needs no tool; without it the run offers the step the whole toolbox):`, ...freshNoList.map((i) => `  + ${i} — ${noList.get(i)}`));
  }
  if (staleNoList.length) {
    lines.push(`${TAG} FAIL — recorded model steps that now declare their tool list, or are gone (remove it from ${NO_LIST_REL}):`, ...staleNoList.map((i) => `  - ${i}`));
  }
  ok &&= freshNoList.length + staleNoList.length === 0;
  const recordedNoList = [...noList.keys()].sort().filter(isNoListed);
  if (recordedNoList.length) lines.push(`${TAG} recorded model steps without a tool list (each with its issue in ${NO_LIST_REL}):`, ...recordedNoList.map((i) => `  = ${i}${copyNote(i)}`));

  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; their recorded items are not judged.`);
  if (notJudged.length) lines.push(`${TAG} not judged (an agent that declares a pack that is not checked out): ${notJudged.join("; ")}.`);
  const summary =
    `${counts.packsRead} pack(s) read, ${counts.agentsRead} agent flow(s) read (${counts.agentsWithoutFlow} agent(s) without ${FLOW_REL}); ` +
    `${counts.toolsNamed} named tool(s), ${counts.modelSteps} model step(s) with a tool list, ${counts.modelStepsWithoutList} model step(s) without one, ${counts.otherApiSteps} other ApiNode step(s) (passthrough steps and the like); ` +
    `${found.size} tool(s) nothing provides, ${recorded.length} of them recorded; ${noList.size} model step(s) without a tool list, ${recordedNoList.length} of them recorded.`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, counts: { ...counts, found: found.size, recorded: recorded.length, noList: noList.size, noListRecorded: recordedNoList.length }, found, noList, notRead, notJudged };
}
