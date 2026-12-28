/**
 * Hermetic OAS runtime-invariant validator.
 *
 * Catches at vitest/CI time the same class of live-runtime mount bugs:
 * 9 agents failing to mount with the masked
 * `TypeError: ValueError: 'error' required in context`.
 *
 * The existing `validate-agent-json.ts` covers JSON Schema shape, llm-bridge
 * wiring, secrets, untrusted URLs, llm-provider policy. It does NOT enforce
 * pyagentspec's runtime invariants. This module fills that gap with five
 * deterministic scans, each producing `ReviewFinding[]` entries with a
 * stable code so failures point at a precise pattern operators can fix.
 *
 * All five scans are SEVERITY: BLOCKER — they describe runtime mount
 * failures, not stylistic concerns. Legacy patterns that are runtime-valid
 * (e.g. agents that declare `agent_run_id` directly everywhere instead of
 * the canonical `cinatra_run_id → agent_run_id` DFE bridge) are passed
 * without warning — this validator catches breakage, not style migration.
 *
 * Invariants enforced (codes used in findings):
 *   OAS-RUNTIME-001 — ApiNode placeholder/inputs parity mismatch
 *   OAS-RUNTIME-002 — JS-style ternary placeholder in Jinja template
 *   OAS-RUNTIME-003 — integer literal default declared as `"type":"number"`
 *   OAS-RUNTIME-004 — `agent_run_id` propagation broken
 *   OAS-RUNTIME-005 — EndNode output has no upstream source
 *   OAS-RUNTIME-006 — `/api/llm-bridge` ApiNode lacks `data.cinatra_llm` in source
 *   OAS-RUNTIME-007 — `/api/llm-bridge` ApiNode lacks `data.toolbox_ids` in source
 *   OAS-RUNTIME-008 — `A2AAgent` used for internal/in-process composition (agent_url
 *                     points back into this Cinatra instance). A2A is the
 *                     cross-instance/external protocol; internal sub-agent
 *                     composition must use `FlowNode` subflow inlining or a
 *                     deterministic MCP primitive. See docs/developing-agents.md
 *                     for the canonical inlining pattern.
 *   OAS-RUNTIME-013 — HITL `InputMessageNode` gate the pinned WayFlow runtime
 *                     cannot mount (cinatra#2140). The ruled contract lives in
 *                     `docs/internals/workflows/agent-run-hitl-prompt-primitives.md`
 *                     ("Pinned-runtime contract for the gate node", cinatra#1830):
 *                     the gate is AUTHORED as `component_type:"InputMessageNode"`
 *                     with declared `inputs` fed by a `DataFlowEdge` (the host
 *                     compiler pins that literal), and the WayFlow loader shim
 *                     `_reconcile_input_message_gates` reconciles it to
 *                     `PluginInputMessageNode` + a synthesized `message_template`
 *                     at mount. That shim is CONDITIONAL — it declines to repair
 *                     some shapes, and pyagentspec then rejects the gate. This
 *                     invariant is the HOST half of that same contract, so the
 *                     two mount paths (the agent package mounted STANDALONE and
 *                     the same gate inlined as a subflow of an orchestrator)
 *                     cannot drift apart unnoticed.
 *                     It also refuses a review step whose targets the run
 *                     cannot supply (cinatra#4150, scanReviewStepTargets); that
 *                     rule is also refused at install.
 *   OAS-RUNTIME-014 — a HIDDEN Flow input the run can never carry
 *                     (cinatra#3003). Two notions of "must be supplied" meet
 *                     at dispatch: the RUNTIME demands every input without a
 *                     `default` in the start message, while the APP collects
 *                     only the fields named in the StartNode's
 *                     `metadata.cinatra.required`. A package that declares an
 *                     input `metadata.cinatra.hidden` (no operator will EVER
 *                     be shown it) and gives it no `default` (the runtime
 *                     demands it anyway) contradicts itself: the only way out
 *                     is a platform supplier — the set in
 *                     `scripts/extensions/platform-supplied-flow-inputs.mjs`,
 *                     shared with the dispatcher that writes them. Without
 *                     one, the package installs, arms a schedule, fires, and
 *                     only THEN dies with `Cannot start conversation because
 *                     of missing inputs "<name>"` — naming an input nobody
 *                     was shown. Scoped to HIDDEN inputs on purpose: a VISIBLE
 *                     input is present in the compiled schema, so a caller
 *                     that can see it (the `agent_run` tool, chat extraction,
 *                     the API) can still pre-supply it.
 *   OAS-RUNTIME-015 — a model-bridge step's declared tool list. A model-bridge
 *                     ApiNode may carry `metadata.cinatra.tools`: a list of
 *                     distinct lower-case tool names of the application. The
 *                     finding names the node and its path when the list is
 *                     not of that form, when the key sits on a node that is not
 *                     a model-bridge step (the key is read on model-bridge
 *                     steps only), or when two model-bridge steps share one id
 *                     and one of them declares (a declaration is read by the
 *                     step's id). A flow that declares nothing yields no
 *                     finding of this code.
 *   OAS-RUNTIME-016 — a model-bridge step in a holder the run does not read
 *                     steps from (cinatra#4897): an inline `nodes` entry, an
 *                     agent's tools, a tool's flow. The run knows steps only
 *                     through `forEachRunStep` ($referenced_components, a
 *                     subflow, a ParallelFlowNode's subflows), by their id, and
 *                     refuses calls of any other step (step_tool_step_unknown).
 *                     Also refused at install (`scanOasForInstallFindings`,
 *                     called by the ZIP import and the registry install).
 *   OAS-RUNTIME-017 — an environment placeholder (`{{UPPER_CASE}}`, no spaces)
 *                     other than `{{CINATRA_BASE_URL}}` (cinatra#5062). The flow
 *                     service fills only the base URL and refuses any other
 *                     name, so a flow cannot read that service's environment.
 *                     Also refused at install (`scanOasForInstallFindings`) and
 *                     by the compile (`compileOasAgentJson`).
 *   OAS-RUNTIME-018 — a catch node of the runtime library (PluginCatchExceptionNode,
 *                     CatchExceptionNode) or an id or `$referenced_components`
 *                     key with the reserved prefix `cinatra_optional_`
 *                     (cinatra#6415). Only the loader wraps a step that its
 *                     agent declared optional (`metadata.cinatra.optional`,
 *                     checkOptionalSteps below); an author never writes the catch
 *                     construct. Also refused at install.
 *
 * See `docs/developing-agents.md` "pyagentspec constraints when authoring
 * oas.json" for the human-readable description of each pattern.
 *
 * ---------------------------------------------------------------------------
 * ADVISORY artifact-parity family (cinatra#924) — OAS-RUNTIME-009..012.
 *
 * These are emitted by the SEPARATE `scanOasForArtifactParityFindings` export,
 * NOT by `scanOasForRuntimeInvariantFindings` above. Unlike the 001..008 mount
 * invariants (all SEVERITY: BLOCKER, aggregated into `validateOasAgentJson`),
 * the parity family is ADVISORY: every finding is SEVERITY: WARNING and the
 * scanner runs only inside the fixed rule check (`runLintPolicyScan`: the
 * `/api/oas-lint/scan-all` route and the agent creation review), as warnings.
 * The genuine hard-fail for a NET-NEW malformed binding annotation is owned by
 * the compile/publish gate (oas-compiler.ts step 10b/10c, which already rejects
 * collector errors); Layer 3 only mirrors those as advisory visibility so an
 * un-migrated agent repo is never reddened by this surface. See #922 design.
 *
 *   OAS-RUNTIME-009 — a declared `cinatra.produces` extension has no runnable
 *                     materialization edge (EndNode `outputs[].cinatra.artifact`
 *                     binding or an `artifact_materialize` passthrough ApiNode).
 *   OAS-RUNTIME-010 — a passthrough object/artifact WRITE node
 *                     (objects_save / objects_update / artifact_materialize)
 *                     consumes an input with no declared DataFlowEdge.
 *   OAS-RUNTIME-011 — `metadata.cinatra.riskClass:"read_only"` on a node that
 *                     invokes a write tool (silently ungates a side effect).
 *   OAS-RUNTIME-012 — prompt prose instructing a legacy persistence primitive
 *                     (`artifact_authoring_emit` / `objects_save`); the
 *                     declarative binding replaces prompt-driven persistence.
 */

import { Validator } from "@cfworker/json-schema";

import { isLlmBridgeUrl, type ReviewFinding } from "./validate-agent-json";
import {
  collectArtifactBindingsFromOasDocument,
  collectArtifactImageNodesFromOasDocument,
  collectArtifactMaterializeNodesFromOasDocument,
  ARTIFACT_MATERIALIZE_TOOL,
  ARTIFACT_PAGE_CAPTURE_TOOL,
  isHostPassthroughUrl,
  forEachNestedObject,
  NESTING_KEYS,
  readArtifactReviewTargetsInput,
  describeRefusedEnvironmentPlaceholders,
  findRefusedEnvironmentPlaceholdersInDocument,
  componentRefId,
  readContextMarker,
  resolveHeldComponent,
} from "./artifact-binding";
import { SIDE_EFFECT_PATTERNS } from "./trigger-infer-side-effects";
import { mergeParentLeafCinatra, readPropertyNesting } from "./oas-compiler";
import {
  PLATFORM_SUPPLIED_FLOW_INPUTS,
  isExemptFromUnsatisfiableInputCheck,
  isOnVisibleInputInstallBaseline,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore — dependency-free .mjs data module (allowJs)
} from "../../../scripts/extensions/platform-supplied-flow-inputs.mjs";

// pyagentspec's exact placeholder regex from
// `pyagentspec/templating.TEMPLATE_PLACEHOLDER_REGEXP`. Filtered
// placeholders (`{{ x | tojson }}`), dotted forms (`{{ obj.field }}`),
// and JS-ternaries (`{{ x ? a : b }}`) are intentionally INVISIBLE — the
// inferred placeholder set match must mirror pyagentspec exactly.
const PLACEHOLDER_REGEX = /\{\{\s*(\w+)\s*\}\}/g;

// `docker/wayflow/agent_loader.py::_substitute_placeholders` fills
// `{{CINATRA_BASE_URL}}` BEFORE pyagentspec sees the OAS and refuses any other
// `{{UPPER_CASE}}` name (cinatra#5062; OAS-RUNTIME-017 refuses those here).
// Any all-caps identifier matching this regex is therefore not treated as a
// flow input descriptor. Identifier syntax: starts with uppercase letter or
// underscore; remaining chars are uppercase letters, digits, or underscore
// (matches the regex in agent_loader.py).
const ENV_VAR_PLACEHOLDER = /^[A-Z_][A-Z0-9_]*$/;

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
function findJsTernaryPlaceholder(text: string): string | null {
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
      // Not a ternary placeholder; keep scanning for a `{{` start after this one.
      i = open + 2;
    } else {
      // No `}}` close before the next `}` (or end of string). The span
      // [open, j) contains no `}`, so no `{{` start within it can close either;
      // jump past the scanned span to preserve linear time.
      i = Math.max(j, open + 2);
    }
  }
  return null;
}

// Strings sourced from these ApiNode fields produce pyagentspec's inferred
// placeholder set. Mirrors `ApiNode._get_inferred_inputs()` in the upstream
// implementation.
const APINODE_PLACEHOLDER_SOURCES = [
  "url",
  "http_method",
  "api_spec_uri",
  "data",
  "query_params",
  "headers",
] as const;

// ---------------------------------------------------------------------------
// Public entry — one scan per invariant; the wrapper that orchestrates them
// and the integration into `validateOasAgentJson` live below.
// ---------------------------------------------------------------------------

export function scanOasForRuntimeInvariantFindings(
  parsed: Record<string, unknown>,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  findings.push(...scanForJsTernaryPlaceholders(parsed));
  findings.push(...scanForFloatPropertyIntegerDefault(parsed));
  findings.push(...scanForCinatraLlmInSource(parsed));
  findings.push(...scanForToolboxIdsInSource(parsed));
  findings.push(...scanForStepToolDeclarations(parsed));
  findings.push(...scanForInternalA2aAgentMisuse(parsed));
  findings.push(...scanInputMessageGateMountability(parsed));
  findings.push(...scanReviewStepTargets(parsed));
  findings.push(...scanModelStepsOutsideRunSteps(parsed));
  findings.push(...scanEnvironmentPlaceholders(parsed, describeAgentForFindings(parsed)));
  findings.push(...scanAuthoredCatchConstructs(parsed));
  // Placeholder/inputs parity + agent_run_id propagation + EndNode source
  // all walk the per-Flow graph, so we compose them per-Flow component.
  for (const flow of iterFlowComponents(parsed)) {
    findings.push(...scanApiNodePlaceholderInputsParity(flow));
    findings.push(...scanAgentRunIdPropagation(flow));
    findings.push(...scanEndNodeOutputSources(flow));
  }
  findings.push(...scanOasForVisibleInputContractFindings(parsed));
  // OAS-RUNTIME-014 scans the START-CONVERSATION surface only — the TOP-LEVEL
  // Flow. That is the one input set the A2A start message has to satisfy. A
  // nested subflow's inputs are fed by its parent's DataFlowEdges, never by the
  // start message, so the same shape there is not a dispatch failure
  // (OAS-RUNTIME-005 owns unsourced subflow inputs).
  if (parsed.component_type === "Flow") {
    const rootFlow = extractFlow(parsed);
    if (rootFlow) {
      findings.push(
        ...scanUnsatisfiableFlowInputs(
          rootFlow,
          describeAgentForFindings(parsed),
          resolvePackageName(parsed),
        ),
      );
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Invariant 1 — ApiNode placeholder/inputs parity (OAS-RUNTIME-001).
// ---------------------------------------------------------------------------

function scanApiNodePlaceholderInputsParity(
  flow: FlowComponent,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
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

function scanForJsTernaryPlaceholders(
  parsed: Record<string, unknown>,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  walkStrings(parsed, (text, path) => {
    const match = findJsTernaryPlaceholder(text);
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

function scanForFloatPropertyIntegerDefault(
  parsed: Record<string, unknown>,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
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
// Invariant 6 — cinatra_llm in source for every /api/llm-bridge ApiNode
// (OAS-RUNTIME-006).
//
// WayFlow's loader reads source OAS directly. The
// compile-time `injectCinatraLlmIntoApiNodes` (oas-compiler.ts) only runs
// during `agent_source_compile` / `agent_source_publish`. If the source
// OAS lacks `data.cinatra_llm` on a `/api/llm-bridge` ApiNode, the
// runtime body sent to the bridge has no provider hint → bridge falls
// through to the OpenAI default route (`dispatch.kind === "passthrough"`).
// That route depends on the Cinatra MCP tool list being reachable; when
// the operator's MCP tunnel is down, the bridge returns HTTP 500 with
// `424 Failed Dependency — Error retrieving tool list from MCP server`.
//
// Agents that need a specific provider/capability (e.g. media-transcript
// → Gemini media_input) MUST declare `data.cinatra_llm` directly in
// source. Generic OpenAI agents should too — declaring the provider in
// source makes the dependency on MCP availability explicit and lets the
// bridge skip the toolbox-resolution path for non-`cinatra-mcp` tools.
//
// Architectural rule: source OAS must be runtime-complete.
// Compiler/publisher transforms can validate, normalize, or backfill for
// publication, but cannot be the only place required runtime fields appear.
// ---------------------------------------------------------------------------

function scanForCinatraLlmInSource(
  parsed: Record<string, unknown>,
): ReviewFinding[] {
  // The rule only fires when the agent declares top-level
  // `metadata.cinatra.llm` — that's the trigger for the compile-time
  // `injectCinatraLlmIntoApiNodes` pass. Without top-level llm, the
  // agent legitimately uses the bridge's passthrough OpenAI default,
  // and there's nothing for compile-time to inject. The architectural
  // rule bans "compile-time is the only place required runtime fields
  // appear"; if there's no compile-time injection expected, the rule has
  // nothing to enforce.
  const topLevelLlm = (parsed.metadata as
    | { cinatra?: { llm?: unknown } }
    | undefined)?.cinatra?.llm;
  if (!isPlainObject(topLevelLlm)) return [];

  const findings: ReviewFinding[] = [];
  walkBridgeApiNodes(parsed, (node, path) => {
    const data = isPlainObject(node.data)
      ? (node.data as Record<string, unknown>)
      : null;
    const hasCinatraLlm =
      data !== null && isPlainObject(data.cinatra_llm);
    if (hasCinatraLlm) return;
    const id =
      typeof node.id === "string" ? node.id : (node.name as string) ?? "<unknown>";
    findings.push({
      code: "OAS-RUNTIME-006",
      severity: "blocker",
      message:
        `ApiNode "${id}" at ${path} targets /api/llm-bridge and the agent ` +
        `declares top-level metadata.cinatra.llm, but the ApiNode does ` +
        `not carry data.cinatra_llm in source. WayFlow loads source OAS ` +
        `directly; the compile-time ` +
        `injectCinatraLlmIntoApiNodes pass only runs during ` +
        `agent_source_compile/publish and never reaches the runtime body. ` +
        `Add data.cinatra_llm: { preferredProvider, preferredModel, ` +
        `capabilityRequired? } to the ApiNode's data block matching the ` +
        `top-level metadata.cinatra.llm declaration. See ` +
        `packages/agents/src/__tests__/source-oas-cinatra-llm-injection.test.ts ` +
        `for the contract.`,
      location: path,
      source: "deterministic",
    });
  });
  return findings;
}

function walkBridgeApiNodes(
  parsed: Record<string, unknown>,
  visit: (node: Record<string, unknown>, path: string) => void,
): void {
  walkApiNodes(parsed, (node, path) => {
    const url = node.url;
    if (typeof url === "string" && url.includes("/api/llm-bridge")) {
      visit(node, path);
    }
  });
}

/** Every ApiNode of a flow document, nested subflows included, whatever its target. */
function walkApiNodes(
  parsed: Record<string, unknown>,
  visit: (node: Record<string, unknown>, path: string) => void,
): void {
  forEachRunStep(parsed, ({ node, path }) => {
    if (node.component_type === "ApiNode") visit(node, path);
  });
}

/** A component the run reads as a step: where it sits, its holder and its identity. */
export type RunStep = {
  node: Record<string, unknown>;
  path: string;
  /** The path of the holder the step sits in ($referenced_components, subflow, subflows), "$" for the root. */
  holder: string;
  /** The step's identity at run time: its `id`. Steps that share an id are one step to the run. */
  id: string | null;
};

/**
 * cinatra#4897: the one traversal of the steps the run reads. The run decides
 * whether a step exists (hasApiNodeStep) and what tools it declares
 * (findStepToolDeclaration) over these components only, by their id; a model
 * step anywhere else is unknown to the run (step_tool_step_unknown).
 */
export function forEachRunStep(document: unknown, visit: (step: RunStep) => void): void {
  if (!isPlainObject(document)) return;
  walkFlowComponents(document, (node, path, holder) =>
    visit({ node, path, holder, id: typeof node.id === "string" && node.id !== "" ? node.id : null }),
  );
}

/**
 * Every flow component of a flow document (an object with a string
 * `component_type`), nested subflows included. The walk follows only the
 * component links ($referenced_components, subflow, a ParallelFlowNode's
 * subflows), never a node's payload (data, metadata, inputs, outputs).
 */
function walkFlowComponents(
  parsed: Record<string, unknown>,
  visit: (node: Record<string, unknown>, path: string, holder: string) => void,
): void {
  function go(node: unknown, path: string, holder: string): void {
    if (!isPlainObject(node)) return;
    const o = node as Record<string, unknown>;
    if (typeof o.component_type === "string") {
      visit(o, path, holder);
    }
    const refs = o.$referenced_components;
    if (isPlainObject(refs)) {
      for (const [k, v] of Object.entries(refs as Record<string, unknown>)) {
        go(v, `${path}.$referenced_components.${k}`, `${path}.$referenced_components`);
      }
    }
    // Subflow on a FlowNode
    const subflow = o.subflow;
    if (isPlainObject(subflow)) {
      go(subflow, `${path}.subflow`, `${path}.subflow`);
    }
    // Supported parallel flows may inline Flow objects instead of referencing
    // them from $referenced_components. Keep their indexed paths in findings.
    if (o.component_type === "ParallelFlowNode" && Array.isArray(o.subflows)) {
      o.subflows.forEach((inlineFlow, index) => {
        go(inlineFlow, `${path}.subflows[${index}]`, `${path}.subflows`);
      });
    }
    // cinatra#6415: the runtime library's catch node holds the step it wraps under
    // `flow` (the loader's wrapping of an optional step); the loader's own key list
    // (_NESTING_KEYS) and NESTING_KEYS include it.
    if (o.component_type === "PluginCatchExceptionNode" && isPlainObject(o.flow)) {
      go(o.flow, `${path}.flow`, `${path}.flow`);
    }
  }
  go(parsed, "$", "$");
}

// ---------------------------------------------------------------------------
// Invariant 16 — a model step in a holder the run does not read steps from
// (OAS-RUNTIME-016, cinatra#4897). The run knows a step only through
// forEachRunStep; a model-bridge ApiNode written anywhere else (an inline
// `nodes` entry, an agent's tools, a tool's flow) has its calls refused at run
// time with step_tool_step_unknown, or, when a read step carries the same id,
// answered with that step's declaration. The search follows ONLY the keys
// through which the specification nests components; a node's request payload
// (data, body, config, headers, metadata, ...) is never entered, so an object
// that merely looks like a step inside it is not one. It reports only a step the
// graph can reach: from the root, through those keys and through `$component_ref`
// into `$referenced_components` (every level of which is one registry). An entry
// nothing reachable refers to is never instantiated, so it is not a step of any
// run. Bounded work: one walk of the run's traversal, one walk of the nesting
// keys and one walk of the references, each component once.
// ---------------------------------------------------------------------------

function scanModelStepsOutsideRunSteps(parsed: Record<string, unknown>): ReviewFinding[] {
  const read = new Set<object>();
  const readIds = new Map<string, string>();
  forEachRunStep(parsed, ({ node, path, id }) => {
    read.add(node);
    if (id !== null && isModelBridgeApiNode(node) && !readIds.has(id)) readIds.set(id, path);
  });

  // One walk of the nesting keys: the registry (every `$referenced_components`
  // entry of every level, by its name) and each model step the run does not read,
  // with where it is written.
  const registry = new Map<string, Record<string, unknown>[]>();
  const unread: Array<{ node: Record<string, unknown>; path: string; holder: string }> = [];
  forEachNestedObject(parsed, (value, path, holder, refName) => {
    // A map of components: each entry sits in the map.
    if (refName !== undefined) registry.set(refName, [...(registry.get(refName) ?? []), value]);
    if (isModelBridgeApiNode(value) && !read.has(value)) unread.push({ node: value, path, holder });
  });
  if (unread.length === 0) return [];

  // One walk of the references: from the root, through the nesting keys, and
  // through a `$component_ref` into the registry. `$referenced_components` itself
  // is not entered (an entry is reached only by a reference to it), and a payload
  // key is never followed, so a reference written there reaches nothing. A
  // component is visited once, which also ends a reference cycle.
  const reached = new Set<object>();
  function reach(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(reach);
      return;
    }
    if (!isPlainObject(value)) return;
    const ref = value.$component_ref;
    if (typeof ref === "string") {
      for (const target of registry.get(ref) ?? []) reach(target);
      return;
    }
    if (reached.has(value)) return;
    reached.add(value);
    for (const key of NESTING_KEYS) {
      if (key !== "$referenced_components" && Object.prototype.hasOwnProperty.call(value, key)) reach(value[key]);
    }
  }
  reach(parsed);

  const findings: ReviewFinding[] = [];
  for (const { node, path, holder } of unread) {
    if (!reached.has(node)) continue;
    const id = typeof node.id === "string" && node.id !== "" ? node.id : null;
    const twin = id !== null ? readIds.get(id) : undefined;
    findings.push({
      code: "OAS-RUNTIME-016",
      severity: "blocker",
      message:
        `Model step "${gateLabel(node)}" at ${path} sits in ${holder}, which the run ` +
        `does not read steps from (the run reads steps only from $referenced_components, ` +
        `a subflow and a ParallelFlowNode's subflows). ` +
        (twin
          ? `Its id is also carried by the step at ${twin}, so its calls would be answered with that step's declaration. `
          : `Its calls are refused at run time (step_tool_step_unknown). `) +
        `Move the step into $referenced_components and reference it with $component_ref.`,
      location: path,
      source: "deterministic",
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Invariant 7 — toolbox_ids in source for every /api/llm-bridge ApiNode
// (OAS-RUNTIME-007). Same shape as OAS-RUNTIME-006 for cinatra_llm —
// `propagateToolboxesIntoApiNodes` (oas-compiler.ts) runs only at
// compile time, but WayFlow loads source. Without `data.toolbox_ids`
// in source, the bridge defaults to `["cinatra-mcp"]` and the agent's
// declared toolbox restriction (e.g. `["web_search"]`) is silently
// lost — bridge then shapes the full ~130-primitive MCP suite into the
// LLM call instead of the narrow set the author intended.
//
// Only fires when top-level `metadata.cinatra.toolboxes` is declared
// (the trigger for compile-time propagation). Agents that don't declare
// toolboxes are passthrough to the default and unaffected.
// ---------------------------------------------------------------------------

function scanForToolboxIdsInSource(
  parsed: Record<string, unknown>,
): ReviewFinding[] {
  const topLevel = (parsed.metadata as
    | { cinatra?: { toolboxes?: unknown } }
    | undefined)?.cinatra?.toolboxes;
  if (!Array.isArray(topLevel) || topLevel.length === 0) return [];
  if (!topLevel.every((t) => typeof t === "string")) return [];

  const findings: ReviewFinding[] = [];
  walkBridgeApiNodes(parsed, (node, path) => {
    const data = isPlainObject(node.data)
      ? (node.data as Record<string, unknown>)
      : null;
    const hasToolboxIds =
      data !== null && Array.isArray(data.toolbox_ids);
    if (hasToolboxIds) return;
    const id =
      typeof node.id === "string" ? node.id : (node.name as string) ?? "<unknown>";
    findings.push({
      code: "OAS-RUNTIME-007",
      severity: "blocker",
      message:
        `ApiNode "${id}" at ${path} targets /api/llm-bridge and the agent ` +
        `declares top-level metadata.cinatra.toolboxes, but the ApiNode ` +
        `does not carry data.toolbox_ids in source. WayFlow loads source ` +
        `OAS directly; the compile-time ` +
        `propagateToolboxesIntoApiNodes pass only runs during ` +
        `agent_source_compile/publish and never reaches the runtime body. ` +
        `Without source-side data.toolbox_ids, the bridge defaults to ` +
        `["cinatra-mcp"] and your declared toolbox restriction is silently ` +
        `lost. Add data.toolbox_ids: [...] to the ApiNode's data block ` +
        `matching the top-level metadata.cinatra.toolboxes declaration.`,
      location: path,
      source: "deterministic",
    });
  });
  return findings;
}

// ---------------------------------------------------------------------------
// Invariant 15 — a model-bridge step's declared tool list (OAS-RUNTIME-015).
//
// A model-bridge ApiNode may carry `metadata.cinatra.tools`: the list of the
// application's tools the step uses. The list is read by the step's id and
// validated with the flow. Names are checked for their form only; which names
// the application serves is decided where the tools are served. Since
// cinatra#6459 the run's offer does not read the list: the step is offered every
// tool, built-in tools and skills included. Two readers still read it: the
// publish decision's binding of an action to its step
// (run-action-decision-consumption.ts), and a model step inside an optional step
// (findOptionalStepToolLimit), which the optional-step check admitted as
// read-only on exactly its list.
// ---------------------------------------------------------------------------

export type StepToolDeclaration =
  | { kind: "undeclared" }
  | { kind: "declared"; tools: string[] }
  | { kind: "invalid"; reason: string };

// A model step is an ApiNode whose url PATH ends at the bridge route: the
// predicate of the llm-bridge wiring scan in validate-agent-json, read on the url
// without its query, fragment and trailing slash (WayFlow signs a step's call by
// the url it requests, and the bridge answers it whatever follows the path).
// `/api/llm-bridge?x=1`, `/api/llm-bridge#a` and `/api/llm-bridge/` are model
// steps; an ordinary ApiNode such as `/api/llm-bridge/status` is not one.
export function isModelBridgeApiNode(node: Record<string, unknown>): boolean {
  return (
    node.component_type === "ApiNode" &&
    typeof node.url === "string" &&
    isLlmBridgeUrl(urlPathOf(node.url))
  );
}

/** The url up to its first `?` or `#`, without trailing slashes. Plain index work, no pattern. */
function urlPathOf(url: string): string {
  const query = url.indexOf("?");
  const fragment = url.indexOf("#");
  let end = url.length;
  if (query !== -1) end = query;
  if (fragment !== -1 && fragment < end) end = fragment;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* "/" */) end -= 1;
  return url.slice(0, end);
}

function carriesStepToolKey(node: Record<string, unknown>): boolean {
  const metadata = node.metadata;
  if (!isPlainObject(metadata)) return false;
  const cinatra = metadata.cinatra;
  if (!isPlainObject(cinatra)) return false;
  return Object.prototype.hasOwnProperty.call(cinatra, "tools");
}

/**
 * Reads the tool list a node declares under `metadata.cinatra.tools`.
 * `undeclared`: the node carries no such key. `declared`: a list of distinct,
 * non-empty, lower-case names without whitespace, kept in written order (an
 * empty list declares no tools). `invalid`: anything else, with a short reason.
 */
export function readStepToolDeclaration(node: unknown): StepToolDeclaration {
  if (!isPlainObject(node) || !carriesStepToolKey(node)) {
    return { kind: "undeclared" };
  }
  const value = ((node.metadata as Record<string, unknown>).cinatra as Record<
    string,
    unknown
  >).tools;
  if (!Array.isArray(value)) {
    return { kind: "invalid", reason: "the value is not a list" };
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") {
      return { kind: "invalid", reason: "an entry is not a text value" };
    }
    if (entry.trim() === "") {
      return { kind: "invalid", reason: "an entry is empty or blank" };
    }
    if (/\s/.test(entry)) {
      return { kind: "invalid", reason: `the entry "${entry}" contains whitespace` };
    }
    if (entry !== entry.toLowerCase()) {
      return { kind: "invalid", reason: `the entry "${entry}" contains upper-case letters` };
    }
    if (seen.has(entry)) {
      return { kind: "invalid", reason: `the entry "${entry}" is written more than once` };
    }
    seen.add(entry);
  }
  return { kind: "declared", tools: [...(value as string[])] };
}

/**
 * Reads the declaration of the model-bridge step with the given id from a flow
 * document, nested subflows included. When several model-bridge steps carry the
 * id, the result is `invalid` if any one is, otherwise the names common to every
 * declared list; a step that declares nothing adds no name.
 */
export function findStepToolDeclaration(
  document: unknown,
  stepId: string,
): StepToolDeclaration {
  if (!isPlainObject(document)) return { kind: "undeclared" };
  const declared: string[][] = [];
  let invalid: StepToolDeclaration | null = null;
  walkBridgeApiNodes(document, (node) => {
    if (node.id !== stepId) return;
    const reading = readStepToolDeclaration(node);
    if (reading.kind === "invalid") invalid = invalid ?? reading;
    else if (reading.kind === "declared") declared.push(reading.tools);
  });
  if (invalid) return invalid;
  if (declared.length === 0) return { kind: "undeclared" };
  const [first, ...rest] = declared;
  return {
    kind: "declared",
    tools: first!.filter((name) => rest.every((list) => list.includes(name))),
  };
}

/**
 * Whether a flow document holds an ApiNode with the given id, nested subflows
 * included, whatever its target (cinatra#3745: the step a run's executing-source
 * proof names must be a step of the run's bound graph).
 */
export function hasApiNodeStep(document: unknown, stepId: string): boolean {
  if (!isPlainObject(document) || typeof stepId !== "string" || stepId === "") return false;
  let found = false;
  walkApiNodes(document, (node) => {
    if (node.id === stepId) found = true;
  });
  return found;
}

export type PublishingAncestorReading =
  | { kind: "resolved"; nodeId: string }
  | { kind: "unresolved" }
  | { kind: "ambiguous" }
  | { kind: "not_publishing"; nodeId: string };

/** The node kinds that can be the publishing action (the compiler's and the loader's set). */
const PUBLISHING_ACTION_KINDS = new Set(["ApiNode", "AgentNode", "FlowNode", "ParallelFlowNode"]);

/**
 * The top-level node of a flow document whose subtree holds the ApiNode step
 * with the given id (cinatra#3745). A publish decision is recorded only for a
 * top-level node that declares `metadata.cinatra.publishes: true`, keyed by its
 * key in the root `$referenced_components` (the compiler's
 * `collectPublishingSteps` and the loader's gate insertion), so the decision
 * that covers a step nested in a subflow is the decision of that ancestor. A
 * top-level step is its own ancestor.
 *
 * The walk starts at each top-level node (the root `nodes` list) and follows
 * `$referenced_components`, `subflow`, `subflows`, `nodes`, `start_node` and a
 * PluginCatchExceptionNode's `flow` (cinatra#6415); a
 * `$component_ref` resolves to the innermost enclosing `$referenced_components`
 * that holds its key. `unresolved`: no top-level node holds the step.
 * `ambiguous`: more than one does. `not_publishing`: the one that holds it does
 * not declare `publishes: true` (the JSON boolean) on a node of an action kind.
 */
export function findPublishingAncestor(document: unknown, stepId: string): PublishingAncestorReading {
  if (!isPlainObject(document) || typeof stepId !== "string" || stepId === "") return { kind: "unresolved" };
  const rootRefs = isPlainObject(document.$referenced_components) ? document.$referenced_components : {};
  const topLevel: string[] = [];
  for (const entry of Array.isArray(document.nodes) ? document.nodes : []) {
    const ref = resolveComponentRef(entry);
    if (ref !== null && Object.prototype.hasOwnProperty.call(rootRefs, ref) && !topLevel.includes(ref)) topLevel.push(ref);
  }
  const holdsStep = (start: unknown): boolean => {
    const seen = new Set<unknown>();
    const stack: Array<[unknown, Array<Record<string, unknown>>]> = [[start, [rootRefs]]];
    while (stack.length > 0) {
      const [value, scopes] = stack.pop()!;
      if (!isPlainObject(value) || seen.has(value)) continue;
      seen.add(value);
      const ref = resolveComponentRef(value);
      if (ref !== null) {
        for (let i = scopes.length - 1; i >= 0; i--) {
          if (Object.prototype.hasOwnProperty.call(scopes[i], ref)) {
            stack.push([scopes[i]![ref], scopes.slice(0, i + 1)]);
            break;
          }
        }
        continue;
      }
      if (value.component_type === "ApiNode" && value.id === stepId) return true;
      const refs = value.$referenced_components;
      const inner = isPlainObject(refs) ? [...scopes, refs] : scopes;
      if (isPlainObject(refs)) for (const child of Object.values(refs)) stack.push([child, inner]);
      for (const key of ["subflow", "start_node"]) stack.push([value[key], inner]);
      if (value.component_type === "PluginCatchExceptionNode") stack.push([value.flow, inner]);
      for (const key of ["subflows", "nodes"]) {
        const list = value[key];
        if (Array.isArray(list)) for (const child of list) stack.push([child, inner]);
      }
    }
    return false;
  };
  const holders = topLevel.filter((key) => holdsStep(rootRefs[key]));
  if (holders.length === 0) return { kind: "unresolved" };
  if (holders.length > 1) return { kind: "ambiguous" };
  const nodeId = holders[0]!;
  const node = rootRefs[nodeId] as Record<string, unknown>;
  const metadata = isPlainObject(node.metadata) ? node.metadata : null;
  const cinatra = metadata && isPlainObject(metadata.cinatra) ? metadata.cinatra : null;
  const publishes = cinatra !== null && cinatra.publishes === true;
  if (!publishes || typeof node.component_type !== "string" || !PUBLISHING_ACTION_KINDS.has(node.component_type)) {
    return { kind: "not_publishing", nodeId };
  }
  return { kind: "resolved", nodeId };
}

export type OptionalDeclarationReading =
  | { kind: "none" }
  | { kind: "declared"; nodeId: string | null; own: boolean };

/**
 * cinatra#6415 (the publish road's own refusal of an optional step that acts outward): whether the ApiNode step with
 * the given id declares `metadata.cinatra.optional`, or sits inside a node that does, anywhere the flow document
 * reaches. Only the key is read, whatever its value (the compile judges the declaration itself, checkOptionalSteps):
 * the publish road refuses an outward step on the word "optional" alone, so a malformed declaration cannot take the
 * step off it.
 *
 * The walk is the compile's own (`subtreeOf`, the reader `checkOptionalSteps` judges a declared step with), so the
 * compile, the loader and this reader agree on what a declared node holds: a reference written as
 * `{ "$component_ref": id }` or as a bare id resolves in the first scope that holds it, innermost registry first,
 * and the component it names is read in the scopes of the node that holds the reference (the loader's reading). A
 * component that two paths reach is read once, as the compile reads it. A reference object is read once too, so a
 * registry entry that refers to itself, or two that refer to each other, end the walk.
 *
 * `nodeId` is the id of the outermost declaring node that holds the step (the first one the walk reaches); `own` is
 * true when that node is the step itself. A step the walk does not reach reads as `none`. The flow root is no node:
 * a declaration on it is the compile's refusal (OPTIONAL_MISPLACED).
 */
export function findOptionalDeclarationOnPath(document: unknown, stepId: string): OptionalDeclarationReading {
  if (!isObj(document) || typeof stepId !== "string" || stepId === "") return { kind: "none" };
  for (const { comp, scopes } of subtreeOf(document, [])) {
    if (comp === document) continue;
    const cinatra = cinatraOf(comp);
    if (cinatra === null || !hasOwnKey(cinatra, "optional")) continue;
    // `scopes` starts with the component's own registry; subtreeOf takes the scopes outside it and adds it again.
    const outside = isObj(comp.$referenced_components) ? scopes.slice(1) : scopes;
    for (const held of subtreeOf(comp, outside)) {
      if (held.comp.component_type === "ApiNode" && held.comp.id === stepId) {
        return { kind: "declared", nodeId: typeof comp.id === "string" ? comp.id : null, own: held.comp === comp };
      }
    }
  }
  return { kind: "none" };
}

function scanForStepToolDeclarations(
  parsed: Record<string, unknown>,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  const idOf = (node: Record<string, unknown>): string =>
    typeof node.id === "string" ? node.id : (node.name as string) ?? "<unknown>";

  // (a) a model-bridge step whose declaration is not of the accepted form,
  // and the ids the model-bridge steps carry.
  const stepsById = new Map<string, Array<{ path: string; declares: boolean }>>();
  walkBridgeApiNodes(parsed, (node, path) => {
    const reading = readStepToolDeclaration(node);
    if (reading.kind === "invalid") {
      findings.push({
        code: "OAS-RUNTIME-015",
        severity: "blocker",
        message:
          `ApiNode "${idOf(node)}" at ${path} targets /api/llm-bridge and its ` +
          `metadata.cinatra.tools declaration is not accepted: ${reading.reason}. ` +
          `The form is metadata.cinatra.tools: a list of distinct lower-case ` +
          `tool names of the application.`,
        location: path,
        source: "deterministic",
      });
    }
    if (typeof node.id === "string") {
      const steps = stepsById.get(node.id) ?? [];
      steps.push({ path, declares: reading.kind === "declared" });
      stepsById.set(node.id, steps);
    }
  });

  // (b) the key on a node that is not a model-bridge step. The top-level
  // document is not a step and is left as it is read elsewhere.
  function walkOtherNodes(node: unknown, path: string, isRoot: boolean): void {
    if (!isPlainObject(node)) return;
    if (!isRoot && !isModelBridgeApiNode(node) && carriesStepToolKey(node)) {
      findings.push({
        code: "OAS-RUNTIME-015",
        severity: "blocker",
        message:
          `Node "${idOf(node)}" at ${path} carries metadata.cinatra.tools; the ` +
          `key is read on model-bridge steps only (an ApiNode whose url targets ` +
          `/api/llm-bridge). Declare the tools on the model-bridge step that uses them.`,
        location: path,
        source: "deterministic",
      });
    }
    const refs = node.$referenced_components;
    if (isPlainObject(refs)) {
      for (const [k, v] of Object.entries(refs)) {
        walkOtherNodes(v, `${path}.$referenced_components.${k}`, false);
      }
    }
    if (isPlainObject(node.subflow)) {
      walkOtherNodes(node.subflow, `${path}.subflow`, false);
    }
    if (node.component_type === "ParallelFlowNode" && Array.isArray(node.subflows)) {
      node.subflows.forEach((inlineFlow, index) => {
        walkOtherNodes(inlineFlow, `${path}.subflows[${index}]`, false);
      });
    }
    if (node.component_type === "PluginCatchExceptionNode" && isPlainObject(node.flow)) {
      walkOtherNodes(node.flow, `${path}.flow`, false);
    }
  }
  walkOtherNodes(parsed, "$", true);

  // (c) model-bridge steps that share an id while one of them declares: a
  // declaration is read by the step's id, so each such step needs its own.
  for (const [id, steps] of stepsById) {
    if (steps.length < 2 || !steps.some((s) => s.declares)) continue;
    findings.push({
      code: "OAS-RUNTIME-015",
      severity: "blocker",
      message:
        `Model-bridge steps share the id "${id}" (${steps
          .map((s) => s.path)
          .join(", ")}) and at least one of them declares metadata.cinatra.tools. ` +
        `A step's declaration is read by its id, so each model-bridge step that ` +
        `declares tools carries an id of its own.`,
      location: steps[0]!.path,
      source: "deterministic",
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Invariant 8 — Internal A2AAgent misuse (OAS-RUNTIME-008).
//
// A2A is the cross-instance / external agent protocol. Using `A2AAgent` for
// INTERNAL sub-agent composition inside the same WayFlow process is wrong
// for two reasons:
//   1. wayflowcore's AgentExecutionStep explicitly rejects typed `outputs`
//      on AgentNodes wrapping A2AAgent ("Only Agent, ManagerWorkers and
//      Swarm in AgentExecutionStep supports setting outputs ... A2AAgent ...
//      set the outputs to None"). The topology cannot return typed findings
//      to a parent flow.
//   2. It's wasted indirection — HTTP round-trip + serialization + another
//      deserialization for components already loaded in the same process.
//
// Canonical replacement patterns (use one):
//   - `FlowNode` with a subflow that vendors the child's Flow content with
//     prefixed node IDs (email-outreach-agent has working examples).
//   - A deterministic MCP primitive that orchestrates the call (TypeScript
//     handler that invokes child agents in-process and returns a structured
//     result). Best when the parent is a thin orchestrator with no HITL
//     surface of its own.
//
// Scope: blocker fires only when the A2AAgent's `agent_url` points back into
// the same Cinatra instance (internal composition). External / cross-
// instance A2A is the legitimate use case and is left untouched — the
// scanner does NOT globally ban A2AAgent.
//
// Internal-URL signals (any one triggers the blocker):
//   - `{{CINATRA_BASE_URL}}` template placeholder
//   - `localhost`, `127.0.0.1`, `0.0.0.0`, `::1` host (IPv4 + IPv6 loopback)
//   - `host.docker.internal` (docker-compose self-call)
//   - the `/api/a2a/agents/...` route prefix (ANY host) — this is Cinatra's
//     own internal A2A proxy route gated by CINATRA_BRIDGE_TOKEN; external
//     A2A traffic NEVER reaches it (per https://docs.cinatra.ai/references/platform/cross-instance-collaboration/).
//     A tunnel/public hostname pointing at this prefix
//     is still same-instance internal composition.
//   - relative URLs starting with `/api/a2a/agents/` (no scheme)
//
// External cross-instance A2A uses different route shapes (typically
// `/api/a2a` at the root, not `/api/a2a/agents/<vendor>/<slug>`) — the
// scanner does NOT touch those.
// ---------------------------------------------------------------------------

const INTERNAL_A2A_HOST_PATTERNS: RegExp[] = [
  /\{\{\s*CINATRA_BASE_URL\s*\}\}/,
  /https?:\/\/localhost(?::\d+)?(?:\/|$)/i,
  /https?:\/\/127\.0\.0\.1(?::\d+)?(?:\/|$)/i,
  /https?:\/\/0\.0\.0\.0(?::\d+)?(?:\/|$)/i,
  /https?:\/\/\[::1\](?::\d+)?(?:\/|$)/i,
  /https?:\/\/host\.docker\.internal(?::\d+)?(?:\/|$)/i,
];

const CINATRA_A2A_ROUTE_PREFIX = "/api/a2a/agents/";

function isInternalA2aUrl(agentUrl: string): "internal" | "external" {
  for (const pattern of INTERNAL_A2A_HOST_PATTERNS) {
    if (pattern.test(agentUrl)) return "internal";
  }
  // The Cinatra A2A route prefix is internal-composition plumbing regardless
  // of host. Per https://docs.cinatra.ai/references/platform/cross-instance-collaboration/, external A2A
  // traffic uses `/api/a2a` (no `/agents/` segment) and `/api/a2a/agents/`
  // is gated by CINATRA_BRIDGE_TOKEN — it's an internal WayFlow proxy.
  // A tunnel/public-host URL targeting this prefix is the realistic
  // failure mode the scanner is meant to stop. Treat as blocker.
  if (agentUrl.includes(CINATRA_A2A_ROUTE_PREFIX)) return "internal";
  return "external";
}

function scanForInternalA2aAgentMisuse(
  parsed: Record<string, unknown>,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];

  // Walk every object/array position so inline A2AAgent declarations under
  // AgentNode.agent, nodes[], subflow refs, etc. are caught — not just the
  // canonical $referenced_components keying. The OAS author can place an
  // A2AAgent anywhere in the tree; the scanner must follow.
  function visit(node: unknown, path: string): void {
    if (Array.isArray(node)) {
      node.forEach((item, idx) => visit(item, `${path}[${idx}]`));
      return;
    }
    if (!isPlainObject(node)) return;
    const o = node as Record<string, unknown>;

    if (o.component_type === "A2AAgent") {
      const agentUrl = typeof o.agent_url === "string" ? o.agent_url : "";
      const classification = isInternalA2aUrl(agentUrl);
      const id =
        typeof o.id === "string" ? o.id : (o.name as string) ?? "<unknown>";

      if (classification === "internal") {
        findings.push({
          code: "OAS-RUNTIME-008",
          severity: "blocker",
          message:
            `A2AAgent "${id}" at ${path} targets an internal URL (` +
            `${agentUrl || "<empty agent_url>"}). A2A is the cross-instance/` +
            `external protocol; internal sub-agent composition must use ` +
            `FlowNode subflow inlining (the email-outreach-agent pattern) ` +
            `or a deterministic MCP primitive. wayflowcore's ` +
            `AgentExecutionStep explicitly rejects typed outputs on AgentNodes ` +
            `wrapping A2AAgent, so this topology cannot return findings to a ` +
            `parent flow. See packages/agents/src/validate-oas-runtime-invariants.ts ` +
            `OAS-RUNTIME-008 ` +
            `for the architectural rule.`,
          location: path,
          source: "deterministic",
        });
      }
    }

    // Recurse into every key/value (not just $referenced_components).
    for (const [k, v] of Object.entries(o)) {
      visit(v, `${path}.${k}`);
    }
  }

  visit(parsed, "$");
  return findings;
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
function isPythonTruthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === 0 || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

const HITL_GATE_DOC =
  "See docs/internals/workflows/agent-run-hitl-prompt-primitives.md " +
  '("Pinned-runtime contract for the gate node", cinatra#1830/#2140).';

function scanInputMessageGateMountability(
  parsed: Record<string, unknown>,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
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
    const badTitles = titles.filter(
      (t): t is string | null => t === null || !GATE_INPUT_TITLE_RE.test(t),
    );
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

    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const t of titles as string[]) {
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

// OAS-RUNTIME-013 (cinatra#4150): a review step marked for artifact review
// (metadata.cinatra.artifactReview.targetsInput) must be an InputMessageNode
// listed directly in the root flow, and its named targets input must be one the
// run can supply. The traces:
//   - The compiler sets the marker (artifactReviewTargetsInput) only in its
//     InputMessageNode branch, over the steps it builds from the root flow's
//     `nodes` (packages/agents/src/oas-compiler.ts); a marked node anywhere else
//     never becomes a review step.
//   - The run reads the targets from two places, in this order
//     (resolveDeclaredReviewTargets, src/lib/artifacts/artifact-review-target.ts):
//     the step's pause payload, then the run's start parameters. The pause
//     payload carries the step's declared inputs only when it sets
//     surfaceGateInputs: true (the compiler's surfaceGateInputKeys, cinatra#4457);
//     the start parameters carry a start input, a name that both the root flow
//     and its StartNode declare (as OAS-RUNTIME-004/005 read it).
// Limits: this rule does not prove that a value actually arrives. A surfaced
// input that nothing feeds, a producer that runs after the step, or a step the
// run never reaches is not judged here (cinatra#4897).
function scanReviewStepTargets(parsed: Record<string, unknown>): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  const refs = isPlainObject(parsed.$referenced_components) ? parsed.$referenced_components : {};
  const rootSteps = new Set<object>();
  for (const entry of Array.isArray(parsed.nodes) ? parsed.nodes : []) {
    const key = resolveComponentRef(entry);
    if (key !== null && isPlainObject(refs[key])) rootSteps.add(refs[key] as object);
  }
  const root = extractFlow(parsed);
  const startInputs = new Set(
    (root?.startNode?.inputTitles ?? []).filter((t) => root!.flowInputTitles.includes(t)),
  );
  walkFlowComponents(parsed, (node, path) => {
    const target = readArtifactReviewTargetsInput(node);
    if (target === undefined) return;
    let why: string | null = null;
    if (node.component_type !== "InputMessageNode" || !rootSteps.has(node)) {
      why = "it is not an InputMessageNode listed in the root flow's nodes, so the compiler never makes it a review step";
    } else if (!startInputs.has(target)) {
      const cinatra = (node.metadata as { cinatra?: Record<string, unknown> }).cinatra ?? {};
      const declared = Array.isArray(node.inputs) && node.inputs.some((i) => isPlainObject(i) && i.title === target);
      if (cinatra.surfaceGateInputs !== true) {
        why = `"${target}" is not a start input of the root flow and the step does not set metadata.cinatra.surfaceGateInputs: true`;
      } else if (!declared) {
        why = `"${target}" is not a start input of the root flow and not one of the step's declared inputs`;
      }
    }
    if (why === null) return;
    findings.push({
      code: "OAS-RUNTIME-013",
      severity: "blocker",
      message:
        `Review step "${gateLabel(node)}" names its targets input "${target}" ` +
        `(metadata.cinatra.artifactReview.targetsInput), but ${why}. The run then ` +
        `opens the review with no artifact. Make it a root-flow InputMessageNode and ` +
        `either declare "${target}" as a start input (root flow and StartNode) or ` +
        `declare it as a step input and set surfaceGateInputs: true.`,
      location: path,
      source: "deterministic",
    });
  });
  return findings;
}

function gateLabel(node: Record<string, unknown>): string {
  const id = node["id"];
  if (typeof id === "string" && id.length > 0) return id;
  const name = node["name"];
  if (typeof name === "string" && name.length > 0) return name;
  return "<unnamed>";
}

// ---------------------------------------------------------------------------
// Invariant 4 — agent_run_id propagation (OAS-RUNTIME-004).
// ---------------------------------------------------------------------------

function scanAgentRunIdPropagation(flow: FlowComponent): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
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
    const dfeInto = flow.dfes.filter(
      (e) =>
        e.destinationNodeRef === node.id && e.destinationInput === "agent_run_id",
    );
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
    const startInputs = flow.startNode ? new Set(flow.startNode.inputTitles) : new Set<string>();
    const flowInputs = new Set(flow.flowInputTitles);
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
          `the Flow root inputs[] AND the StartNode inputs[]. ` +
          `Flow inputs: [${[...flowInputs].join(", ")}]. ` +
          `StartNode inputs: [${[...startInputs].join(", ")}].`,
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

function scanEndNodeOutputSources(flow: FlowComponent): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  if (!flow.endNode) return findings;
  const flowInputTitles = new Set(flow.flowInputTitles);
  const startInputTitles = flow.startNode
    ? new Set(flow.startNode.inputTitles)
    : new Set<string>();

  for (const output of flow.endNode.outputTitles) {
    // (a) DFE feeds this output directly.
    const dfeIntoEnd = flow.dfes.some(
      (e) =>
        e.destinationNodeRef === flow.endNodeRef &&
        e.destinationInput === output,
    );
    if (dfeIntoEnd) continue;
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
// Invariant 14 — a declared Flow input the run can never carry
// (OAS-RUNTIME-014, cinatra#3003).
// ---------------------------------------------------------------------------

/**
 * Name the offending package as `vendor/package@version`, read from the OAS's
 * own `metadata.cinatra`. Falls back to the Flow `id` (the package name by
 * convention) so a finding ALWAYS names something an operator can act on, even
 * for an OAS that omits the optional `packageVersion`.
 */
function describeAgentForFindings(parsed: Record<string, unknown>): string {
  const metadata = isPlainObject(parsed.metadata)
    ? (parsed.metadata as Record<string, unknown>)
    : {};
  const cinatra = isPlainObject(metadata.cinatra)
    ? (metadata.cinatra as Record<string, unknown>)
    : {};
  const name =
    typeof cinatra.packageName === "string" && cinatra.packageName
      ? cinatra.packageName
      : typeof parsed.id === "string" && parsed.id
        ? parsed.id
        : "<unknown agent>";
  const version =
    typeof cinatra.packageVersion === "string" && cinatra.packageVersion
      ? `@${cinatra.packageVersion}`
      : "";
  return `${name}${version}`;
}

/**
 * A HIDDEN input is satisfiable at dispatch through exactly three doors:
 *   (a) it declares a `default` — the runtime accepts a start message without
 *       it and substitutes the default;
 *   (b) the PLATFORM writes it unprompted — the shared set in
 *       `scripts/extensions/platform-supplied-flow-inputs.mjs`, which is the
 *       same constant `buildWayflowInitialMessagePayload` keys its writes off;
 *   (c) a KNOWN CALLER always pre-supplies it, recorded as a bounded
 *       per-(package, input) exemption in that same module.
 *
 * `metadata.cinatra.required` is deliberately NOT a door. Naming a hidden input
 * required does not get it collected — `execution.ts`'s `pendingFields` drops
 * every `x-hidden` field before it checks presence, and neither the `agent_run`
 * tool nor the published agent tools enforce a template's required list — so
 * honouring it here would silence the check without making the run satisfiable.
 *
 * A hidden input through none of these is dead on arrival: the package installs,
 * arms a schedule, the tick fires, a child run is created, and the runtime
 * refuses the conversation naming an input nobody was ever shown. Catch it
 * here, where the message can name the agent and the field.
 *
 * The FLOW's own `inputs` is the authoritative descriptor: pyagentspec starts
 * the conversation from it, so a default there — not on the StartNode copy the
 * host compiler reads — is what makes the runtime accept an omission.
 */
function scanUnsatisfiableFlowInputs(
  flow: FlowComponent,
  agentLabel: string,
  packageName: string,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  for (const title of flow.startHidden) {
    if (!flow.flowInputTitles.includes(title)) continue;
    if (flow.flowInputDefaults.has(title)) continue;
    if (PLATFORM_SUPPLIED_FLOW_INPUTS.includes(title)) continue;
    if (isExemptFromUnsatisfiableInputCheck(packageName, title)) continue;
    findings.push({
      code: "OAS-RUNTIME-014",
      severity: "blocker",
      message:
        `${agentLabel}: hidden Flow input "${title}" can never be supplied ` +
        `at run time. It is in the StartNode's metadata.cinatra.hidden (so no ` +
        `operator is ever shown it), the Flow declares it with no "default" ` +
        `(so the runtime demands it in the start message anyway), and it is ` +
        `not one of the inputs the platform writes unprompted ` +
        `(${PLATFORM_SUPPLIED_FLOW_INPUTS.join(", ")}). A run of this agent ` +
        `arms, fires, reaches the runtime and is refused there with ` +
        `\`Cannot start conversation because of missing inputs ` +
        `"${title}"\`, before any model call. Fix with ONE of: (a) give the ` +
        `Flow input a "default" — \`"default": ""\` is the shape every other ` +
        `bundled runtime agent uses for its hidden inputs (mirror it onto the ` +
        `StartNode descriptor, whose inputs and outputs pyagentspec requires to ` +
        `stay equal); (b) drop it from the Flow inputs[] if nothing consumes ` +
        `it; (c) if one specific caller always pre-supplies it on the run, ` +
        `record that as a bounded exemption in ` +
        `scripts/extensions/platform-supplied-flow-inputs.mjs. Naming it in ` +
        `metadata.cinatra.required does NOT work: the setup loop drops every ` +
        `hidden field whether or not it is required. See ` +
        `docs/developing-agents.md.`,
      location: `inputs[] "${title}" (Flow "${flow.flowId}")`,
      source: "deterministic",
    });
  }
  return findings;
}

/**
 * Titles of the input descriptors that declare an explicit `default`.
 *
 * `"default" in input` — not a truthiness test. `"default": ""` is the
 * canonical hidden-input declaration across the bundled runtime agent set, and
 * a falsy-but-present default satisfies the runtime exactly like any other.
 */
function extractDefaultedTitles(rawInputs: unknown): Set<string> {
  if (!Array.isArray(rawInputs)) return new Set();
  return new Set(
    rawInputs
      .filter(isPlainObject)
      .filter((i) => "default" in i)
      .map((i) => i.title)
      .filter((t): t is string => typeof t === "string"),
  );
}

/** The bare package name, for the per-(package, input) exemption lookup. */
function resolvePackageName(parsed: Record<string, unknown>): string {
  const metadata = isPlainObject(parsed.metadata)
    ? (parsed.metadata as Record<string, unknown>)
    : {};
  const cinatra = isPlainObject(metadata.cinatra)
    ? (metadata.cinatra as Record<string, unknown>)
    : {};
  if (typeof cinatra.packageName === "string" && cinatra.packageName) {
    return cinatra.packageName;
  }
  return typeof parsed.id === "string" ? parsed.id : "";
}

/**
 * One list out of the StartNode's `metadata.cinatra` — `required` (the APP's
 * list, the only fields the setup loop collects; `oas-compiler.ts` step 7
 * copies it verbatim into the compiled `inputSchema.required`) or `hidden`
 * (the fields marked `x-hidden` and never rendered).
 */
function extractStartStringList(
  rawStartNode: unknown,
  key: "required" | "hidden",
): string[] {
  if (!isPlainObject(rawStartNode)) return [];
  const metadata = (rawStartNode as Record<string, unknown>).metadata;
  if (!isPlainObject(metadata)) return [];
  const cinatra = (metadata as Record<string, unknown>).cinatra;
  if (!isPlainObject(cinatra)) return [];
  const list = (cinatra as Record<string, unknown>)[key];
  if (!Array.isArray(list)) return [];
  return list.filter((t): t is string => typeof t === "string");
}

// ---------------------------------------------------------------------------
// Graph extraction — builds a normalized view of one Flow component
// (the top-level Flow, plus any subflows nested under $referenced_components).
// ---------------------------------------------------------------------------

interface FlowComponent {
  flowId: string;
  flowInputTitles: string[];
  /**
   * Titles of the Flow inputs that declare an explicit `default`. The RUNTIME
   * accepts a start message without these; every other declared input must
   * arrive in the message or `start_conversation` refuses (OAS-RUNTIME-014).
   */
  flowInputDefaults: Set<string>;
  startNodeRef: string;
  startNode: { inputTitles: string[] } | null;
  /**
   * The StartNode's `metadata.cinatra.required` — the APP's list, the only
   * fields the setup loop collects (`oas-compiler.ts` step 7 copies it into the
   * compiled `inputSchema.required`). Empty when the node declares none.
   */
  startRequired: string[];
  /**
   * The StartNode's `metadata.cinatra.hidden` — the fields the compiler marks
   * `x-hidden` and the setup form never renders (`oas-compiler.ts` step 7).
   */
  startHidden: string[];
  endNodeRef: string;
  endNode: { outputTitles: string[] } | null;
  apiNodes: Array<{
    id: string;
    inputTitles: string[];
    inputDefaults: Map<string, unknown>;
    inputsExplicit: boolean;
    placeholderSourceText: string;
    /** ApiNode `url` (null when absent/non-string) — passthrough-route detection. */
    url: string | null;
    /** Literal `data.tool` selection (null when absent/non-string/templated). */
    tool: string | null;
  }>;
  dfes: Array<{
    sourceNodeRef: string;
    sourceOutput: string;
    destinationNodeRef: string;
    destinationInput: string;
  }>;
}

function* iterFlowComponents(
  parsed: Record<string, unknown>,
): Generator<FlowComponent, void, unknown> {
  // Recursive subflow traversal. Walk the tree of Flow components rooted
  // at `parsed`, yielding every Flow at every depth.
  // A `visited` set protects against `$referenced_components` cycles
  // (`$component_ref` can in principle point at a Flow that already
  // appeared higher in the tree).
  const visited = new Set<object>();
  yield* walkFlows(parsed, visited);
}

function* walkFlows(
  node: unknown,
  visited: Set<object>,
): Generator<FlowComponent, void, unknown> {
  if (!isPlainObject(node)) return;
  if (visited.has(node)) return;
  visited.add(node);

  if (node.component_type === "Flow") {
    const flow = extractFlow(node as Record<string, unknown>);
    if (flow) yield flow;
  }

  // Descend into $referenced_components (where nested Flow components +
  // their own subflows live).
  const refs = (node as Record<string, unknown>).$referenced_components;
  if (isPlainObject(refs)) {
    for (const value of Object.values(refs)) {
      yield* walkFlows(value, visited);
    }
  }

  // pyagentspec also allows a FlowNode component to embed a subflow
  // directly under a `subflow` field. Descend into that branch too —
  // catches nested-FlowNode cases that don't live under
  // $referenced_components.
  const subflow = (node as Record<string, unknown>).subflow;
  if (isPlainObject(subflow)) {
    yield* walkFlows(subflow, visited);
  }
}

function extractFlow(
  raw: Record<string, unknown>,
): FlowComponent | null {
  const flowId =
    typeof raw.id === "string" ? raw.id : (raw.name as string) ?? "<unknown>";
  const flowInputs = Array.isArray(raw.inputs) ? raw.inputs : [];
  const flowInputTitles = flowInputs
    .filter(isPlainObject)
    .map((i) => i.title as string)
    .filter((t): t is string => typeof t === "string");
  const flowInputDefaults = extractDefaultedTitles(raw.inputs);

  const startNodeRef = resolveComponentRef(raw.start_node) ?? "start";
  const endNodes = listEndNodes(raw);
  const endNodeRef = endNodes[0]?.id ?? "end";

  const refs = isPlainObject(raw.$referenced_components)
    ? (raw.$referenced_components as Record<string, unknown>)
    : {};

  const startNode = isPlainObject(refs[startNodeRef])
    ? extractIoNode(refs[startNodeRef] as Record<string, unknown>)
    : null;
  const startRequired = extractStartStringList(refs[startNodeRef], "required");
  const startHidden = extractStartStringList(refs[startNodeRef], "hidden");
  const endNode = endNodes[0] ?? null;

  const apiNodes: FlowComponent["apiNodes"] = [];
  for (const [id, value] of Object.entries(refs)) {
    if (!isPlainObject(value)) continue;
    if ((value as Record<string, unknown>).component_type !== "ApiNode") continue;
    const apiNode = value as Record<string, unknown>;
    // pyagentspec auto-infers placeholder names as string-typed inputs when
    // the `inputs` field is ABSENT from the OAS. Parity (OAS-RUNTIME-001)
    // applies only when `inputs` is explicitly declared as an array — even
    // an empty `inputs: []` is an explicit assertion. See email-outreach
    // context_setup for the canonical "no inputs[]" reference.
    const inputsField = apiNode.inputs;
    const inputsExplicit = Array.isArray(inputsField);
    const inputTitles: string[] = [];
    const inputDefaults = new Map<string, unknown>();
    if (inputsExplicit) {
      for (const raw of inputsField as unknown[]) {
        if (!isPlainObject(raw)) continue;
        const desc = raw as Record<string, unknown>;
        if (typeof desc.title !== "string") continue;
        inputTitles.push(desc.title);
        if ("default" in desc) inputDefaults.set(desc.title, desc.default);
      }
    }
    const url = typeof apiNode.url === "string" ? apiNode.url : null;
    const dataBlock = isPlainObject(apiNode.data) ? apiNode.data : null;
    const tool =
      dataBlock !== null && typeof dataBlock.tool === "string" ? dataBlock.tool : null;
    apiNodes.push({
      id,
      inputTitles,
      inputDefaults,
      inputsExplicit,
      placeholderSourceText: serializeApiNodePlaceholderSources(apiNode),
      url,
      tool,
    });
  }

  const dfesRaw = Array.isArray(raw.data_flow_connections)
    ? raw.data_flow_connections
    : [];
  const dfes = dfesRaw
    .filter(isPlainObject)
    .filter(
      (e) => (e as Record<string, unknown>).component_type === "DataFlowEdge",
    )
    .map((e) => {
      const o = e as Record<string, unknown>;
      return {
        sourceNodeRef: resolveComponentRef(o.source_node) ?? "<unknown>",
        sourceOutput: typeof o.source_output === "string" ? o.source_output : "",
        destinationNodeRef:
          resolveComponentRef(o.destination_node) ?? "<unknown>",
        destinationInput:
          typeof o.destination_input === "string" ? o.destination_input : "",
      };
    });

  return {
    flowId,
    flowInputTitles,
    flowInputDefaults,
    startNodeRef,
    startNode,
    startRequired,
    startHidden,
    endNodeRef,
    endNode: endNode
      ? { outputTitles: endNode.outputs.map((o) => o.title) }
      : null,
    apiNodes,
    dfes,
  };
}

function extractIoNode(
  raw: Record<string, unknown>,
): { inputTitles: string[] } | null {
  const inputs = Array.isArray(raw.inputs) ? raw.inputs : [];
  const inputTitles = inputs
    .filter(isPlainObject)
    .map((i) => i.title as string)
    .filter((t): t is string => typeof t === "string");
  return { inputTitles };
}

function listEndNodes(
  raw: Record<string, unknown>,
): Array<{ id: string; outputs: Array<{ title: string }> }> {
  const refs = isPlainObject(raw.$referenced_components)
    ? (raw.$referenced_components as Record<string, unknown>)
    : {};
  const result: Array<{ id: string; outputs: Array<{ title: string }> }> = [];
  for (const [id, value] of Object.entries(refs)) {
    if (!isPlainObject(value)) continue;
    const v = value as Record<string, unknown>;
    if (v.component_type !== "EndNode") continue;
    const outputs = Array.isArray(v.outputs) ? v.outputs : [];
    const outputTitles = outputs
      .filter(isPlainObject)
      .map((o) => (o as Record<string, unknown>).title)
      .filter((t): t is string => typeof t === "string")
      .map((t) => ({ title: t }));
    result.push({ id, outputs: outputTitles });
  }
  return result;
}

function serializeApiNodePlaceholderSources(
  apiNode: Record<string, unknown>,
): string {
  const parts: string[] = [];
  for (const key of APINODE_PLACEHOLDER_SOURCES) {
    const value = apiNode[key];
    if (value === undefined) continue;
    // Serialize JSON so nested fields like `data.user` and `headers["X-Foo"]`
    // contribute their string values. pyagentspec walks the same nested
    // structures; JSON.stringify gives a stable text representation that
    // catches every placeholder regardless of nesting depth.
    parts.push(JSON.stringify(value));
  }
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// Utilities.
// ---------------------------------------------------------------------------

function inferPlaceholderSet(text: string): Set<string> {
  const result = new Set<string>();
  PLACEHOLDER_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PLACEHOLDER_REGEX.exec(text)) !== null) {
    const name = m[1];
    if (!name) continue;
    // Env-var placeholders (`{{CINATRA_BASE_URL}}`, `{{SOME_ENV}}`) are
    // substituted by agent_loader.py BEFORE pyagentspec sees the OAS,
    // so they must NOT be treated as flow input descriptors.
    if (ENV_VAR_PLACEHOLDER.test(name)) continue;
    result.add(name);
  }
  return result;
}

function setDiff<T>(a: Set<T>, b: Set<T>): Set<T> {
  const out = new Set<T>();
  for (const x of a) if (!b.has(x)) out.add(x);
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function resolveComponentRef(value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  const ref = (value as Record<string, unknown>)["$component_ref"];
  return typeof ref === "string" ? ref : null;
}

function walkStrings(
  obj: unknown,
  visit: (text: string, path: string) => void,
  path = "$",
): void {
  if (typeof obj === "string") {
    visit(obj, path);
  } else if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      walkStrings(obj[i], visit, `${path}[${i}]`);
    }
  } else if (isPlainObject(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      walkStrings(v, visit, `${path}.${k}`);
    }
  }
}

function walkPropertyDescriptors(
  obj: unknown,
  visit: (descriptor: { type?: unknown; default?: unknown; title?: unknown }, path: string) => void,
  path = "$",
): void {
  if (isPlainObject(obj)) {
    const o = obj as Record<string, unknown>;
    // Recognize "property descriptor" by the shape `{ title: string,
    // type: string }` — same pattern pyagentspec uses.
    if (typeof o.title === "string" && typeof o.type === "string") {
      visit(o as { type: unknown; default?: unknown; title?: unknown }, path);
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

// ===========================================================================
// ADVISORY artifact-parity scanner (cinatra#924) — OAS-RUNTIME-009..012.
//
// SEPARATE from `scanOasForRuntimeInvariantFindings`: this export is wired ONLY
// into `/api/oas-lint/scan-all` and emits WARNING-severity findings only, so it
// can never hard-gate a publish (scan-all re-stamps findings to the
// blocker-authorized `rule-check` source — a blocker here WOULD block, so
// warnings-only is a hard invariant of this surface). It reuses the #923 binding
// grammar as the SINGLE recognition source (no duplicate parser).
// ===========================================================================

/**
 * Passthrough object/artifact WRITE tools. Mirrors the write subset of the
 * `/api/agents/passthrough` `ALLOWED_TOOLS` (#925); read-only tools
 * (`objects_classify`) are intentionally excluded. `trigger_config_set` is
 * config plumbing, not an object/artifact write, so it is not listed.
 */
export const ARTIFACT_PARITY_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "objects_save",
  // cinatra#5668: many records of one declared type in one call — a write.
  "objects_save_many",
  "objects_update",
  ARTIFACT_MATERIALIZE_TOOL,
  // cinatra#4223: the page capture files an artifact — a write.
  ARTIFACT_PAGE_CAPTURE_TOOL,
]);

/**
 * String fields whose NATURAL-LANGUAGE body can instruct an LLM to call a
 * persistence primitive (the legacy prose pattern the declarative binding
 * replaces). A `data.tool` value is a STRUCTURAL selection, not prose, and is
 * deliberately absent here so a legitimate `objects_save` tool node is never
 * flagged as prose. `description` is excluded — it documents intent, it does
 * not instruct the model.
 */
const PROSE_PROMPT_KEYS: ReadonlySet<string> = new Set([
  "system_prompt",
  "prompt_template",
  "instructions",
  "task",
  "taskSpec",
  "system",
  "user",
  "message",
]);

/**
 * Legacy persistence primitives whose PROSE instruction is the anti-pattern —
 * a declarative EndNode binding (`outputs[].cinatra.artifact`) or an
 * `artifact_materialize` passthrough node replaces prompt-driven persistence.
 */
const LEGACY_PERSISTENCE_PROSE_TOKENS = [
  "artifact_authoring_emit",
  "objects_save",
] as const;

/**
 * Advisory artifact-parity scan (WARNING-only). Surfaced fleet-wide via
 * `/api/oas-lint/scan-all`. `opts.produces` = the sibling package.json
 * `cinatra.produces` extension ids (null/undefined ⇒ unknown ⇒ the coverage
 * check is skipped; grammar/dataflow/riskClass/prose checks still run).
 */
export function scanOasForArtifactParityFindings(
  parsed: Record<string, unknown>,
  opts?: {
    produces?: readonly string[] | null;
    /** The sibling package.json `cinatra.dependsOn` artifact-extension ids —
     *  the second half of "neither declares nor depends on" (enabler 0.16).
     *  Null/undefined ⇒ unknown. */
    dependsOn?: readonly string[] | null;
    /** The registered OWNER of a scanned type id (cinatra#3597) — threaded to
     *  `scanOasForUndeclaredTypeSaves`; null/undefined ⇒ the id's own reading. */
    resolveTypeOwner?: ((typeId: string) => string | null) | null;
  },
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  const produces = opts?.produces ?? null;

  // OAS-RUNTIME-009 — declared production ⇒ runnable materialization edge.
  // Single grammar source: the #923 collectors.
  const bindingResult = collectArtifactBindingsFromOasDocument(parsed, { produces });
  const materializeResult = collectArtifactMaterializeNodesFromOasDocument(parsed, {
    produces,
  });
  const imageResult = collectArtifactImageNodesFromOasDocument(parsed, { produces });

  // (a) Advisory mirror of the grammar errors the compile/publish gate
  // HARD-BLOCKS (oas-compiler step 10b/10c). WARNING here — Layer 3 is advisory.
  for (const err of [...bindingResult.errors, ...materializeResult.errors]) {
    findings.push({
      code: "OAS-RUNTIME-009",
      severity: "warning",
      message:
        `Artifact binding / artifact_materialize annotation is invalid and does not ` +
        `count as a materialization edge (the compile/publish gate rejects it as a ` +
        `hard error): ${err}`,
      source: "deterministic",
    });
  }

  // (b) Coverage — each declared produces extension needs at least one valid
  // edge. WARNING (produces-without-materialization; existing repos trip this).
  if (produces != null) {
    const covered = new Set<string>();
    for (const b of bindingResult.bindings) covered.add(b.binding.extension);
    for (const n of materializeResult.nodes) covered.add(n.extension);
    for (const n of imageResult.nodes) covered.add(n.extension);
    for (const ext of produces) {
      if (covered.has(ext)) continue;
      findings.push({
        code: "OAS-RUNTIME-009",
        severity: "warning",
        message:
          `package.json cinatra.produces declares "${ext}" but the OAS has no runnable ` +
          `materialization edge for it. Add an EndNode output binding ` +
          `(outputs[].cinatra.artifact with extension "${ext}"), an artifact_materialize ` +
          `passthrough ApiNode targeting "${ext}", or an artifact_image_generate or ` +
          `artifact_page_capture passthrough ` +
          `step filing "${ext}". Until migrated, the declared artifact is ` +
          `never persisted at run completion. (Advisory now; the publish contract flips this ` +
          `to a republish BLOCK once the fleet migration completes — cinatra#924.)`,
        source: "deterministic",
      });
    }
  }

  // OAS-RUNTIME-010 — passthrough write nodes must have declared dataflow deps.
  for (const flow of iterFlowComponents(parsed)) {
    findings.push(...scanPassthroughWriteDataflow(flow));
  }

  // OAS-RUNTIME-011 (riskClass mislabel) + OAS-RUNTIME-012 (legacy prose) walk
  // the whole component tree — a node can carry metadata.cinatra.riskClass at any
  // depth, and prose can live in any prompt field.
  findings.push(...scanRiskClassMislabels(parsed));
  findings.push(...scanLegacyPersistenceProse(parsed));

  // OAS-RUNTIME-013 — a step that saves a type the agent neither declares nor
  // depends on (enabler 0.16 of `PLAN: Agents Lifecycle (C)`).
  findings.push(
    ...scanOasForUndeclaredTypeSaves(parsed, {
      produces,
      dependsOn: opts?.dependsOn ?? null,
      resolveTypeOwner: opts?.resolveTypeOwner ?? null,
    }),
  );

  return findings;
}

// OAS-RUNTIME-010 — every passthrough object/artifact write node feeds each of
// its consumed inputs from a declared DataFlowEdge (or an input default). Mirrors
// the DFE-into checks of OAS-RUNTIME-004/005. WARNING-only.
function scanPassthroughWriteDataflow(flow: FlowComponent): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  for (const node of flow.apiNodes) {
    if (!isHostPassthroughUrl(node.url)) continue;
    if (node.tool === null || !ARTIFACT_PARITY_WRITE_TOOLS.has(node.tool)) continue;
    // Parity only meaningful when inputs[] is explicitly declared; an absent
    // inputs[] means pyagentspec auto-infers, and there is no declared input to
    // require an edge for.
    if (!node.inputsExplicit) continue;
    const placeholders = inferPlaceholderSet(node.placeholderSourceText);
    for (const input of node.inputTitles) {
      // Only inputs actually consumed as a bare {{ name }} flow variable in the
      // node body require a sourcing edge; a defaulted input is self-satisfying.
      if (!placeholders.has(input)) continue;
      if (node.inputDefaults.has(input)) continue;
      const hasDfe = flow.dfes.some(
        (e) => e.destinationNodeRef === node.id && e.destinationInput === input,
      );
      if (hasDfe) continue;
      findings.push({
        code: "OAS-RUNTIME-010",
        severity: "warning",
        message:
          `Passthrough write node "${node.id}" (tool "${node.tool}") consumes input ` +
          `"${input}" but no DataFlowEdge sources it and it has no default. A persistence ` +
          `write should have a declared dataflow dependency edge for every input it writes ` +
          `from, so the run's provenance graph is complete. Add a DataFlowEdge whose ` +
          `destination_node is "${node.id}" and destination_input is "${input}".`,
        location: `$referenced_components.${node.id} (Flow "${flow.flowId}")`,
        source: "deterministic",
      });
    }
  }
  return findings;
}

// OAS-RUNTIME-011 — a node labeled read_only that invokes a write tool. The
// Trigger/HITL gate reads riskClass to decide gating; a read_only label on a
// write silently ungates a side effect. WARNING-only (the #924 ratchet keeps
// this advisory day one — blog-pipeline's seam writes trip it).
function scanRiskClassMislabels(parsed: Record<string, unknown>): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  walkComponentObjects(parsed, (node, path) => {
    const meta = isPlainObject(node.metadata) ? node.metadata : null;
    const cin = meta && isPlainObject(meta.cinatra) ? meta.cinatra : null;
    const riskClass = cin && typeof cin.riskClass === "string" ? cin.riskClass : null;
    if (riskClass !== "read_only") return;

    const data = isPlainObject(node.data) ? node.data : null;
    const tool = data && typeof data.tool === "string" ? data.tool : null;
    if (tool === null) return;
    const isWriteTool =
      ARTIFACT_PARITY_WRITE_TOOLS.has(tool) ||
      SIDE_EFFECT_PATTERNS.some((rx) => rx.test(tool));
    if (!isWriteTool) return;

    const id = typeof node.id === "string" ? node.id : "<unknown>";
    findings.push({
      code: "OAS-RUNTIME-011",
      severity: "warning",
      message:
        `Node "${id}" at ${path} declares metadata.cinatra.riskClass:"read_only" but invokes ` +
        `write tool "${tool}". A side-effecting write must not be labeled read_only — the ` +
        `Trigger/HITL gate uses riskClass to decide gating, so a read_only label silently ` +
        `ungates the write. Set an accurate write riskClass (e.g. "write_safe", or a ` +
        `side-effecting class the approval gate recognizes).`,
      location: path,
      source: "deterministic",
    });
  });
  return findings;
}

// OAS-RUNTIME-012 — prompt PROSE instructing a legacy persistence primitive.
// The declarative binding replaces prompt-driven persistence; a straggler emit
// racing the declarative materializer double-writes. WARNING-only.
function scanLegacyPersistenceProse(
  parsed: Record<string, unknown>,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  walkKeyedStrings(parsed, (key, text, path) => {
    if (!PROSE_PROMPT_KEYS.has(key)) return;
    for (const token of LEGACY_PERSISTENCE_PROSE_TOKENS) {
      if (!text.includes(token)) continue;
      findings.push({
        code: "OAS-RUNTIME-012",
        severity: "warning",
        message:
          `Prompt field "${key}" at ${path} instructs the model to call the legacy ` +
          `persistence primitive "${token}". The declarative EndNode artifact binding ` +
          `(outputs[].cinatra.artifact) or an artifact_materialize passthrough node ` +
          `replaces prompt-driven persistence — a prompt-driven emit racing the declarative ` +
          `materializer double-writes. Remove the persistence instruction from the prompt and ` +
          `declare the output via its binding instead.`,
        location: path,
        source: "deterministic",
      });
      break; // one finding per field
    }
  });
  return findings;
}

/**
 * Visit every plain-object node in the tree (component-shaped or not), with its
 * `$`-rooted path. Used by the riskClass scan, which must find riskClass on a
 * node at any depth. Cycle-safe via a visited set (`$component_ref` graphs can
 * in principle revisit an object).
 */
function walkComponentObjects(
  root: Record<string, unknown>,
  visit: (node: Record<string, unknown>, path: string) => void,
): void {
  const seen = new Set<object>();
  function go(value: unknown, path: string): void {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) go(value[i], `${path}[${i}]`);
      return;
    }
    if (!isPlainObject(value)) return;
    if (seen.has(value)) return;
    seen.add(value);
    visit(value, path);
    for (const [k, v] of Object.entries(value)) go(v, `${path}.${k}`);
  }
  go(root, "$");
}

/**
 * Visit every string-valued property with its immediate KEY and `$`-rooted path.
 * The key lets the prose scan target only prompt fields (unlike `walkStrings`,
 * which loses the key context).
 */
function walkKeyedStrings(
  root: unknown,
  visit: (key: string, text: string, path: string) => void,
  key = "$",
  path = "$",
): void {
  if (typeof root === "string") {
    visit(key, root, path);
  } else if (Array.isArray(root)) {
    for (let i = 0; i < root.length; i++) {
      walkKeyedStrings(root[i], visit, key, `${path}[${i}]`);
    }
  } else if (isPlainObject(root)) {
    for (const [k, v] of Object.entries(root)) {
      walkKeyedStrings(v, visit, k, `${path}.${k}`);
    }
  }
}

// ===========================================================================
// OAS-RUNTIME-013 — THE COMPILER HALF OF THE UNOWNED-TYPE REFUSAL
// (enabler 0.16 of `PLAN: Agents Lifecycle (C)`, cinatra#3028 / epic #3023).
//
// THE PLAN'S SENTENCE, VERBATIM: "the compiler flags an agent whose steps save
// to a type it neither declares nor depends on — the dynamic-type namespace
// resolves nowhere by design."
//
// WHY IT READS THE NODE'S WHOLE BODY. A passthrough save names its type in one
// of several places — a `data.typeHint`, a `data.type`, an input default, a
// nested body field — and pyagentspec walks all of them alike. Scanning the
// SERIALIZED node body (the same text the placeholder inference already reads)
// plus the declared input defaults finds a literal type id wherever the author
// put it, and a templated type (`{{ ... }}`) yields no literal, so nothing is
// invented for it.
//
// WARNING-ONLY, like every other finding on this advisory surface: the surface's
// own hard invariant (`/api/oas-lint/scan-all` re-stamps to a blocker-authorized
// source) is that nothing here blocks a publish. The plan's gates land in warn
// mode and turn blocking with the fleet's declarations wave; this finding is
// counted, not enforced, on exactly that schedule.
// ===========================================================================

/** A namespaced object-type id literal (`@scope/pkg:local`). The same grammar
 *  `OBJECT_TYPE_NAMESPACE_RE` states, applied as a scanner over free text. */
const OBJECT_TYPE_ID_LITERAL_RE = /@[\w-]+\/[\w-]+:[\w-]+/g;

/** The defining extension package of a namespaced object-type id. */
function definerOfTypeId(typeId: string): string | null {
  const colon = typeId.lastIndexOf(":");
  return colon > 0 ? typeId.slice(0, colon) : null;
}

/** The two permanently-tombstoned dynamic prefixes, restated as a local
 *  predicate so this scanner stays free of the objects package's graph. */
function isDynamicNamespaceTypeId(typeId: string): boolean {
  return typeId.startsWith("@dynamic/types:") || typeId.startsWith("@cinatra-ai/dynamic:");
}

/**
 * Flag every passthrough write step that names an object type the agent neither
 * declares as produced nor declares a dependency on.
 *
 * `produces` and `dependsOn` are the agent's own two declarations. When BOTH are
 * unknown (null), the scan says nothing: there is no declaration to measure the
 * save against, and inventing one would flag every agent in the fleet.
 */
export function scanOasForUndeclaredTypeSaves(
  parsed: Record<string, unknown>,
  opts?: {
    produces?: readonly string[] | null;
    dependsOn?: readonly string[] | null;
    /**
     * The OWNER of a scanned type id, from its registration (cinatra#3597). An
     * artifact type id LOOKS like `@vendor/package:type`, but five shipped packs
     * register types whose id namespace is not their package name, so this
     * scanner would otherwise advise the author of such a pack's consumer to
     * declare a package that does not exist. When this resolver names an owner,
     * THAT owner is measured against the declarations and the id's namespace is
     * not consulted; when it names none — an author's machine where nothing is
     * installed — the reading is the id's own, because this surface is
     * warning-only and must not start flagging every type whose owner it cannot
     * see. Passed IN: the scanner stays free of the objects package's graph.
     */
    resolveTypeOwner?: ((typeId: string) => string | null) | null;
  },
): ReviewFinding[] {
  const produces = opts?.produces ?? null;
  const dependsOn = opts?.dependsOn ?? null;
  if (produces === null && dependsOn === null) return [];
  const declared = new Set<string>([...(produces ?? []), ...(dependsOn ?? [])]);

  const findings: ReviewFinding[] = [];
  for (const flow of iterFlowComponents(parsed)) {
    for (const node of flow.apiNodes) {
      if (!isHostPassthroughUrl(node.url)) continue;
      if (node.tool === null || !ARTIFACT_PARITY_WRITE_TOOLS.has(node.tool)) continue;

      const haystacks = [node.placeholderSourceText];
      for (const value of node.inputDefaults.values()) {
        if (typeof value === "string") haystacks.push(value);
      }
      const seen = new Set<string>();
      for (const text of haystacks) {
        OBJECT_TYPE_ID_LITERAL_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = OBJECT_TYPE_ID_LITERAL_RE.exec(text)) !== null) {
          const typeId = m[0];
          if (seen.has(typeId)) continue;
          seen.add(typeId);
          const definer = opts?.resolveTypeOwner?.(typeId) ?? definerOfTypeId(typeId);
          if (definer !== null && declared.has(definer)) continue;
          const reason = isDynamicNamespaceTypeId(typeId)
            ? "dynamic-namespace"
            : "undeclared-definer";
          findings.push({
            code: "OAS-RUNTIME-013",
            severity: "warning",
            message:
              `Step "${node.id}" (tool "${node.tool}") saves object type "${typeId}", which this ` +
              `agent neither declares in cinatra.produces nor depends on (reason: ${reason}). ` +
              (reason === "dynamic-namespace"
                ? `The dynamic-type namespace resolves to no extension by design, so the save is ` +
                  `refused at the write boundary with that reason. Save to a type an installed ` +
                  `artifact extension declares, or stop persisting the value — a projection is a ` +
                  `deterministic, non-persisting step.`
                : `Declare "${definer ?? typeId}" in cinatra.produces or as an artifact dependency, ` +
                  `or save to a type this agent already declares.`),
            location: `$referenced_components.${node.id} (Flow "${flow.flowId}")`,
            source: "deterministic",
          });
        }
      }
    }
  }
  return findings;
}


/**
 * cinatra#3759: a root Flow input not collected by setup needs a declared
 * default. Installers pass their actual package identity; OAS metadata cannot
 * impersonate one of the bounded legacy package/input pairs.
 */
export function scanOasForVisibleInputContractFindings(
  parsed: Record<string, unknown>,
  packageName = resolvePackageName(parsed),
): ReviewFinding[] {
  if (parsed.component_type !== "Flow") return [];
  const flow = extractFlow(parsed);
  if (!flow) return [];
  const findings: ReviewFinding[] = [];
  const agentLabel = packageName || describeAgentForFindings(parsed);
  for (const title of flow.flowInputTitles) {
    if (flow.startHidden.includes(title) || flow.startRequired.includes(title)) continue;
    if (flow.flowInputDefaults.has(title) || PLATFORM_SUPPLIED_FLOW_INPUTS.includes(title)) continue;
    if (isOnVisibleInputInstallBaseline(packageName, title)) continue;
    findings.push({
      code: "visible_input_setup_omission",
      severity: "blocker",
      message: `${agentLabel}: visible Flow input "${title}" has no default and is not declared required in the StartNode's metadata.cinatra.required. Setup cannot ask for it as a required field. Declare it required or give the Flow and StartNode input an explicit default before installing.`,
      location: `inputs[] "${title}" (Flow "${flow.flowId}")`,
      source: "deterministic",
    });
  }
  return findings;
}

/**
 * The findings that refuse an install (cinatra#4897). The ZIP import
 * (import-agent-core) and the registry install (build-agent-template-seed) both
 * call this one function on the package's document, after their compile: the
 * compile checks the document's structure only, so a flow the run could not
 * read (OAS-RUNTIME-016) or that setup could not start
 * (visible_input_setup_omission), or that the flow service would refuse to load
 * (OAS-RUNTIME-017, cinatra#5062), would otherwise install and fail later. A
 * review step the compiler would not make one, or whose targets the run cannot
 * supply (scanReviewStepTargets, cinatra#4150), would install and lose its
 * review without a message. A rule that must refuse an install joins this list;
 * every other rule stays with the review and the lint.
 */
export function scanOasForInstallFindings(
  parsed: Record<string, unknown>,
  packageName = resolvePackageName(parsed),
): ReviewFinding[] {
  return [
    ...scanOasForVisibleInputContractFindings(parsed, packageName),
    ...scanReviewStepTargets(parsed),
    ...scanModelStepsOutsideRunSteps(parsed),
    ...scanEnvironmentPlaceholders(parsed, packageName || describeAgentForFindings(parsed)),
    ...scanAuthoredCatchConstructs(parsed),
  ];
}

/** cinatra#6415: the prefix of the ids and keys the loader's wrapping of an optional step uses. */
export const OPTIONAL_RESERVED_PREFIX = "cinatra_optional_";
/** cinatra#6415: the runtime library's catch nodes; only the loader writes one. */
export const CATCH_NODE_KINDS: ReadonlySet<string> = new Set(["PluginCatchExceptionNode", "CatchExceptionNode"]);

/**
 * OAS-RUNTIME-018 (cinatra#6415): a catch node, or an id or a
 * `$referenced_components` key with the reserved prefix, anywhere the nesting
 * keys reach. One finding per component, naming where it is written.
 */
function scanAuthoredCatchConstructs(parsed: Record<string, unknown>): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  forEachNestedObject(parsed, (value, path, _holder, refName) => {
    const kind = value.component_type;
    const id = value.id;
    const reserved = [refName, typeof id === "string" ? id : undefined].some(
      (name) => name !== undefined && name.startsWith(OPTIONAL_RESERVED_PREFIX),
    );
    const catchNode = typeof kind === "string" && CATCH_NODE_KINDS.has(kind);
    if (!reserved && !catchNode) return;
    findings.push({
      code: "OAS-RUNTIME-018",
      severity: "blocker",
      message: catchNode
        ? `The component at ${path} is a catch node of the runtime library; a flow does not write one. ` +
          `To let a step fail without stopping the run, declare metadata.cinatra.optional on that step.`
        : `The component at ${path} uses the reserved prefix "${OPTIONAL_RESERVED_PREFIX}" in its id or name; ` +
          `rename it.`,
      location: path,
      source: "deterministic",
    });
  });
  return findings;
}

/**
 * OAS-RUNTIME-017 (cinatra#5062): an environment placeholder other than
 * `{{CINATRA_BASE_URL}}`, anywhere in the document (keys included). One finding
 * names the flow and every refused name; no environment value is read.
 */
function scanEnvironmentPlaceholders(
  parsed: Record<string, unknown>,
  flowLabel: string,
): ReviewFinding[] {
  const names = findRefusedEnvironmentPlaceholdersInDocument(parsed);
  if (names.length === 0) return [];
  return [
    {
      code: "OAS-RUNTIME-017",
      severity: "blocker",
      message: describeRefusedEnvironmentPlaceholders(flowLabel, names),
      location: "$",
      source: "deterministic",
    },
  ];
}

// ---------------------------------------------------------------------------
// cinatra#6415: a step an agent declares optional in its own flow.
// ---------------------------------------------------------------------------

/**
 * The optional-step declaration.
 *
 * An agent may declare, on a step of its own flow, that the step may fail
 * without stopping the run:
 *
 *   metadata.cinatra.optional = {
 *     tolerates: ["could_not_run"] | ["could_not_run", "reported_failure"],
 *     defaults: { <output title>: <value> },
 *     reason?: <the author's note, at most 200 characters>
 *   }
 *
 * `could_not_run`: the step's call failed technically (no answer, an error
 * answer, the network). `reported_failure`: the step ran and reported that it
 * could not do its work (the bridge's STEP_DECLARED_FAILURE). `could_not_run`
 * is always listed. The continuation is not declared: after a tolerated failure
 * the run goes on with the step's one normal next step, and the steps after it
 * receive the declared defaults.
 *
 * The declaration sits on the step it concerns, in the flow that lists the step
 * (the root flow or a nested one: a child agent's declarations stay valid when
 * its flow is embedded in a parent), and it is judged within that flow. A parent
 * never marks a step inside a child; a parent that uses a whole child as one of
 * its steps declares it on that FlowNode.
 *
 * This section reads the declaration and refuses every misuse. At mount the flow
 * runtime wraps each declared step in the runtime library's catch node
 * (`_wrap_optional_steps`, docker/wayflow/agent_loader.py), which names only the
 * failures the declaration tolerates (OPTIONAL_COULD_NOT_RUN_EXCEPTION, and
 * OPTIONAL_REPORTED_FAILURE_EXCEPTION only when declared). The runtime records
 * a tolerated failure with the host before the run goes on
 * (`findOptionalStepOfFailure` below, src/app/api/agents/optional-step-failure);
 * a failure the host does not record stops the run. Because the run continues
 * at the step's normal next step, a publish stop in front of that next step
 * still stops the run.
 *
 * Refusals (each names node ids only, never a value the pack wrote):
 *   OPTIONAL_MALFORMED     - not the exact shape above;
 *   OPTIONAL_MISPLACED     - on the flow root, on a component that no flow lists
 *                            as a node, or on a node that is not an ApiNode or a
 *                            FlowNode;
 *   OPTIONAL_PUBLISHES     - the node or a node inside it declares publishes: true;
 *   OPTIONAL_NOT_READ_ONLY - fail closed, what cannot be proven to only read: the
 *                            node does not declare riskClass "read_only"; a node
 *                            inside it declares another risk class; an agent or a
 *                            tool step (its work is not in this flow); a model step
 *                            without a valid tool list, or listing a tool that
 *                            reads as a write or is not classified as a read by
 *                            core's inventory (the built-in web search counts as a
 *                            read: BUILTIN_READ_TOOLS); a passthrough step whose tool
 *                            cannot be read, reads as a write or is not classified as
 *                            a read by the passthrough route; either step with a tool
 *                            whose registration states that it acts outward, whatever
 *                            its classification says; any other call that is not a GET;
 *   OPTIONAL_WAITS         - a node inside it asks a person (an input message; an
 *                            AgentNode whose values, as the compile merges them,
 *                            ask for approval or hand its questions to a child; a
 *                            FlowNode with requiresApproval or gateSteps), is a
 *                            context step, or waits for a trigger;
 *   OPTIONAL_NEXT_STEP     - the node does not have exactly one outgoing control
 *                            edge in its flow;
 *   OPTIONAL_DEFAULTS      - an output a data edge reads has no default, a default
 *                            names an output the step does not have, or a default
 *                            does not validate against its output's schema.
 */

export const OPTIONAL_FAILURE_KINDS = ["could_not_run", "reported_failure"] as const;
export type OptionalFailureKind = (typeof OPTIONAL_FAILURE_KINDS)[number];
export const OPTIONAL_REASON_MAX = 200;

/** The declaration as the compiled step carries it. */
export type CompiledOptionalStep = {
  tolerates: OptionalFailureKind[];
  defaults: Record<string, unknown>;
  reason?: string;
};

const OPTIONAL_STEP_KINDS: ReadonlySet<string> = new Set(["ApiNode", "FlowNode"]);
const INPUT_MESSAGE_KINDS: ReadonlySet<string> = new Set(["InputMessageNode", "PluginInputMessageNode"]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const hasOwnKey = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

function cinatraOf(comp: Obj): Obj | null {
  const metadata = comp.metadata;
  const cinatra = isObj(metadata) ? metadata.cinatra : undefined;
  return isObj(cinatra) ? cinatra : null;
}

function quoteId(id: unknown): string {
  if (typeof id !== "string") return "(a node without a text id)";
  return JSON.stringify(id.length > 120 ? `${id.slice(0, 120)}...` : id)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** Whether any component of the document (through the nesting keys) carries `metadata.cinatra.optional`. */
export function declaresOptionalStep(document: unknown): boolean {
  if (!isObj(document)) return false;
  let found = false;
  const visit = (value: unknown): void => {
    if (found) return;
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isObj(value)) return;
    const cinatra = cinatraOf(value);
    if (cinatra && hasOwnKey(cinatra, "optional")) {
      found = true;
      return;
    }
    for (const key of NESTING_KEYS) {
      if (!hasOwnKey(value, key)) continue;
      if (key === "$referenced_components" && isObj(value[key])) Object.values(value[key] as Obj).forEach(visit);
      else visit(value[key]);
    }
  };
  visit(document);
  return found;
}

/**
 * What the optional-step rules read about the tools a step names: the action
 * core's authorization inventory classifies each tool with
 * (src/lib/authz/inventory-augment.ts): a model step's tool by its MCP
 * classification, a passthrough step's tool by the passthrough route's
 * classification. A tool without a classification has no action. And the names of
 * the tools whose own registration states that they act outward (cinatra#6473,
 * `readOutwardToolNames` in src/lib/extension-self-mcp.ts): such a tool is refused
 * whatever its classification says. `null` when the registrations could not be
 * read: then no named tool is proven to only read, and each is refused.
 */
export type OptionalStepToolReadings = {
  outwardToolNames: ReadonlySet<string> | null;
  modelToolAction: (tool: string) => string | undefined;
  passthroughToolAction: (tool: string) => string | undefined;
};

/**
 * The readings, loaded only for a document that declares an optional step (so no other compile or check loads them).
 *
 * A passthrough step's tool that core's passthrough route does not classify can be a connector's tool that its own
 * registration declares a flow step may call without a model (`passthroughStep`). One declared `"read"` reads: the
 * host refuses at the call a "read" tool that also declares `outward` (callDeclaredStepPrimitive in
 * src/lib/extension-self-mcp.ts), so it is read as a read (cinatra#6415; the sender-address read of the email agents).
 * Only the passthrough tools this document names are looked up; a lookup that fails reads as no declaration.
 */
export async function readOptionalStepToolReadingsFor(document: unknown): Promise<OptionalStepToolReadings | undefined> {
  if (!declaresOptionalStep(document)) return undefined;
  const { lookupPrimitiveClassification, PASSTHROUGH_TOOL_CLASSIFICATIONS } = await import("@/lib/authz/inventory-augment");
  const outwardToolNames = await import("@/lib/extension-self-mcp").then((m) => m.readOutwardToolNames()).catch(() => null);
  const declaredReads = new Set<string>();
  const unclassified = [...passthroughToolsOf(document)].filter((tool) =>
    !Object.hasOwn(PASSTHROUGH_TOOL_CLASSIFICATIONS, tool) && !namesAWrite(tool));
  if (unclassified.length > 0) {
    const reader = await import("@/lib/extension-self-mcp").then((m) => m.readDeclaredStepOf).catch(() => null);
    for (const tool of unclassified) {
      if (reader && (await reader(tool).catch(() => null)) === "read") declaredReads.add(tool);
    }
  }
  return {
    outwardToolNames,
    modelToolAction: (tool) => lookupPrimitiveClassification(tool)?.action ?? (BUILTIN_READ_TOOLS.has(tool) ? "read" : undefined),
    passthroughToolAction: (tool) =>
      Object.hasOwn(PASSTHROUGH_TOOL_CLASSIFICATIONS, tool)
        ? PASSTHROUGH_TOOL_CLASSIFICATIONS[tool]?.action
        : declaredReads.has(tool) ? "read" : undefined,
  };
}

/** The tool names the passthrough steps of a document (through the nesting keys) name. */
function passthroughToolsOf(document: unknown): Set<string> {
  const tools = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isObj(value)) return;
    if (value.component_type === "ApiNode" && isHostPassthroughUrl(value.url) && isObj(value.data) && typeof value.data.tool === "string") {
      tools.add(value.data.tool);
    }
    for (const key of NESTING_KEYS) {
      if (!hasOwnKey(value, key)) continue;
      if (key === "$referenced_components" && isObj(value[key])) Object.values(value[key] as Obj).forEach(visit);
      else visit(value[key]);
    }
  };
  visit(document);
  return tools;
}

/** The actions of a tool that only reads. */
const READ_ACTIONS: ReadonlySet<string> = new Set(["read", "list"]);
/**
 * The built-in tool kinds a model step may name (STEP_BUILTIN_TOOL_TYPES, packages/llm/src/index.ts) that only read.
 * Core's inventory classifies primitives of the tool server, not these (cinatra#6415): the provider's web search reads
 * pages and writes nothing, so it is read as a read, after the inventory. The others (shell, container_skills and
 * sandbox_execution) run code or touch files and stay unclassified, so an optional step cannot name them.
 */
const BUILTIN_READ_TOOLS: ReadonlySet<string> = new Set(["web_search"]);
/**
 * Why a tool that is classified as a read is refused for what its registration states, or null (cinatra#6473). Only a
 * model step can name a built-in kind (`builtin`), which needs no registration; a tool registered under that name is
 * judged by its registration on either step.
 */
function outwardRefusal(tool: string, readings: OptionalStepToolReadings, builtin = false): string | null {
  if (readings.outwardToolNames === null) {
    if (builtin) return null;
    return "names a tool, and what the tools' registrations state could not be read, so it cannot be proven to only read";
  }
  return readings.outwardToolNames.has(tool)
    ? "names a tool whose registration states that it acts outward; an optional step only reads"
    : null;
}
/** Component kinds whose work this flow does not show (an agent and its tools, a tool step): never proven read-only. */
const UNREADABLE_KINDS: ReadonlySet<string> = new Set(["AgentNode", "ToolNode", "ManagerWorkers", "Swarm"]);
/**
 * The component kinds an optional step may hold (cinatra#6415): any other kind is refused, never judged by a deny
 * list. A catch node is the loader's own wrapping of a declared step inside it (an authored one is refused by
 * OAS-RUNTIME-018). A template node only renders text from its inputs and writes nothing, so a step may hold one (the
 * embedded web scrape copy's schema steps are such nodes). The loader holds the same set (_OPTIONAL_INNER_KINDS in
 * docker/wayflow/agent_loader.py).
 */
export const OPTIONAL_STEP_INNER_KINDS: ReadonlySet<string> = new Set([
  "Flow", "StartNode", "EndNode", "ApiNode", "FlowNode", "MapNode", "ParallelFlowNode", "BranchingNode",
  "ControlFlowEdge", "DataFlowEdge", "PluginCatchExceptionNode", "PluginTemplateNode",
]);
/** The url a model step writes: the bridge route in its one exact form (the publishing-call check's reading). */
const LLM_BRIDGE_WRITTEN_URL = "{{CINATRA_BASE_URL}}/api/llm-bridge";

/** The exact shape, or the reason it is not. */
function readShape(value: unknown): { ok: true; value: CompiledOptionalStep } | { ok: false; reason: string } {
  if (!isObj(value)) return { ok: false, reason: "is not an object" };
  for (const key of Object.keys(value)) {
    if (key !== "tolerates" && key !== "defaults" && key !== "reason") return { ok: false, reason: "holds a key other than tolerates, defaults and reason" };
  }
  const tolerates = value.tolerates;
  if (!Array.isArray(tolerates) || tolerates.length === 0) return { ok: false, reason: "has no list tolerates" };
  const kinds: OptionalFailureKind[] = [];
  for (const kind of tolerates) {
    if (!(OPTIONAL_FAILURE_KINDS as readonly unknown[]).includes(kind)) return { ok: false, reason: "lists in tolerates a value other than could_not_run and reported_failure" };
    if (kinds.includes(kind as OptionalFailureKind)) return { ok: false, reason: "lists a kind in tolerates twice" };
    kinds.push(kind as OptionalFailureKind);
  }
  if (!kinds.includes("could_not_run")) return { ok: false, reason: "does not list could_not_run in tolerates" };
  if (!isObj(value.defaults)) return { ok: false, reason: "has no object defaults" };
  if (hasOwnKey(value, "reason")) {
    const reason = value.reason;
    if (typeof reason !== "string" || reason.trim() === "" || reason.length > OPTIONAL_REASON_MAX) {
      return { ok: false, reason: `has a reason that is not a text of 1 to ${OPTIONAL_REASON_MAX} characters` };
    }
  }
  return {
    ok: true,
    value: {
      tolerates: OPTIONAL_FAILURE_KINDS.filter((k) => kinds.includes(k)),
      defaults: { ...(value.defaults as Obj) },
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    },
  };
}

type Placement = { flow: Obj; key: string; scopes: readonly Obj[]; root: boolean };

/** The flows a node holds: a `subflow` (FlowNode, MapNode), a ParallelFlowNode's `subflows`, a catch node's `flow`. */
function heldFlows(node: Obj): unknown[] {
  const out: unknown[] = [node.subflow];
  if (Array.isArray(node.subflows)) out.push(...node.subflows);
  if (typeof node.component_type === "string" && CATCH_NODE_KINDS.has(node.component_type)) out.push(node.flow);
  return out;
}

/** Where each component is listed as a node of a flow: the flow, the name it is listed by, and the scopes there. */
function placeNodes(root: Obj, onFlow?: (flow: Obj, scopes: readonly Obj[]) => void): Map<Obj, Placement[]> {
  const placed = new Map<Obj, Placement[]>();
  const seenFlows = new Set<Obj>();
  const visitFlow = (flow: Obj, outer: readonly Obj[], isRoot: boolean): void => {
    if (seenFlows.has(flow)) return;
    seenFlows.add(flow);
    const own = flow.$referenced_components;
    const scopes = isObj(own) ? [own, ...outer] : outer;
    onFlow?.(flow, scopes);
    for (const entry of Array.isArray(flow.nodes) ? flow.nodes : []) {
      const ref = componentRefId(entry);
      const node = resolveHeldComponent(entry, scopes);
      if (!node) continue;
      const key = ref ?? (typeof node.id === "string" ? node.id : "");
      placed.set(node, [...(placed.get(node) ?? []), { flow, key, scopes, root: isRoot }]);
      for (const held of heldFlows(node)) {
        const child = resolveHeldComponent(held, scopes);
        if (child && child.component_type === "Flow") visitFlow(child, scopes, false);
      }
    }
  };
  visitFlow(root, [], true);
  return placed;
}

type StepDataEdge = { source: Obj; output: string; destination: Obj; input: string };
/** The data edges of one flow. `complete`: the flow lists them, and each entry of the list is one of `edges`. */
type FlowDataEdges = { edges: StepDataEdge[]; complete: boolean; start: Obj | null };

/** The written data edges of each flow of the document, at any depth. An edge and its ends are written in place or as a
 *  reference, which is resolved in the scopes of that flow. */
function readFlowDataEdges(document: Obj): Map<Obj, FlowDataEdges> {
  const flows = new Map<Obj, FlowDataEdges>();
  placeNodes(document, (flow, scopes) => {
    const listed = Array.isArray(flow.nodes) && Array.isArray(flow.data_flow_connections) ? flow.data_flow_connections : null;
    const edges: StepDataEdge[] = [];
    for (const entry of listed ?? []) {
      const edge = resolveHeldComponent(entry, scopes);
      if (!edge) continue;
      const { source_output: output, destination_input: input } = edge;
      if (typeof output !== "string" || !output || typeof input !== "string" || !input) continue;
      const source = resolveHeldComponent(edge.source_node, scopes);
      const destination = resolveHeldComponent(edge.destination_node, scopes);
      if (source && destination) edges.push({ source, output, destination, input });
    }
    flows.set(flow, { edges, complete: listed?.length === edges.length, start: resolveHeldComponent(flow.start_node, scopes) });
  });
  return flows;
}

/** The written data edges between steps of the same flow, at any depth, both ends resolved in that flow's scopes. A
 *  flow without a list of data edges, which the runtime connects by equal names, gives none. */
export function readStepDataEdges(document: unknown): StepDataEdge[] {
  if (!isObj(document) || document.component_type !== "Flow") return [];
  try { return [...readFlowDataEdges(document).values()].flatMap(({ edges }) => edges); } catch { return []; }
}

/**
 * The input of the flow's own start that its step `stepId` reads as `input`, over one written data edge (cinatra#7458).
 * Null when another step gives the value, and when it is not certain: the input has no edge or two, an edge of the flow
 * cannot be read, or the start does not declare the name. A step inside a child flow is none of the flow's own.
 */
export function readStartInputOfStep(document: unknown, stepId: string, input: string): string | null {
  if (!isObj(document) || document.component_type !== "Flow" || !stepId) return null;
  try {
    const { edges, complete, start } = readFlowDataEdges(document).get(document)!;
    const given = edges.filter((edge) => edge.input === input && edge.destination.id === stepId);
    if (!complete || given.length !== 1 || start?.component_type !== "StartNode") return null;
    // The same node: held once and named by reference, or written twice under one id.
    const { source } = given[0]!;
    if (source !== start && (!start.id || source.id !== start.id)) return null;
    const name = given[0]!.output;
    // The start names the value itself, and no list that is there leaves it out.
    if (start.inputs === undefined && start.outputs === undefined) return null;
    const lists = [document.inputs, start.inputs, start.outputs].filter((ports) => ports !== undefined);
    return lists.every((ports) => Array.isArray(ports) && ports.some((port) => isObj(port) && port.title === name)) ? name : null;
  } catch { return null; }
}

/**
 * The node and every component inside it (through the nesting keys; a reference,
 * `{ "$component_ref": id }` or a bare id, resolved in the scopes), each with the
 * scopes its own references resolve in.
 */
function subtreeOf(node: Obj, scopes: readonly Obj[], unresolved?: { found: boolean }): Array<{ comp: Obj; scopes: readonly Obj[] }> {
  const out: Array<{ comp: Obj; scopes: readonly Obj[] }> = [];
  const seen = new Set<Obj>();
  const visit = (value: unknown, inScopes: readonly Obj[]): void => {
    if (Array.isArray(value)) return value.forEach((v) => visit(v, inScopes));
    if (typeof value === "string" || (isObj(value) && typeof value.$component_ref === "string")) {
      // A reference object is read once: a registry entry that refers to itself, or two that refer to each other,
      // end here (cinatra#6415 stage 4: the decision consumption reads a bound graph through this walk).
      if (isObj(value)) {
        if (seen.has(value)) return;
        seen.add(value);
      }
      const target = resolveHeldComponent(value, inScopes);
      if (target) visit(target, inScopes);
      else if (unresolved) unresolved.found = true;
      return;
    }
    if (!isObj(value) || seen.has(value)) return;
    seen.add(value);
    const own = value.$referenced_components;
    const inner = isObj(own) ? [own, ...inScopes] : inScopes;
    out.push({ comp: value, scopes: inner });
    for (const key of NESTING_KEYS) {
      if (key === "$referenced_components" || !hasOwnKey(value, key)) continue;
      visit(value[key], inner);
    }
  };
  visit(node, scopes);
  return out;
}

/** The outputs a step has: its own `outputs`, or for a FlowNode without them, its subflow's. */
function outputsOf(node: Obj, scopes: readonly Obj[]): Map<string, Obj> {
  let list = node.outputs;
  if (!Array.isArray(list) && node.component_type === "FlowNode") {
    list = resolveHeldComponent(node.subflow, scopes)?.outputs;
  }
  const out = new Map<string, Obj>();
  for (const p of Array.isArray(list) ? list : []) {
    if (isObj(p) && typeof p.title === "string") out.set(p.title, p);
  }
  return out;
}

/** The output's schema as the product reads it: the descriptor, with the agentspec nesting (`json_schema.items`, `json_schema.properties`) lifted by the compiler's own reader. */
function outputSchemaOf(descriptor: Obj): Obj {
  const schema: Obj = { ...descriptor };
  delete schema.json_schema;
  return { ...schema, ...readPropertyNesting(descriptor) };
}

function validates(descriptor: Obj, value: unknown): boolean {
  try {
    return new Validator(outputSchemaOf(descriptor) as never, "2020-12", false).validate(value).valid;
  } catch {
    return false;
  }
}

/** Whether a tool name reads as a write: the write tools OAS-RUNTIME-011 reads, or a side-effect suffix. */
function namesAWrite(tool: string): boolean {
  return ARTIFACT_PARITY_WRITE_TOOLS.has(tool) || SIDE_EFFECT_PATTERNS.some((rx) => rx.test(tool));
}

/** Why one placed declaration is refused, or null. Fail closed: what cannot be proven read-only and non-waiting is refused. */
function judge(node: Obj, at: Placement, readings: OptionalStepToolReadings | undefined, defaults: Record<string, unknown>): string | null {
  const who = `node ${quoteId(at.key)}`;
  const unresolved = { found: false };
  const subtree = subtreeOf(node, at.scopes, unresolved);
  const inside = (comp: Obj) => (comp === node ? who : `node ${quoteId(comp.id)} inside ${who}`);
  for (const { comp } of subtree) {
    if (cinatraOf(comp)?.publishes === true) {
      return `OPTIONAL_PUBLISHES: ${who} declares metadata.cinatra.optional, but ${comp === node ? "it" : `node ${quoteId(comp.id)} inside it`} declares publishes: true; a step that publishes or sends cannot be optional`;
    }
  }
  if (cinatraOf(node)?.riskClass !== "read_only") {
    return `OPTIONAL_NOT_READ_ONLY: ${who} declares metadata.cinatra.optional but not metadata.cinatra.riskClass "read_only"`;
  }
  for (const { comp, scopes } of subtree) {
    const kind = comp.component_type;
    const cinatra = cinatraOf(comp) ?? undefined;
    if (typeof kind === "string" && INPUT_MESSAGE_KINDS.has(kind)) {
      return `OPTIONAL_WAITS: ${inside(comp)} asks a person a question; an optional step never waits for a person`;
    }
    // The values the compile gives the step (oas-compiler.ts mergeParentLeafCinatra): an AgentNode's own
    // metadata over its backing agent's; a FlowNode's own. A FlowNode's hitlOwnedBy is not read: the compile
    // defaults it to "childAgent", and the questions of its subflow are read here directly.
    if (kind === "AgentNode") {
      const leaf = resolveHeldComponent(comp.agent, scopes);
      const merged = mergeParentLeafCinatra(cinatra, (leaf ? cinatraOf(leaf) : null) ?? undefined);
      if (merged.requiresApproval === true || merged.hitlOwnedBy === "childAgent") {
        return `OPTIONAL_WAITS: ${inside(comp)} asks a person for approval or hands its questions to a child agent; an optional step never waits for a person`;
      }
    }
    if (kind === "FlowNode" && (mergeParentLeafCinatra(cinatra, undefined).requiresApproval === true ||
        (Array.isArray(cinatra?.gateSteps) && cinatra.gateSteps.length > 0))) {
      return `OPTIONAL_WAITS: ${inside(comp)} asks a person for approval (requiresApproval or gateSteps); an optional step never waits for a person`;
    }
    if (kind === "TriggerWaitNode") return `OPTIONAL_WAITS: ${inside(comp)} waits for a trigger`;
    if (readContextMarker(comp) !== null) return `OPTIONAL_WAITS: ${inside(comp)} is a context step`;
  }
  // A held reference that resolves nowhere: what it would run cannot be read.
  if (unresolved.found) {
    return `OPTIONAL_NOT_READ_ONLY: ${who} holds a reference that resolves nowhere, so its work cannot be read`;
  }
  for (const { comp } of subtree) {
    const kind = comp.component_type;
    const cinatra = cinatraOf(comp);
    if (cinatra && hasOwnKey(cinatra, "riskClass") && cinatra.riskClass !== "read_only") {
      return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} declares a risk class other than "read_only"; an optional step only reads`;
    }
    if (typeof kind === "string" && (UNREADABLE_KINDS.has(kind) || kind.endsWith("Agent") ||
        (kind !== "ApiNode" && (hasOwnKey(comp, "tools") || hasOwnKey(comp, "toolboxes"))))) {
      return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} is an agent or a tool step whose work this flow does not show, so it cannot be proven to only read`;
    }
    if (hasOwnKey(comp, "component_type") && (typeof kind !== "string" || !OPTIONAL_STEP_INNER_KINDS.has(kind))) {
      return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} is a component of a kind an optional step cannot hold`;
    }
    if (kind !== "ApiNode") continue;
    if (readings === undefined) {
      return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} is a call, and core's tool readings were not given to this check`;
    }
    // A model step is the bridge route in its one exact form; a url that merely ends with the bridge path is any
    // other call, which only reads when it is a GET.
    if (comp.url === LLM_BRIDGE_WRITTEN_URL) {
      const reading = readStepToolDeclaration(comp);
      if (reading.kind !== "declared") {
        return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} is a model step that declares no valid tool list (metadata.cinatra.tools); without one it gets the whole toolbox, so an optional model step lists its tools (an empty list is fine)`;
      }
      for (const tool of reading.tools) {
        const action = readings.modelToolAction(tool);
        if (namesAWrite(tool) || action === undefined || !READ_ACTIONS.has(action)) {
          return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} names a tool that core does not classify as a read; an optional step only reads`;
        }
        const outward = outwardRefusal(tool, readings, BUILTIN_READ_TOOLS.has(tool));
        if (outward !== null) return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} ${outward}`;
      }
      continue;
    }
    if (isHostPassthroughUrl(comp.url)) {
      const data = isObj(comp.data) ? comp.data : null;
      const tool = typeof data?.tool === "string" ? data.tool : null;
      if (tool === null) return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} is a passthrough step whose tool cannot be read`;
      const action = readings.passthroughToolAction(tool);
      if (namesAWrite(tool) || action === undefined || !READ_ACTIONS.has(action)) {
        return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} is a passthrough step whose tool the passthrough route does not classify as a read; an optional step only reads`;
      }
      const outward = outwardRefusal(tool, readings);
      if (outward !== null) return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} ${outward}`;
      continue;
    }
    // The method in any letter case, as the creation review reads it and the HTTP client sends it.
    const method = typeof comp.http_method === "string" ? comp.http_method.toUpperCase() : null;
    if (method !== "GET") {
      return `OPTIONAL_NOT_READ_ONLY: ${inside(comp)} is a call with a method other than GET; an optional step only reads`;
    }
  }
  const control = Array.isArray(at.flow.control_flow_connections) ? at.flow.control_flow_connections : [];
  const outgoing = control.filter((e) => isObj(e) && componentRefId(e.from_node) === at.key).length;
  if (outgoing !== 1) {
    return `OPTIONAL_NEXT_STEP: ${who} declares metadata.cinatra.optional and has ${outgoing} outgoing control edges; it needs exactly one, the normal next step the run goes on with`;
  }
  const outputs = outputsOf(node, at.scopes);
  for (const [title, value] of Object.entries(defaults)) {
    const schema = outputs.get(title);
    if (!schema) return `OPTIONAL_DEFAULTS: ${who} declares a default for an output the step does not have`;
    if (!validates(schema, value)) return `OPTIONAL_DEFAULTS: ${who} declares a default that does not validate against its output's schema`;
  }
  const data = Array.isArray(at.flow.data_flow_connections) ? at.flow.data_flow_connections : [];
  for (const edge of data) {
    if (!isObj(edge) || componentRefId(edge.source_node) !== at.key) continue;
    if (typeof edge.source_output !== "string" || !hasOwnKey(defaults, edge.source_output)) {
      return `OPTIONAL_DEFAULTS: ${who} has an output that a data edge reads and that has no declared default`;
    }
  }
  return null;
}

/** Every component of the document below its root that carries `metadata.cinatra.optional`, with the name it is held by. */
function collectOptionalDeclarations(document: Obj): Array<{ node: Obj; label: string }> {
  const declared: Array<{ node: Obj; label: string }> = [];
  const collect = (value: unknown, label: string): void => {
    if (Array.isArray(value)) return value.forEach((v) => collect(v, label));
    if (!isObj(value)) return;
    const cinatra = cinatraOf(value);
    if (cinatra && hasOwnKey(cinatra, "optional") && value !== document && !declared.some((d) => d.node === value)) {
      declared.push({ node: value, label });
    }
    for (const key of NESTING_KEYS) {
      if (!hasOwnKey(value, key)) continue;
      if (key === "$referenced_components" && isObj(value[key])) {
        for (const [name, entry] of Object.entries(value[key] as Obj)) collect(entry, name);
      } else collect(value[key], typeof value.id === "string" ? value.id : label);
    }
  };
  collect(document, "");
  return declared;
}

/**
 * cinatra#6459: the tool list the run keeps enforcing for a model step that lies
 * inside a step declaring `metadata.cinatra.optional` (that step itself
 * included), found the way checkOptionalSteps reads it. That check admits such a
 * model step only on its tool list (an empty list included) and only when every
 * name on it reads, so the run offers and admits the step only the listed tools.
 * Every other model step's list is not read: `undeclared`, the default offer.
 * Fail closed: a model step with this id inside an optional step that has no
 * valid list counts as the empty list, and several such steps give the names
 * common to all of them.
 */
export function findOptionalStepToolLimit(document: unknown, stepId: string): StepToolDeclaration {
  if (!isObj(document) || typeof stepId !== "string" || stepId === "" || !declaresOptionalStep(document)) {
    return { kind: "undeclared" };
  }
  const lists: string[][] = [];
  const placed = placeNodes(document);
  for (const { node } of collectOptionalDeclarations(document)) {
    const places = placed.get(node) ?? [];
    for (const scopes of places.length > 0 ? places.map((at) => at.scopes) : [[]]) {
      for (const { comp } of subtreeOf(node, scopes)) {
        if (comp.id !== stepId || !isModelBridgeApiNode(comp)) continue;
        const reading = readStepToolDeclaration(comp);
        lists.push(reading.kind === "declared" ? reading.tools : []);
      }
    }
  }
  if (lists.length === 0) return { kind: "undeclared" };
  const [first, ...rest] = lists;
  return { kind: "declared", tools: first!.filter((name) => rest.every((list) => list.includes(name))) };
}

/**
 * Reads and checks every optional-step declaration of a flow document. `steps`
 * holds the declarations of the root flow's own nodes by node name: the steps
 * the compiled approval policy lists. A declaration in a nested flow is checked
 * the same way; no compiled step carries it.
 */
export function checkOptionalSteps(
  document: unknown,
  readings: OptionalStepToolReadings | undefined,
): { ok: true; steps: Map<string, CompiledOptionalStep> } | { ok: false; error: string } {
  const steps = new Map<string, CompiledOptionalStep>();
  if (!isObj(document) || !declaresOptionalStep(document)) return { ok: true, steps };
  const rootCinatra = cinatraOf(document);
  if (rootCinatra && hasOwnKey(rootCinatra, "optional")) {
    return { ok: false, error: "OPTIONAL_MISPLACED: the flow root declares metadata.cinatra.optional; declare it on the step that may fail" };
  }
  const placed = placeNodes(document);
  for (const { node, label } of collectOptionalDeclarations(document)) {
    const who = `node ${quoteId(typeof node.id === "string" ? node.id : label)}`;
    const shape = readShape(cinatraOf(node)!.optional);
    if (!shape.ok) return { ok: false, error: `OPTIONAL_MALFORMED: ${who} declares metadata.cinatra.optional that ${shape.reason}` };
    const places = placed.get(node) ?? [];
    if (places.length === 0) {
      return { ok: false, error: `OPTIONAL_MISPLACED: ${who} declares metadata.cinatra.optional but no flow lists it as a node` };
    }
    if (typeof node.component_type !== "string" || !OPTIONAL_STEP_KINDS.has(node.component_type)) {
      return { ok: false, error: `OPTIONAL_MISPLACED: ${who} declares metadata.cinatra.optional, but only an ApiNode or a FlowNode can be an optional step (an AgentNode's child agent cannot be read from this flow)` };
    }
    for (const at of places) {
      const error = judge(node, at, readings, shape.value.defaults);
      if (error) return { ok: false, error };
      if (at.root) steps.set(at.key, shape.value);
    }
  }
  return { ok: true, steps };
}

/**
 * The exception class names the loader's catch node of a declared step names (`except_on`): a call that could not
 * run, and the bridge's declared failure (only when `reported_failure` is declared). MUST equal
 * OPTIONAL_COULD_NOT_RUN_CLASS and OPTIONAL_REPORTED_FAILURE_CLASS in docker/wayflow/agent_loader.py.
 */
export const OPTIONAL_COULD_NOT_RUN_EXCEPTION = "OptionalStepCouldNotRun";
export const OPTIONAL_REPORTED_FAILURE_EXCEPTION = "StepDeclaredFailureError";
const EXCEPTION_OF_KIND: Readonly<Record<OptionalFailureKind, string>> = {
  could_not_run: OPTIONAL_COULD_NOT_RUN_EXCEPTION,
  reported_failure: OPTIONAL_REPORTED_FAILURE_EXCEPTION,
};

/**
 * cinatra#6415: the declared step a tolerated failure belongs to, read from a run's declaration source (the loader's
 * output, as the run's bound policy holds it). `stepId` is the failing call's own step id, as its signed identity
 * proves it. The step is the one the innermost loader catch node wraps (a PluginCatchExceptionNode whose id has the
 * reserved prefix: an authored one never mounts) that holds an ApiNode of that id and names the exception of `kind`
 * (`except_on`), and whose wrapped step itself declares `kind` in `metadata.cinatra.optional.tolerates`. Null when
 * there is none: the failure belongs to no step that tolerates it.
 */
export function findOptionalStepOfFailure(
  document: unknown,
  stepId: string,
  kind: OptionalFailureKind,
): { step: string; wrapper: string } | null {
  const found = innermostOptionalStepOfFailure(document, stepId, kind);
  return found ? { step: found.step, wrapper: found.wrapper } : null;
}

/**
 * cinatra#6415: the title of the declared step a tolerated failure belongs to, for the run page: the `name` of the
 * step `findOptionalStepOfFailure` finds, as its wrapper's own scopes resolve it (a nested flow's step, not another
 * of the same key elsewhere in the document). Null when there is no such step or it carries no name.
 */
export function findOptionalStepTitleOfFailure(
  document: unknown,
  stepId: string,
  kind: OptionalFailureKind,
): string | null {
  return innermostOptionalStepOfFailure(document, stepId, kind)?.name ?? null;
}

function innermostOptionalStepOfFailure(
  document: unknown,
  stepId: string,
  kind: OptionalFailureKind,
): { step: string; wrapper: string; name: string | null } | null {
  if (!isObj(document)) return null;
  const candidates: Array<{ wrapper: Obj; step: string; name: string | null; held: ReadonlySet<Obj> }> = [];
  const visit = (value: unknown, scopes: readonly Obj[]): void => {
    if (Array.isArray(value)) return value.forEach((v) => visit(v, scopes));
    if (!isObj(value)) return;
    const own = value.$referenced_components;
    const inner = isObj(own) ? [own, ...scopes] : scopes;
    const id = value.id;
    const exceptOn = value.except_on;
    if (value.component_type === "PluginCatchExceptionNode" && typeof id === "string" && id.startsWith(OPTIONAL_RESERVED_PREFIX) &&
        isObj(exceptOn) && hasOwnKey(exceptOn, EXCEPTION_OF_KIND[kind]) && isObj(value.flow)) {
      const flow = value.flow;
      const flowRefs = isObj(flow.$referenced_components) ? flow.$referenced_components : null;
      const flowScopes = flowRefs ? [flowRefs, ...inner] : inner;
      // The wrapped step: the one node of the wrapper's flow that is not its own start or end.
      const wrapped = (Array.isArray(flow.nodes) ? flow.nodes : [])
        .map((entry) => ({ key: componentRefId(entry), node: resolveHeldComponent(entry, flowScopes) }))
        .filter((e) => e.node && e.node.component_type !== "StartNode" && e.node.component_type !== "EndNode");
      const only = wrapped.length === 1 ? wrapped[0]! : null;
      const declared = only?.node ? readShape(cinatraOf(only.node)?.optional) : null;
      if (only && only.key !== null && declared?.ok && declared.value.tolerates.includes(kind)) {
        const held = subtreeOf(flow, inner);
        if (held.some(({ comp }) => comp.component_type === "ApiNode" && comp.id === stepId)) {
          const name = only.node?.name;
          candidates.push({
            wrapper: value, step: only.key, held: new Set(held.map(({ comp }) => comp)),
            name: typeof name === "string" && name.trim() !== "" ? name.trim() : null,
          });
        }
      }
    }
    for (const key of NESTING_KEYS) {
      if (!hasOwnKey(value, key)) continue;
      if (key === "$referenced_components" && isObj(value[key])) Object.values(value[key] as Obj).forEach((v) => visit(v, inner));
      else visit(value[key], inner);
    }
  };
  visit(document, []);
  // The innermost: the wrapper that holds no other candidate's wrapper.
  const innermost = candidates.filter((c) => !candidates.some((o) => o !== c && c.held.has(o.wrapper)));
  if (innermost.length !== 1) return null;
  return { step: innermost[0]!.step, wrapper: innermost[0]!.wrapper.id as string, name: innermost[0]!.name };
}
