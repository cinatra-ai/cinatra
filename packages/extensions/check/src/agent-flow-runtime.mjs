// What the runtime of the flows refuses when it loads or runs an agent's flow document
// (cinatra/oas.json), read from the document alone: OAS-RUNTIME-001 to 005 and
// the input gates of OAS-RUNTIME-013. The app's authoring roads refuse by them
// (packages/agents/src/validate-oas-runtime-invariants.ts, which describes each
// code), and the check of a file list and the CI gate report them as errors; no
// installation refuses by them (cinatra#7019).

import { gateLabel } from "./agent-flow.mjs";
import { brokenEdgeReaderOf, flowInputsOf, GATE_INPUT_TITLE_RE, inferPlaceholderSet, isPlainObject, isPythonTruthy, listedCallsOf, PYTHON_SPACE, startOutputsOf, walkComponentObjects } from "./agent-flow-graph.mjs";
import { shortened } from "./agent-flow-inputs.mjs";

/** @typedef {import("./agent-flow.mjs").FlowFinding} FlowFinding */
/** @typedef {import("./agent-flow-graph.mjs").FlowComponent} FlowComponent */

// The tags of a raw block, as Jinja reads them.
const RAW_TAG = new RegExp(`\\{%[-+]?${PYTHON_SPACE}*raw${PYTHON_SPACE}*-?%\\}`, "y");
const END_RAW_TAG = new RegExp(`\\{%[-+]?${PYTHON_SPACE}*endraw${PYTHON_SPACE}*[-+]?%\\}`, "g");

// JS-style ternary inside Jinja `{{ ... }}` placeholders is broken twice:
// (a) Jinja conditional syntax uses `if/else`, not `? :`; (b) the names
// inside the ternary are invisible to the placeholder regex above.
//
// Jinja has no `?` outside a quoted text, so only a `?` and a later `:` that both
// stand outside quoted texts are a ternary. Nothing decides on the raw text before
// that. The texts come from untrusted authors, so the time stays linear in their
// length: no regex that backtracks, and no part is read again for each opening.
/**
 * The first placeholder with a ternary. The text is parted as Jinja parts it, into
 * placeholders, statements, comments and raw blocks, so a `{{` in a quoted text of a
 * statement opens nothing. Once one of them never ends, Jinja refuses the whole text;
 * from there on each `{{` ends at its first `}`, which must be a `}}`, and a quote sign
 * has its partner before that.
 * @param {string} text
 * @returns {string | null}
 */
function findJsTernaryPlaceholder(text) {
  /** @type {Set<string>} */
  const alone = new Set();
  let at = 0;
  for (;;) {
    const open = indexOfOpening(text, at);
    if (open === -1) return null;
    const { end, ternary } = readPart(text, open, alone);
    if (end === -1) {
      at = open;
      break;
    }
    if (ternary) return text.slice(open, end);
    at = end;
  }
  for (;;) {
    const open = text.indexOf("{{", at);
    const brace = open === -1 ? -1 : text.indexOf("}", open + 2);
    if (brace === -1) return null;
    const closed = text[brace + 1] === "}";
    if (closed && readExpression(text.slice(open + 2, brace), 0, "}", new Set()).ternary) return text.slice(open, brace + 2);
    at = closed ? brace + 2 : brace;
  }
}

/**
 * @param {string} text
 * @param {number} from
 * @returns {number} the place of the next `{{`, `{%` or `{#`, or -1
 */
function indexOfOpening(text, from) {
  const opening = /\{[{%#]/g;
  opening.lastIndex = from;
  return opening.exec(text)?.index ?? -1;
}

/**
 * Reads the placeholder, statement, comment or raw block that opens at `open`.
 * @param {string} text
 * @param {number} open
 * @param {Set<string>} alone
 * @returns {{ end: number, ternary: boolean }} the place behind it, -1 when it never ends
 */
function readPart(text, open, alone) {
  if (text[open + 1] === "{") return readExpression(text, open + 2, "}", alone);
  if (text[open + 1] === "#") {
    const close = text.indexOf("#}", open + 2);
    return { end: close === -1 ? -1 : close + 2, ternary: false };
  }
  RAW_TAG.lastIndex = open;
  if (!RAW_TAG.test(text)) return { end: readExpression(text, open + 2, "%", alone).end, ternary: false };
  END_RAW_TAG.lastIndex = RAW_TAG.lastIndex;
  return { end: END_RAW_TAG.test(text) ? END_RAW_TAG.lastIndex : -1, ternary: false };
}

/**
 * Reads from `start` to behind the `}}` or `%}` that ends the expression: the first one
 * outside a quoted text and outside braces that are still open, so
 * `{{ ready ? {} : fallback }}` is one placeholder. Jinja has no backtick: a text
 * between two of them belongs to the other language and can hold a ternary, but no end.
 * The time is linear: a sign is read once more for each of the three quote signs without
 * a partner, and once more between backticks.
 * @param {string} text
 * @param {number} start
 * @param {"}" | "%"} close - what stands before the last brace
 * @param {Set<string>} alone - quote signs without a partner in the rest of the text; they count as a letter
 * @returns {{ end: number, ternary: boolean }} `end` is -1 when it never ends
 */
function readExpression(text, start, close, alone) {
  let depth = 0;
  let question = false;
  let ternary = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if ((c === "'" || c === '"' || c === "`") && !alone.has(c)) {
      const end = endOfQuoted(text, i);
      if (end === -1) alone.add(c);
      else {
        for (; c === "`" && i < end; i++) {
          if (text[i] === "?") question = true;
          else if (text[i] === ":" && question) ternary = true;
        }
        i = end;
      }
    } else if (c === "{") depth++;
    else if (c === "}" && depth > 0) depth--;
    else if (c === close && depth === 0 && text[i + 1] === "}") return { end: i + 2, ternary };
    else if (c === "?") question = true;
    else if (c === ":" && question) ternary = true;
  }
  return { end: -1, ternary };
}

/**
 * @param {string} text
 * @param {number} start - the place of the opening quote sign
 * @returns {number} the place of the closing one, or -1
 */
function endOfQuoted(text, start) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === text[start]) return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Invariant 1 — ApiNode placeholder/inputs parity (OAS-RUNTIME-001).
// ---------------------------------------------------------------------------

/**
 * @param {FlowComponent} flow
 * @returns {FlowFinding[]}
 */
export function scanApiNodePlaceholderInputsParity(flow) {
  /** @type {FlowFinding[]} */
  const findings = [];
  for (const node of flow.apiNodes) {
    // Parity only applies when `inputs` is explicitly declared on the
    // ApiNode. If absent, pyagentspec auto-infers every placeholder name
    // as a string input — no parity check is meaningful.
    if (!node.inputsExplicit) continue;
    const inferredPlaceholders = inferPlaceholderSet(node.placeholderSourceText);
    const declared = new Set(node.inputTitles);

    const missing = setDiff(inferredPlaceholders, declared);
    const extra = setDiff(declared, inferredPlaceholders);

    if (missing.size > 0) {
      findings.push({
        code: "OAS-RUNTIME-001",
        severity: "blocker",
        message:
          `ApiNode "${node.id}" references {{ ${[...missing].join(" }}, {{ ")} }} ` +
          `via url/http_method/api_spec_uri/data/query_params/headers but does not declare ` +
          `[${[...missing].map((t) => `"${t}"`).join(", ")}] in inputs[]. ` +
          `pyagentspec will reject this at mount: ` +
          `"received a property titled '<name>' but expected only properties with the titles: [...]". ` +
          `Either add the missing input(s) to the ApiNode inputs[], or remove ` +
          `the unmatched {{ ... }} placeholder(s) from the template body. ` +
          `(Filtered placeholders like {{ x | tojson }} are invisible to ` +
          `pyagentspec's regex — use a {# pyagentspec-input-hint: {{ name }} #} ` +
          `comment sentinel to expose the names while preserving the filter; ` +
          `see docs/developing-agents.md.)`,
        location: `$referenced_components.${node.id} (Flow "${flow.flowId}")`,
        source: "deterministic",
      });
    }
    if (extra.size > 0) {
      findings.push({
        code: "OAS-RUNTIME-001",
        severity: "blocker",
        message:
          `ApiNode "${node.id}" declares ` +
          `[${[...extra].map((t) => `"${t}"`).join(", ")}] in inputs[] but ` +
          `the template body has no matching bare {{ name }} placeholder for ` +
          `${[...extra].map((t) => `"${t}"`).join(" / ")}. pyagentspec will reject ` +
          `this at mount: "ApiNode component received a property titled '<name>' " +
          "but expected only properties with the titles: [...]". Either remove ` +
          `the dead input(s) from inputs[], OR if the value is actually used ` +
          `via a filter (e.g. {{ ${[...extra][0]} | tojson }}), add a ` +
          `{# pyagentspec-input-hint: {{ ${[...extra][0]} }} #} comment sentinel ` +
          `to the template body. (Comment sentinels are invisible at render time ` +
          `but match pyagentspec's regex; see docs/developing-agents.md.)`,
        location: `$referenced_components.${node.id} (Flow "${flow.flowId}")`,
        source: "deterministic",
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Invariant 2 — JS-ternary placeholders (OAS-RUNTIME-002).
// ---------------------------------------------------------------------------

/**
 * @param {Record<string, unknown>} parsed
 * @returns {FlowFinding[]}
 */
export function scanForJsTernaryPlaceholders(parsed) {
  /** @type {FlowFinding[]} */
  const findings = [];
  walkStrings(parsed, (text, path) => {
    const match = findJsTernaryPlaceholder(text);
    if (match !== null) {
      findings.push({
        code: "OAS-RUNTIME-002",
        severity: "blocker",
        message:
          `Found JS-style ternary inside Jinja placeholder at ${path}: ` +
          `"${shortened(match)}". This is broken twice — (a) Jinja conditional ` +
          `syntax uses {{ a if cond else b }}, not the JS \`? :\` form, ` +
          `so rendering raises a TemplateSyntaxError at runtime; (b) the ` +
          `names inside the ternary are invisible to pyagentspec's ` +
          `placeholder regex, so inputs declared in inputs[] will look ` +
          `"extra" and pyagentspec will reject the ApiNode at mount. ` +
          `Rewrite as {{ ' Title: ' + title if title else '' }} and (if ` +
          `the variable is still declared in inputs[]) add a ` +
          `{# pyagentspec-input-hint: {{ name }} #} comment sentinel. See ` +
          `docs/developing-agents.md.`,
        location: path,
        source: "deterministic",
      });
    }
  });
  return findings;
}

// ---------------------------------------------------------------------------
// Invariant 3 — FloatProperty integer-default mismatch (OAS-RUNTIME-003).
// ---------------------------------------------------------------------------

/**
 * @param {Record<string, unknown>} parsed
 * @returns {FlowFinding[]}
 */
export function scanForFloatPropertyIntegerDefault(parsed) {
  /** @type {FlowFinding[]} */
  const findings = [];
  walkPropertyDescriptors(parsed, (descriptor, path) => {
    if (descriptor.type !== "number") return;
    if (!("default" in descriptor)) return;
    const d = descriptor.default;
    if (typeof d !== "number") return;
    if (!Number.isInteger(d)) return;
    const title =
      typeof descriptor.title === "string" ? descriptor.title : "<unknown>";
    findings.push({
      code: "OAS-RUNTIME-003",
      severity: "blocker",
      message:
        `Property "${title}" at ${path} declares "type":"number" with an ` +
        `integer literal default (${d}). pyagentspec maps "type":"number" ` +
        `to FloatProperty, and constructing FloatProperty(default_value=${d}) ` +
        `with an integer literal raises "Error when initializing: ` +
        `FloatProperty(...)" at mount. Change "type":"integer" (preferred ` +
        `when the field semantically holds a count), or supply a ` +
        `default with a fraction (e.g. 0.5). Applies to inputs[], outputs[], EndNode ` +
        `passthroughs, and ApiNode inputs/outputs equally — a single ` +
        `missed location is enough to fail the mount. See docs/developing-agents.md.`,
      location: path,
      source: "deterministic",
    });
  });
  return findings;
}

// ---------------------------------------------------------------------------
// Invariant 4 — agent_run_id propagation (OAS-RUNTIME-004).
// ---------------------------------------------------------------------------

/** @type {WeakMap<FlowComponent["apiNodes"][number], { uses: boolean, declares: boolean }>} */
const runIdReadings = new WeakMap();

/**
 * Whether a placeholder of the call is agent_run_id, and whether its inputs declare it.
 * A call that many flows list is read once.
 * @param {FlowComponent["apiNodes"][number]} node
 * @returns {{ uses: boolean, declares: boolean }}
 */
function runIdOf(node) {
  const reading = runIdReadings.get(node) ?? {
    uses: inferPlaceholderSet(node.placeholderSourceText).has("agent_run_id"),
    declares: node.inputTitles.includes("agent_run_id"),
  };
  runIdReadings.set(node, reading);
  return reading;
}

/**
 * @param {FlowComponent} flow
 * @returns {FlowFinding[]}
 */
export function scanAgentRunIdPropagation(flow) {
  /** @type {FlowFinding[]} */
  const findings = [];
  const startOutputs = startOutputsOf(flow);
  const flowInputs = flowInputsOf(flow);
  // The lists stand in the finding of each step, so they are written once and kept short.
  const lists = `Flow inputs: [${shortList(flowInputs)}]. StartNode outputs: [${shortList(startOutputs)}].`;
  /** @type {Map<string, FlowComponent["dfes"]>} */
  const runIdEdges = new Map();
  for (const edge of flow.dfes) {
    if (edge.destinationInput === "agent_run_id") addTo(runIdEdges, edge.destinationNodeRef, edge);
  }
  // A call gets its values from the edges of the flow that lists it, so it is judged there.
  for (const node of listedCallsOf(flow)) {
    const runId = runIdOf(node);
    if (!runId.uses) continue;
    const id = shortened(node.id);

    // Two runtime-valid shapes:
    //   (a) Canonical email-outreach pattern:
    //       Flow.inputs has `cinatra_run_id`,
    //       StartNode.inputs has `cinatra_run_id`,
    //       a DFE maps start.cinatra_run_id → <node.id>.agent_run_id,
    //       ApiNode.inputs declares `agent_run_id`.
    //   (b) Legacy direct shape:
    //       Flow.inputs has `agent_run_id`,
    //       StartNode.inputs has `agent_run_id`,
    //       a DFE maps start.agent_run_id → <node.id>.agent_run_id,
    //       ApiNode.inputs declares `agent_run_id`.
    // We accept either at runtime; both work with execution.ts cinatra_run_id
    // injection because legacy agents are still mounted by the existing
    // bridge wiring. This validator catches BROKEN propagation only.

    // Step 1: if inputs[] is explicitly declared, agent_run_id must be in it.
    // (When inputs[] is absent, pyagentspec auto-infers agent_run_id as a
    // string input — no declaration is required.)
    if (node.inputsExplicit && !runId.declares) {
      findings.push({
        code: "OAS-RUNTIME-004",
        severity: "blocker",
        message:
          `ApiNode "${id}" references {{ agent_run_id }} in its template ` +
          `body but does not declare "agent_run_id" in inputs[]. ` +
          `pyagentspec will reject this at mount with the same "expected only ` +
          `properties with the titles: [...]" error as a normal parity break ` +
          `(OAS-RUNTIME-001). Add { "title": "agent_run_id", "type": "string" } ` +
          `to the ApiNode inputs[], and ensure a DataFlowEdge sources it from ` +
          `the StartNode (canonical pattern uses ` +
          `start.cinatra_run_id → ${id}.agent_run_id; any bundled ` +
          `flow agent's cinatra/oas.json shows the shape).`,
        location: `$referenced_components.${id} (Flow "${flow.flowId}")`,
        source: "deterministic",
      });
      continue;
    }

    // Step 2: there must be a DFE feeding agent_run_id into this ApiNode —
    // UNLESS the ApiNode's `agent_run_id` input has an explicit `default`
    // value, in which case pyagentspec accepts a missing DFE and uses the
    // default at runtime. (Many agents declare `"default": ""` defensively;
    // this is runtime-valid and the canonical auditor-agent pattern.)
    // An edge that is there is judged as one into an input without a default.
    const hasInputDefault =
      node.inputsExplicit && node.inputDefaults.has("agent_run_id");
    const dfeInto = runIdEdges.get(node.id) ?? [];
    if (dfeInto.length === 0 && hasInputDefault) continue;
    if (dfeInto.length === 0) {
      findings.push({
        code: "OAS-RUNTIME-004",
        severity: "blocker",
        message:
          `ApiNode "${id}" declares "agent_run_id" in inputs[] but no ` +
          `DataFlowEdge feeds it. The Flow loader will reject this at mount ` +
          `with "the flow requires the input descriptor ... because some step ` +
          `requires it but that is not available in the StartStep". Add a ` +
          `DataFlowEdge whose destination_node is "${id}" and ` +
          `destination_input is "agent_run_id", sourcing it from the StartNode ` +
          `output (either start.cinatra_run_id — canonical email-outreach ` +
          `pattern — or start.agent_run_id — legacy variant).`,
        location: `$referenced_components.${id} (Flow "${flow.flowId}")`,
        source: "deterministic",
      });
      continue;
    }

    // Step 3: the source of each DFE must be a real StartNode-declared input,
    // either `cinatra_run_id` (canonical) or `agent_run_id` (legacy). The value of
    // the last edge is the one the step gets, so a sound one repairs no other.
    const satisfied = dfeInto.every(
      ({ sourceNodeRef, sourceOutput: src }) =>
        sourceNodeRef === flow.startNodeRef &&
        (src === "cinatra_run_id" || src === "agent_run_id") &&
        startOutputs.has(src) &&
        flowInputs.has(src),
    );
    if (!satisfied) {
      findings.push({
        code: "OAS-RUNTIME-004",
        severity: "blocker",
        message:
          `ApiNode "${id}" agent_run_id DataFlowEdge does not resolve to a ` +
          `StartNode output backed by a matching Flow input. The DFE must source ` +
          `from the StartNode (component_ref="${shortened(flow.startNodeRef)}") with ` +
          `source_output "cinatra_run_id" (canonical email-outreach pattern) or ` +
          `"agent_run_id" (legacy variant), and that name must appear in BOTH ` +
          `the Flow root inputs[] AND the StartNode inputs[] (and its outputs[], where it declares them), ` +
          `with the StartNode in the nodes[] of the flow. ${lists}`,
        location: `$referenced_components.${id} (Flow "${flow.flowId}")`,
        source: "deterministic",
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Invariant 5 — EndNode output sources (OAS-RUNTIME-005).
// ---------------------------------------------------------------------------

/** So many end steps of the flows around it are read for a flow: each can be as large as the document. */
const SHARED_END_STEPS_READ = 20;

/**
 * Every end step of the flow is read: the flow service refuses the whole flow for one
 * that lacks a source, whichever way a run takes. Of those that stand with a flow around,
 * the first SHARED_END_STEPS_READ.
 * @param {FlowComponent} flow
 * @returns {FlowFinding[]}
 */
export function scanEndNodeOutputSources(flow) {
  const given = { flowInputs: flowInputsOf(flow), startOutputs: startOutputsOf(flow), brokenEdge: brokenEdgeReaderOf(flow) };
  /** @type {Map<string, FlowComponent["dfes"]>} */
  const edges = new Map();
  for (const edge of flow.dfes) addTo(edges, edge.destinationNodeRef, edge);
  let shared = 0;
  const read = flow.endNodes.filter((end) => !end.shared || ++shared <= SHARED_END_STEPS_READ);
  return read.flatMap((end) => endStepFindings(flow, end, edges.get(end.ref) ?? [], given));
}

/**
 * @param {FlowComponent} flow
 * @param {FlowComponent["endNodes"][number]} end
 * @param {FlowComponent["dfes"]} edges - the data edges into this end step
 * @param {{ flowInputs: Set<string>, startOutputs: Set<string>, brokenEdge: ReturnType<typeof brokenEdgeReaderOf> }} given
 * @returns {FlowFinding[]}
 */
function endStepFindings(flow, end, edges, { flowInputs, startOutputs, brokenEdge }) {
  const { outputs, needed } = end.step;
  const location = `$referenced_components.${shortened(end.ref)} (Flow "${flow.flowId}")`;
  /** @type {(message: string) => FlowFinding} */
  const finding = (message) => ({ code: "OAS-RUNTIME-005", severity: "blocker", message, location, source: "deterministic" });

  // (a) Each DFE into an output must name an output that its source has: pyagentspec
  // refuses the whole flow for one that does not. The first such edge of each output is named.
  /** @type {Set<string>} */
  const fed = new Set();
  /** @type {Map<string, FlowFinding>} */
  const found = new Map();
  for (const edge of edges) {
    const output = edge.destinationInput;
    if (!outputs.has(output)) continue;
    fed.add(output);
    const broken = found.has(output) ? undefined : brokenEdge(edge);
    if (!broken) continue;
    found.set(output, finding(
      `EndNode declares output "${shortened(output)}" and a DataFlowEdge sources it from ` +
        `output "${shortened(edge.sourceOutput)}" of "${shortened(edge.sourceNodeRef)}", but ${broken.why}. ` +
        `pyagentspec's Flow loader will reject this at mount. ${broken.cure} ` +
        `See docs/developing-agents.md.`,
    ));
  }

  // (b) An output without a DFE needs a default or a same-named Flow input that trickles
  // through StartNode (start.X → end.X requires StartNode to declare it; the pyagentspec
  // graph tolerates the missing explicit edge in many cases as the loader auto-binds names).
  const without = flow.flowInputsDeclared ? needed : neededBeside(needed, startOutputs);
  let named = 0;
  for (const output of without) {
    if (fed.has(output) || (flowInputs.has(output) && startOutputs.has(output))) continue;
    named += 1;
    // Many flows can end with one step that stands with a flow around them. Each names
    // the first of its outputs only, so the report grows with the document.
    if (end.shared && named > 1) break;
    const title = shortened(output);
    found.set(output, finding(
      `EndNode declares output "${title}" but no DataFlowEdge sources it ` +
        `and no same-named Flow input is available via the StartNode. ` +
        `pyagentspec's Flow loader will reject this at mount with: ` +
        `"the flow requires the input descriptor ... because some step requires ` +
        `it but that is not available in the StartStep". Three fixes by ` +
        `preference: (a) wire an explicit DataFlowEdge from the upstream node ` +
        `that actually produces "${title}"; (b) declare "${title}" in Flow ` +
        `inputs + StartNode inputs and add a DataFlowEdge start.${title} → ` +
        `end.${title} for trivial pass-through; (c) if nothing produces the ` +
        `value, drop "${title}" from the EndNode outputs[] AND Flow outputs[]. ` +
        `See docs/developing-agents.md.`,
    ));
  }
  const place = (/** @type {string} */ output) => /** @type {number} */ (outputs.get(output));
  return [...found].sort(([a], [b]) => place(a) - place(b)).map(([, one]) => one);
}

/** @type {WeakMap<string[], WeakMap<Set<string>, { rest: string[], at: number }>>} */
const walks = new WeakMap();

/**
 * The needed outputs that a start step does not give, one after the other. Many flows can
 * share both steps, so a pair is walked once, and only as far as a flow asks.
 * @param {string[]} needed
 * @param {Set<string>} given
 * @returns {Generator<string, void, unknown>}
 */
function* neededBeside(needed, given) {
  const ofNeeded = walks.get(needed) ?? new WeakMap();
  walks.set(needed, ofNeeded);
  const walk = ofNeeded.get(given) ?? { rest: [], at: 0 };
  ofNeeded.set(given, walk);
  for (let i = 0; ; i++) {
    while (i === walk.rest.length && walk.at < needed.length) {
      const output = needed[walk.at++];
      if (!given.has(output)) walk.rest.push(output);
    }
    if (i === walk.rest.length) return;
    yield walk.rest[i];
  }
}

// ---------------------------------------------------------------------------
// Utilities.
// ---------------------------------------------------------------------------

/**
 * @template T
 * @param {Map<string, T[]>} lists
 * @param {string} key
 * @param {T} value
 */
function addTo(lists, key, value) {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

/**
 * The names with a comma between them, cut after 1000 characters.
 * @param {Iterable<string>} names
 * @returns {string}
 */
function shortList(names) {
  let text = "";
  for (const name of names) {
    text += `${text && ", "}${shortened(name)}`;
    if (text.length > 1000) return `${text.slice(0, 1000)}…`;
  }
  return text;
}

/**
 * @template T
 * @param {Set<T>} a
 * @param {Set<T>} b
 * @returns {Set<T>}
 */
function setDiff(a, b) {
  /** @type {Set<T>} */
  const out = new Set();
  for (const x of a) if (!b.has(x)) out.add(x);
  return out;
}

/**
 * @param {unknown} obj
 * @param {(text: string, path: string) => void} visit
 * @param {string} [path]
 * @returns {void}
 */
function walkStrings(obj, visit, path = "$") {
  if (typeof obj === "string") {
    visit(obj, path);
  } else if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      walkStrings(obj[i], visit, shortened(`${path}[${i}]`));
    }
  } else if (isPlainObject(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      const place = shortened(`${path}.${k}`);
      visit(k, place);
      walkStrings(v, visit, place);
    }
  }
}

/**
 * @param {unknown} obj
 * @param {(descriptor: { type?: unknown, default?: unknown, title?: unknown }, path: string) => void} visit
 * @param {string} [path]
 * @returns {void}
 */
function walkPropertyDescriptors(obj, visit, path = "$") {
  if (isPlainObject(obj)) {
    const o = obj;
    // Recognize "property descriptor" by the shape `{ title: string,
    // type: string }` — same pattern pyagentspec uses.
    if (typeof o.title === "string" && typeof o.type === "string") {
      visit(o, path);
    }
    for (const [k, v] of Object.entries(o)) {
      walkPropertyDescriptors(v, visit, shortened(`${path}.${k}`));
    }
  } else if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      walkPropertyDescriptors(obj[i], visit, shortened(`${path}[${i}]`));
    }
  }
}

// ---------------------------------------------------------------------------
// Invariant 13 — HITL gate mountability on the pinned runtime (OAS-RUNTIME-013).
//
// This mirrors, on the HOST side, exactly what the WayFlow loader shim
// `_reconcile_input_message_gates` (docker/wayflow/agent_loader.py, cinatra#1830)
// can and cannot repair, so an OAS that the container refuses to mount is
// rejected at authoring/CI time instead of at boot.
//
// Every rule below is grounded in an observed pyagentspec==26.1.2 outcome
// (see docker/wayflow/tests/test_gate_mount_both_paths.py, which asserts the
// same cases against the real runtime):
//
//   declared `inputs`, plain unique identifier titles   → shim repairs, MOUNTS
//   declared `inputs` + non-identifier title            → shim declines, REJECTED
//   declared `inputs` + duplicate titles                → shim declines, REJECTED
//   declared `inputs` + a TRUTHY message_template       → shim skips, REJECTED
//   declared `inputs` + a FALSY message_template
//     (null / false / 0 / "" / [] / {})                 → shim OVERWRITES it, MOUNTS
//   declared `inputs` + a `message` (with or without a
//     matching placeholder)                             → shim repairs, MOUNTS
//   more than one declared output                       → REJECTED with or
//     without declared inputs (the one-string-output rule); the shim cannot help
//   an EMPTY declared `outputs` array                   → REJECTED ("expected a
//     property titled `user_provided_input`"). An ABSENT `outputs` field is a
//     different case: the runtime defaults it and MOUNTS, and the host compiler
//     already rejects it (MISSING_INPUT_MESSAGE_OUTPUT), so it is not repeated here.
//   a single output whose declared `type` is not
//     "string"                                          → REJECTED ("Expected an
//     output of type string, given `<type>` instead")
//   a single output that is no object                   → no description of an
//     output; the host compiler takes it and goes on without a title
//   `PluginInputMessageNode` authored directly          → the RUNTIME accepts it.
//     This one rule is a HOST-contract rule rather than a mount rule: the host
//     compiler pins the `InputMessageNode` literal, so an authored
//     PluginInputMessageNode gate is invisible to it (no approval step, no
//     renderer binding) — a silently ungated side effect.
// ---------------------------------------------------------------------------

const HITL_GATE_DOC =
  "See docs/internals/workflows/agent-run-hitl-prompt-primitives.md " +
  '("Pinned-runtime contract for the gate node", cinatra#1830/#2140).';

/**
 * OAS-RUNTIME-013: every input gate of the document that the runtime would not
 * mount, and a gate authored in the plugin form. The whole document is read.
 * @param {Record<string, unknown>} parsed
 * @returns {FlowFinding[]}
 */
export function inputGateMountFindings(parsed) {
  /** @type {FlowFinding[]} */
  const findings = [];
  walkComponentObjects(parsed, (node, path) => {
    const componentType = node["component_type"];

    if (componentType === "PluginInputMessageNode") {
      findings.push({
        code: "OAS-RUNTIME-013",
        severity: "blocker",
        message:
          `Gate "${gateLabel(node)}" is authored as "PluginInputMessageNode". ` +
          `Do not author the reconciled form directly: the host compiler ` +
          `(packages/agents/src/oas-compiler.ts) pins ` +
          `component_type === "InputMessageNode" to detect a HITL gate, so a ` +
          `PluginInputMessageNode is invisible to it — the run gets no approval ` +
          `step and no renderer binding even though the WayFlow runtime mounts ` +
          `it happily (a SILENTLY ungated side effect). Author ` +
          `"InputMessageNode" with declared inputs[] fed by a DataFlowEdge and ` +
          `let the loader shim reconcile it at mount. ${HITL_GATE_DOC}`,
        location: path,
        source: "deterministic",
      });
      return;
    }

    if (componentType !== "InputMessageNode") return;

    // --- one-string-output rule -------------------------------------------
    // Only an EXPLICIT `outputs` array is judged here. An absent field is
    // defaulted by the runtime (it mounts) and is already rejected by the host
    // compiler, so flagging it again would be a rule this scan cannot back with
    // an observed mount failure.
    const outputs = node["outputs"];
    if (Array.isArray(outputs) && outputs.length > 1) {
      const titles = outputs.map((o) =>
        isPlainObject(o) && typeof o["title"] === "string" ? o["title"] : "<unnamed>",
      );
      findings.push({
        code: "OAS-RUNTIME-013",
        severity: "blocker",
        message:
          `InputMessageNode gate "${gateLabel(node)}" declares ${outputs.length} ` +
          `outputs [${titles.map((t) => `"${t}"`).join(", ")}]. A gate returns ` +
          `EXACTLY ONE string output — the resume payload. pyagentspec rejects a ` +
          `multi-output gate at mount ("received a property titled ` +
          `\`${titles[1]}\`, but expected only properties with the titles: ` +
          `['${titles[0]}']") and the loader shim cannot repair it. Extract the ` +
          `extra fields from the single resume payload in a post-resume node. ` +
          `${HITL_GATE_DOC}`,
        location: path,
        source: "deterministic",
      });
    } else if (Array.isArray(outputs) && outputs.length === 0) {
      findings.push({
        code: "OAS-RUNTIME-013",
        severity: "blocker",
        message:
          `InputMessageNode gate "${gateLabel(node)}" declares an EMPTY outputs[]. ` +
          `A gate must declare exactly one string output (the resume payload); ` +
          `pyagentspec rejects an output-less gate at mount ("expected a property ` +
          `titled \`user_provided_input\`, but none of the passed properties have ` +
          `this title: []"). ${HITL_GATE_DOC}`,
        location: path,
        source: "deterministic",
      });
    } else if (Array.isArray(outputs) && outputs.length === 1) {
      const only = outputs[0];
      if (!isPlainObject(only)) {
        findings.push({
          code: "OAS-RUNTIME-013",
          severity: "blocker",
          message:
            `InputMessageNode gate "${gateLabel(node)}" declares an output that is no ` +
            `description of one. Write it as an object with a "title" and "type": "string". ` +
            `${HITL_GATE_DOC}`,
          location: path,
          source: "deterministic",
        });
      }
      const type = isPlainObject(only) ? only["type"] : undefined;
      // A list of types is another type too, also one that holds "string".
      if (type !== undefined && type !== "string") {
        const declaredType = typeof type === "string" ? shortened(type) : Array.isArray(type) ? "a list of types" : "a value that is no text";
        findings.push({
          code: "OAS-RUNTIME-013",
          severity: "blocker",
          message:
            `InputMessageNode gate "${gateLabel(node)}" declares its single output ` +
            `as "type": ${typeof type === "string" ? `"${declaredType}"` : declaredType}. A gate output is the JSON-encoded resume ` +
            `payload and must be a string; pyagentspec rejects any other type at ` +
            `mount ("Expected an output of type string, given \`${declaredType}\` ` +
            `instead"). Parse the payload in a post-resume node. ${HITL_GATE_DOC}`,
          location: path,
          source: "deterministic",
        });
      }
    }

    // --- declared-inputs reconcilability ----------------------------------
    const inputs = node["inputs"];
    if (!Array.isArray(inputs) || inputs.length === 0) return;

    // An author-supplied `message_template` makes the shim treat the node as
    // already reconciled and skip it — the declared `inputs` then survive into
    // the runtime and the mount is rejected. Python truthiness, not JS: the shim
    // OVERWRITES a falsy message_template (null/false/0/""/[]/{}) and the gate
    // still mounts, so those must NOT be flagged.
    if (isPythonTruthy(node["message_template"])) {
      findings.push({
        code: "OAS-RUNTIME-013",
        severity: "blocker",
        message:
          `InputMessageNode gate "${gateLabel(node)}" declares inputs[] AND an ` +
          `author-supplied "message_template". The WayFlow loader shim skips a ` +
          `gate that already carries a message_template, so the declared inputs ` +
          `reach pyagentspec unreconciled and the mount is rejected ("received a ` +
          `property titled \`<name>\`, but did not expect any properties"). Drop ` +
          `the message_template and let the shim synthesize it. ${HITL_GATE_DOC}`,
        location: path,
        source: "deterministic",
      });
      return;
    }

    const titles = inputs.map((i) =>
      isPlainObject(i) && typeof i["title"] === "string" ? i["title"] : null,
    );
    const badTitles = titles.filter((t) => t === null || !GATE_INPUT_TITLE_RE.test(/** @type {string} */ (t)));
    if (badTitles.length > 0) {
      findings.push({
        code: "OAS-RUNTIME-013",
        severity: "blocker",
        message:
          `InputMessageNode gate "${gateLabel(node)}" declares input title(s) ` +
          `[${badTitles.map((t) => (t === null ? "<missing>" : `"${t}"`)).join(", ")}] ` +
          `that are not plain Jinja identifiers (/${GATE_INPUT_TITLE_RE.source}/). ` +
          `The WayFlow loader shim folds declared gate inputs into a synthesized ` +
          `message_template and refuses to do so for a title it cannot safely ` +
          `emit, so the gate stays an unreconciled InputMessageNode and ` +
          `pyagentspec rejects it at mount ("received a property titled ` +
          `\`<name>\`, but did not expect any properties"). Rename the input to a ` +
          `plain identifier. ${HITL_GATE_DOC}`,
        location: path,
        source: "deterministic",
      });
      return;
    }

    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {Set<string>} */
    const duplicates = new Set();
    for (const t of /** @type {string[]} */ (titles)) {
      if (seen.has(t)) duplicates.add(t);
      seen.add(t);
    }
    if (duplicates.size > 0) {
      findings.push({
        code: "OAS-RUNTIME-013",
        severity: "blocker",
        message:
          `InputMessageNode gate "${gateLabel(node)}" declares duplicate input ` +
          `title(s) [${[...duplicates].map((t) => `"${t}"`).join(", ")}]. The ` +
          `WayFlow loader shim declines to fold duplicate titles, and pyagentspec ` +
          `rejects the gate at mount ("Found multiple instances of properties ` +
          `(inputs or outputs) with the same title in a InputMessageNode"). ` +
          `${HITL_GATE_DOC}`,
        location: path,
        source: "deterministic",
      });
    }
  });
  return findings;
}
