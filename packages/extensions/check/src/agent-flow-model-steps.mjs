// The steps of an agent's flow document (cinatra/oas.json) that call the model,
// read from the document alone: OAS-RUNTIME-006, 007 and 015.
// The app's authoring roads read the rules from here, and its run reads a step's
// tool list with the same reader
// (packages/agents/src/validate-oas-runtime-invariants.ts, which describes each
// code; cinatra#7021).

import { isPlainObject } from "./agent-flow-graph.mjs";
import { forEachRunStep, isModelBridgeApiNode } from "./agent-flow.mjs";

/** @typedef {import("./agent-flow.mjs").FlowFinding} FlowFinding */

/**
 * @typedef {{ kind: "undeclared" }
 *   | { kind: "declared", tools: string[] }
 *   | { kind: "invalid", reason: string }} StepToolDeclaration
 */

/**
 * Every ApiNode of a flow document, nested subflows included, whatever its target.
 * @param {Record<string, unknown>} parsed
 * @param {(node: Record<string, unknown>, path: string) => void} visit
 */
export function walkApiNodes(parsed, visit) {
  forEachRunStep(parsed, ({ node, path }) => {
    if (node.component_type === "ApiNode") visit(node, path);
  });
}

/**
 * @param {Record<string, unknown>} parsed
 * @param {(node: Record<string, unknown>, path: string) => void} visit
 */
export function walkBridgeApiNodes(parsed, visit) {
  walkApiNodes(parsed, (node, path) => {
    const url = node.url;
    if (typeof url === "string" && url.includes("/api/llm-bridge")) {
      visit(node, path);
    }
  });
}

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
/**
 * @param {Record<string, unknown>} parsed
 * @returns {FlowFinding[]}
 */
export function scanForCinatraLlmInSource(parsed) {
  // The rule only fires when the agent declares top-level
  // `metadata.cinatra.llm` — that's the trigger for the compile-time
  // `injectCinatraLlmIntoApiNodes` pass. Without top-level llm, the
  // agent legitimately uses the bridge's passthrough OpenAI default,
  // and there's nothing for compile-time to inject. The architectural
  // rule bans "compile-time is the only place required runtime fields
  // appear"; if there's no compile-time injection expected, the rule has
  // nothing to enforce.
  const topLevelLlm = /** @type {{ cinatra?: { llm?: unknown } } | undefined} */ (parsed.metadata)?.cinatra?.llm;
  if (!isPlainObject(topLevelLlm)) return [];

  /** @type {FlowFinding[]} */
  const findings = [];
  walkBridgeApiNodes(parsed, (node, path) => {
    const data = isPlainObject(node.data)
      ? node.data
      : null;
    const hasCinatraLlm =
      data !== null && isPlainObject(data.cinatra_llm);
    if (hasCinatraLlm) return;
    const id =
      typeof node.id === "string" ? node.id : /** @type {string} */ (node.name) ?? "<unknown>";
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
/**
 * @param {Record<string, unknown>} parsed
 * @returns {FlowFinding[]}
 */
export function scanForToolboxIdsInSource(parsed) {
  const topLevel = /** @type {{ cinatra?: { toolboxes?: unknown } } | undefined} */ (parsed.metadata)?.cinatra?.toolboxes;
  if (!Array.isArray(topLevel) || topLevel.length === 0) return [];
  if (!topLevel.every((t) => typeof t === "string")) return [];

  /** @type {FlowFinding[]} */
  const findings = [];
  walkBridgeApiNodes(parsed, (node, path) => {
    const data = isPlainObject(node.data)
      ? node.data
      : null;
    const hasToolboxIds =
      data !== null && Array.isArray(data.toolbox_ids);
    if (hasToolboxIds) return;
    const id =
      typeof node.id === "string" ? node.id : /** @type {string} */ (node.name) ?? "<unknown>";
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

/**
 * @param {Record<string, unknown>} node
 */
function carriesStepToolKey(node) {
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
 * @param {unknown} node
 * @returns {StepToolDeclaration}
 */
export function readStepToolDeclaration(node) {
  if (!isPlainObject(node) || !carriesStepToolKey(node)) {
    return { kind: "undeclared" };
  }
  const value = /** @type {{ cinatra: Record<string, unknown> }} */ (node.metadata).cinatra.tools;
  if (!Array.isArray(value)) {
    return { kind: "invalid", reason: "the value is not a list" };
  }
  const seen = /** @type {Set<string>} */ (new Set());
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
  return { kind: "declared", tools: [...value] };
}

/**
 * @param {Record<string, unknown>} parsed
 * @returns {FlowFinding[]}
 */
export function scanForStepToolDeclarations(parsed) {
  /** @type {FlowFinding[]} */
  const findings = [];
  /** @param {Record<string, unknown>} node */
  const idOf = (node) =>
    typeof node.id === "string" ? node.id : /** @type {string} */ (node.name) ?? "<unknown>";

  // (a) a model-bridge step whose declaration is not of the accepted form,
  // and the ids the model-bridge steps carry.
  /** @type {Map<string, { path: string, declares: boolean }[]>} */
  const stepsById = new Map();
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
  /**
   * @param {unknown} node
   * @param {string} path
   * @param {boolean} isRoot
   */
  function walkOtherNodes(node, path, isRoot) {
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
      location: steps[0].path,
      source: "deterministic",
    });
  }
  return findings;
}
