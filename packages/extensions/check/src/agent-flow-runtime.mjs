// What the runtime of the flows refuses when it loads or runs an agent's flow document
// (cinatra/oas.json), read from the document alone: OAS-RUNTIME-001 to 005 and
// the input gates of OAS-RUNTIME-013. The app's authoring roads refuse by them
// (packages/agents/src/validate-oas-runtime-invariants.ts, which describes each
// code), and the check of a file list and the CI gate give 001 to 005 as warnings
// (cinatra#7021).

import { gateLabel } from "./agent-flow.mjs";
import { edgeSourceOf, inferPlaceholderSet, isPlainObject, walkComponentObjects } from "./agent-flow-graph.mjs";

/** @typedef {import("./agent-flow.mjs").FlowFinding} FlowFinding */
/** @typedef {import("./agent-flow-graph.mjs").FlowComponent} FlowComponent */

// JS-style ternary inside Jinja `{{ ... }}` placeholders is broken twice:
// (a) Jinja conditional syntax uses `if/else`, not `? :`; (b) the names
// inside the ternary are invisible to the placeholder regex above.
//
// Detected with a linear single-pass scanner instead of a backtracking regex.
// The previous form `/\{\{[^}]*\?[^}]*:[^}]*\}\}/g` has three adjacent
// unbounded `[^}]*` groups and is polynomial (O(n^2)) on adversarial input such
// as `"{{".repeat(n)` or `"{{" + "a?".repeat(n)`. This scanner runs over
// untrusted, author-submitted agent OAS string values (via `walkStrings`), so
// that blowup is a reachable ReDoS (js/polynomial-redos).
//
// `findJsTernaryPlaceholder` is behaviorally identical to the old regex
// (verified by an 800k-case fuzz, including the exact matched substring): it
// finds each `{{ ... }}` placeholder body (which, like `[^}]*`, may not contain
// `}`) and reports the first whose body has a `?` followed later by a `:`.
/**
 * @param {string} text
 * @returns {string | null}
 */
function findJsTernaryPlaceholder(text) {
  let i = 0;
  const n = text.length;
  while (i < n) {
    const open = text.indexOf("{{", i);
    if (open === -1) return null;
    let j = open + 2;
    while (j < n && text[j] !== "}") j++;
    if (j + 1 < n && text[j] === "}" && text[j + 1] === "}") {
      const inner = text.slice(open + 2, j);
      const q = inner.indexOf("?");
      if (q !== -1 && inner.indexOf(":", q + 1) !== -1) {
        return text.slice(open, j + 2);
      }
      // Not a ternary placeholder. A later `{{` start within this body ends at the
      // same `}}` and holds a part of the same text, so none of them is one either.
      i = j + 2;
    } else {
      // No `}}` close before the next `}` (or end of string). The span
      // [open, j) contains no `}`, so no `{{` start within it can close either;
      // jump past the scanned span to preserve linear time.
      i = Math.max(j, open + 2);
    }
  }
  return null;
}

/**
 * The first placeholder whose condition holds a brace or a quoted text that the
 * scanner above ends at, such as `{{ ready ? {} : fallback }}`. It ends a placeholder
 * where Jinja does: at the first `}}` outside a quoted text and outside braces that are
 * still open. Jinja has no `?` outside a quoted text, so a valid template is never
 * found here. A placeholder that never ends gives nothing. A character is read at
 * most three times: once more for each of the two quote signs without a partner.
 * @param {string} text
 * @returns {string | null}
 */
function findTernaryAroundBraces(text) {
  /** Quote signs that have no partner in the rest of the text; they count as a letter. */
  const alone = new Set();
  let i = 0;
  for (;;) {
    const open = text.indexOf("{{", i);
    if (open === -1) return null;
    let depth = 0;
    let question = false;
    let colon = false;
    i = open + 2;
    for (; ; i++) {
      if (i >= text.length) return null;
      const c = text[i];
      if ((c === "'" || c === '"') && !alone.has(c)) {
        const end = endOfQuoted(text, i);
        if (end === -1) alone.add(c);
        else i = end;
      } else if (c === "{") depth++;
      else if (c === "}" && depth > 0) depth--;
      else if (c === "}" && text[i + 1] === "}") break;
      else if (c === "?") question = true;
      else if (c === ":" && question) colon = true;
    }
    i += 2;
    if (colon) return text.slice(open, i);
  }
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
          `via url/data/query_params/headers but does not declare ` +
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
    const match = findJsTernaryPlaceholder(text) ?? findTernaryAroundBraces(text);
    if (match !== null) {
      findings.push({
        code: "OAS-RUNTIME-002",
        severity: "blocker",
        message:
          `Found JS-style ternary inside Jinja placeholder at ${path}: ` +
          `"${match}". This is broken twice — (a) Jinja conditional ` +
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
        `when the field semantically holds a count), or supply a float ` +
        `default (e.g. ${d}.0). Applies to inputs[], outputs[], EndNode ` +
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

/**
 * @param {FlowComponent} flow
 * @returns {FlowFinding[]}
 */
export function scanAgentRunIdPropagation(flow) {
  /** @type {FlowFinding[]} */
  const findings = [];
  const startInputs = new Set(flow.startNode?.inputTitles);
  const flowInputs = new Set(flow.flowInputTitles);
  // The lists stand in the finding of each step, so they are written once and kept short.
  const lists = `Flow inputs: [${shortList(flowInputs)}]. StartNode inputs: [${shortList(startInputs)}].`;
  /** @type {Map<string, FlowComponent["dfes"]>} */
  const runIdEdges = new Map();
  for (const edge of flow.dfes) {
    if (edge.destinationInput === "agent_run_id") addTo(runIdEdges, edge.destinationNodeRef, edge);
  }
  for (const node of flow.apiNodes) {
    const placeholders = inferPlaceholderSet(node.placeholderSourceText);
    if (!placeholders.has("agent_run_id")) continue;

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
    const apiInputs = new Set(node.inputTitles);
    if (node.inputsExplicit && !apiInputs.has("agent_run_id")) {
      findings.push({
        code: "OAS-RUNTIME-004",
        severity: "blocker",
        message:
          `ApiNode "${node.id}" references {{ agent_run_id }} in its template ` +
          `body but does not declare "agent_run_id" in inputs[]. ` +
          `pyagentspec will reject this at mount with the same "expected only ` +
          `properties with the titles: [...]" error as a normal parity break ` +
          `(OAS-RUNTIME-001). Add { "title": "agent_run_id", "type": "string" } ` +
          `to the ApiNode inputs[], and ensure a DataFlowEdge sources it from ` +
          `the StartNode (canonical pattern uses ` +
          `start.cinatra_run_id → ${node.id}.agent_run_id; any bundled ` +
          `flow agent's cinatra/oas.json shows the shape).`,
        location: `$referenced_components.${node.id} (Flow "${flow.flowId}")`,
        source: "deterministic",
      });
      continue;
    }

    // Step 2: there must be a DFE feeding agent_run_id into this ApiNode —
    // UNLESS the ApiNode's `agent_run_id` input has an explicit `default`
    // value, in which case pyagentspec accepts a missing DFE and uses the
    // default at runtime. (Many agents declare `"default": ""` defensively;
    // this is runtime-valid and the canonical auditor-agent pattern.)
    const hasInputDefault =
      node.inputsExplicit && node.inputDefaults.has("agent_run_id");
    if (hasInputDefault) continue;
    const dfeInto = runIdEdges.get(node.id) ?? [];
    if (dfeInto.length === 0) {
      findings.push({
        code: "OAS-RUNTIME-004",
        severity: "blocker",
        message:
          `ApiNode "${node.id}" declares "agent_run_id" in inputs[] but no ` +
          `DataFlowEdge feeds it. The Flow loader will reject this at mount ` +
          `with "the flow requires the input descriptor ... because some step ` +
          `requires it but that is not available in the StartStep". Add a ` +
          `DataFlowEdge whose destination_node is "${node.id}" and ` +
          `destination_input is "agent_run_id", sourcing it from the StartNode ` +
          `output (either start.cinatra_run_id — canonical email-outreach ` +
          `pattern — or start.agent_run_id — legacy variant).`,
        location: `$referenced_components.${node.id} (Flow "${flow.flowId}")`,
        source: "deterministic",
      });
      continue;
    }

    // Step 3: the DFE source must be a real StartNode-declared input,
    // either `cinatra_run_id` (canonical) or `agent_run_id` (legacy).
    let satisfied = false;
    for (const e of dfeInto) {
      if (e.sourceNodeRef !== flow.startNodeRef) continue;
      const src = e.sourceOutput;
      if (
        (src === "cinatra_run_id" || src === "agent_run_id") &&
        startInputs.has(src) &&
        flowInputs.has(src)
      ) {
        satisfied = true;
        break;
      }
    }
    if (!satisfied) {
      findings.push({
        code: "OAS-RUNTIME-004",
        severity: "blocker",
        message:
          `ApiNode "${node.id}" agent_run_id DataFlowEdge does not resolve to a ` +
          `StartNode output backed by a matching Flow input. The DFE must source ` +
          `from the StartNode (component_ref="${flow.startNodeRef}") with ` +
          `source_output "cinatra_run_id" (canonical email-outreach pattern) or ` +
          `"agent_run_id" (legacy variant), and that name must appear in BOTH ` +
          `the Flow root inputs[] AND the StartNode inputs[]. ${lists}`,
        location: `$referenced_components.${node.id} (Flow "${flow.flowId}")`,
        source: "deterministic",
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Invariant 5 — EndNode output sources (OAS-RUNTIME-005).
// ---------------------------------------------------------------------------

/**
 * @param {FlowComponent} flow
 * @returns {FlowFinding[]}
 */
export function scanEndNodeOutputSources(flow) {
  /** @type {FlowFinding[]} */
  const findings = [];
  if (!flow.endNode) return findings;
  const flowInputTitles = new Set(flow.flowInputTitles);
  const startInputTitles = flow.startNode
    ? new Set(flow.startNode.inputTitles)
    : /** @type {Set<string>} */ (new Set());

  /** @type {Map<string, FlowComponent["dfes"]>} */
  const edgesInto = new Map();
  for (const edge of flow.dfes) {
    if (edge.destinationNodeRef === flow.endNodeRef) addTo(edgesInto, edge.destinationInput, edge);
  }
  /** @type {Map<string, import("./agent-flow-graph.mjs").EdgeSource>} */
  const sources = new Map();
  /** @type {(name: string) => import("./agent-flow-graph.mjs").EdgeSource} */
  const sourceOf = (name) => {
    const source = sources.get(name) ?? edgeSourceOf(flow, name);
    sources.set(name, source);
    return source;
  };
  /** @type {(edge: FlowComponent["dfes"][number]) => boolean} */
  const isBroken = (edge) => {
    if (!edge.sourceNamed) return false;
    const source = sourceOf(edge.sourceNodeRef);
    return source.kind !== "step" || source.outputs?.has(edge.sourceOutput) === false;
  };
  /** The first broken edge into each output that has edges; undefined when all are sound. */
  const brokenInto = new Map([...edgesInto].map(([output, edges]) => [output, edges.find(isBroken)]));

  for (const output of flow.endNode.outputTitles) {
    // (a) DFE feeds this output directly. Each such edge must name an output that its
    // source has: pyagentspec refuses the whole flow for one that does not.
    const broken = brokenInto.get(output);
    if (broken) {
      const source = broken.sourceNodeRef;
      const { kind } = sourceOf(source);
      const missing = {
        missing: `the flow has no component "${source}"`,
        "no-step": `"${source}" is not a step`,
        "not-listed": `the flow does not list "${source}" in its nodes[]`,
        step: `"${source}" has no output of that name`,
      }[kind];
      const cure =
        kind === "step"
          ? `Either name an output that the source node has in source_output, or declare ` +
            `"${broken.sourceOutput}" in the outputs[] of the source node if it produces that value. ` +
            `An ApiNode without outputs[] has the one output "response".`
          : `Point source_node at a step in the nodes[] of the flow that produces the value.`;
      findings.push({
        code: "OAS-RUNTIME-005",
        severity: "blocker",
        message:
          `EndNode declares output "${output}" and a DataFlowEdge sources it from ` +
          `output "${broken.sourceOutput}" of "${broken.sourceNodeRef}", but ${missing}. ` +
          `pyagentspec's Flow loader will reject this at mount. ${cure} ` +
          `See docs/developing-agents.md.`,
        location: `$referenced_components.${flow.endNodeRef} (Flow "${flow.flowId}")`,
        source: "deterministic",
      });
      continue;
    }
    if (edgesInto.has(output)) continue;
    // (b) Same-named Flow input that trickles through StartNode (start.X → end.X
    // requires StartNode to declare it; the pyagentspec graph tolerates the
    // missing explicit edge in many cases as the loader auto-binds names).
    if (flowInputTitles.has(output) && startInputTitles.has(output)) continue;
    findings.push({
      code: "OAS-RUNTIME-005",
      severity: "blocker",
      message:
        `EndNode declares output "${output}" but no DataFlowEdge sources it ` +
        `and no same-named Flow input is available via the StartNode. ` +
        `pyagentspec's Flow loader will reject this at mount with: ` +
        `"the flow requires the input descriptor ... because some step requires ` +
        `it but that is not available in the StartStep". Three fixes by ` +
        `preference: (a) wire an explicit DataFlowEdge from the upstream node ` +
        `that actually produces "${output}"; (b) declare "${output}" in Flow ` +
        `inputs + StartNode inputs and add a DataFlowEdge start.${output} → ` +
        `end.${output} for trivial pass-through; (c) if nothing produces the ` +
        `value, drop "${output}" from the EndNode outputs[] AND Flow outputs[]. ` +
        `See docs/developing-agents.md.`,
      location: `$referenced_components.${flow.endNodeRef} (Flow "${flow.flowId}")`,
      source: "deterministic",
    });
  }
  return findings;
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
  const text = [...names].join(", ");
  return text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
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
      walkStrings(obj[i], visit, `${path}[${i}]`);
    }
  } else if (isPlainObject(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      visit(k, `${path}.${k}`);
      walkStrings(v, visit, `${path}.${k}`);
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
      walkPropertyDescriptors(v, visit, `${path}.${k}`);
    }
  } else if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      walkPropertyDescriptors(obj[i], visit, `${path}[${i}]`);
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
//   `PluginInputMessageNode` authored directly          → the RUNTIME accepts it.
//     This one rule is a HOST-contract rule rather than a mount rule: the host
//     compiler pins the `InputMessageNode` literal, so an authored
//     PluginInputMessageNode gate is invisible to it (no approval step, no
//     renderer binding) — a silently ungated side effect.
// ---------------------------------------------------------------------------

/** Jinja identifier the loader shim is willing to fold into a synthesized
 *  `message_template` — byte-identical to `_GATE_INPUT_TITLE_RE` in
 *  `docker/wayflow/agent_loader.py`. */
const GATE_INPUT_TITLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Python truthiness for a JSON value, because the loader shim's
 *  "already templated?" test is `bool(obj.get("message_template"))`. A falsy
 *  value there is OVERWRITTEN by the synthesized template (so the gate mounts);
 *  only a truthy one makes the shim skip the node. Mirroring JS truthiness
 *  instead would red `[]` / `{}`, which Python treats as falsy. */
/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPythonTruthy(value) {
  if (value === undefined || value === null || value === false) return false;
  if (value === 0 || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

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
      const declaredType = isPlainObject(only) ? only["type"] : undefined;
      if (typeof declaredType === "string" && declaredType !== "string") {
        findings.push({
          code: "OAS-RUNTIME-013",
          severity: "blocker",
          message:
            `InputMessageNode gate "${gateLabel(node)}" declares its single output ` +
            `as "type":"${declaredType}". A gate output is the JSON-encoded resume ` +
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
