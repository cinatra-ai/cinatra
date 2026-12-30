// What an agent's flow document (cinatra/oas.json) must look like, read from the
// document alone: no old fields, the fields of an AgentNode, references that
// resolve, no double node, one StartNode and one EndNode, no outside address,
// and an agent_id at every call of the model bridge. The app's authoring roads
// read it from here (packages/agents/src/validate-agent-json.ts, cinatra#7021).

import { isLlmBridgeUrl } from "./agent-flow.mjs";

/** @typedef {import("./agent-flow.mjs").FlowFinding} FlowFinding */

const LEGACY_FIELDS = ["componentType"];
const LEGACY_CINATRA_FIELDS = [
  "formatVersion",
  "executionMode",
  "approvalPolicy",
  "compiledPlan",
  "inputSchema",
  "outputSchema",
  "prompt",
  "taskSpec",
];

// All components must live in each agent's own $referenced_components. No ids
// are allowed to resolve from a shared registry. An unresolved $component_ref
// always fails validation, which protects against partial component graphs.
/** @type {ReadonlySet<string>} */
const KNOWN_GLOBAL_IDS = new Set();

/**
 * The faults in the build of the flow, as sentences, in the order they are read.
 * @param {Record<string, unknown>} parsed
 * @returns {string[]}
 */
export function flowStructureErrors(parsed) {
  /** @type {string[]} */
  const errors = [];

  // Legacy field rejection.
  for (const f of LEGACY_FIELDS) {
    if (f in parsed) {
      errors.push(
        `legacy field ${f} must not appear in cinatra/oas.json`,
      );
    }
  }
  const cinatra = /** @type {{ cinatra?: Record<string, unknown> } | undefined} */ (parsed.metadata)?.cinatra;
  if (cinatra) {
    for (const f of LEGACY_CINATRA_FIELDS) {
      if (f in cinatra) {
        errors.push(
          `legacy field metadata.cinatra.${f} must not appear in cinatra/oas.json (derived at compile time or moved to Agent.system_prompt)`,
        );
      }
    }
  }

  // Cinatra semantic — per-AgentNode checks
  const refs =
    /** @type {Record<string, Record<string, unknown>> | undefined} */ (parsed.$referenced_components) ?? {};
  for (const [id, comp] of Object.entries(refs)) {
    if (comp.component_type !== "AgentNode") continue;
    const c = /** @type {{ cinatra?: Record<string, unknown> } | undefined} */ (comp.metadata)?.cinatra;
    if (!c) continue;
    if (c.hitlOwnedBy !== undefined && c.hitlOwnedBy !== "childAgent" && c.hitlOwnedBy !== "self") {
      errors.push(
        `AgentNode ${id}.metadata.cinatra.hitlOwnedBy must be "childAgent" or "self" (got ${JSON.stringify(c.hitlOwnedBy)})`,
      );
    }
    // a2uiSurfaceIdOverride is only valid when the node delegates to a child (hitlOwnedBy === "childAgent")
    if (c.a2uiSurfaceIdOverride !== undefined && c.hitlOwnedBy !== "childAgent") {
      errors.push(
        `AgentNode ${id}.metadata.cinatra.a2uiSurfaceIdOverride only valid when hitlOwnedBy === "childAgent"`,
      );
    }
    if (c.requiresApproval !== undefined && typeof c.requiresApproval !== "boolean") {
      errors.push(`AgentNode ${id}.metadata.cinatra.requiresApproval must be a boolean`);
    }
  }

  // Additional semantic checks:

  // Referenced component existence: every $component_ref target must
  // resolve in its enclosing Flow's $referenced_components (or against the
  // empty global id set). Nested ParallelFlowNode subflows declare their OWN
  // local `$referenced_components` and refs inside the nested Flow are strictly
  // local — they do NOT fall back to the enclosing Flow's scope. This matches
  // pyagentspec's runtime resolution model (cross-scope refs are not
  // supported); each lane Flow must self-contain every component it references.
  /** @type {(obj: unknown, path: string[], localScope: ReadonlySet<string>) => void} */
  const walkForRefs = (obj, path, localScope) => {
    if (!obj || typeof obj !== "object") return;
    const rec = /** @type {Record<string, unknown>} */ (obj);

    const isFlowWithRefs =
      rec.component_type === "Flow" &&
      rec.$referenced_components !== undefined &&
      typeof rec.$referenced_components === "object" &&
      rec.$referenced_components !== null;
    if (isFlowWithRefs) {
      const nestedRefs = /** @type {Record<string, unknown>} */ (rec.$referenced_components);
      const nestedScope = new Set(Object.keys(nestedRefs));
      for (const [k, v] of Object.entries(rec)) {
        const childPath = [...path, k];
        if (k === "$referenced_components") {
          for (const [compId, compDef] of Object.entries(/** @type {Record<string, unknown>} */ (v))) {
            walkForRefs(compDef, [...childPath, compId], nestedScope);
          }
        } else if (Array.isArray(v)) {
          v.forEach((item, i) => walkForRefs(item, [...childPath, String(i)], nestedScope));
        } else if (v && typeof v === "object") {
          walkForRefs(v, childPath, nestedScope);
        }
      }
      return;
    }

    if (typeof rec.$component_ref === "string") {
      const target = rec.$component_ref;
      if (!localScope.has(target) && !KNOWN_GLOBAL_IDS.has(target)) {
        errors.push(
          `unresolved $component_ref "${target}" at ${path.join(".") || "<root>"} (not in local $referenced_components nor a known global id)`,
        );
      }
      return;
    }
    for (const [k, v] of Object.entries(rec)) {
      if (Array.isArray(v))
        v.forEach((item, i) => walkForRefs(item, [...path, k, String(i)], localScope));
      else if (v && typeof v === "object") walkForRefs(v, [...path, k], localScope);
    }
  };
  walkForRefs(parsed, [], new Set());

  // Duplicate node ids: Object.keys() always returns unique keys, so
  // true "duplicate $referenced_components id" is impossible in a parsed JSON
  // object. The meaningful duplicate check is on the nodes array.
  /** @type {string[]} */
  const nodeArrayIds = [];
  for (const n of /** @type {Array<{ "$component_ref": string }> | undefined} */ (parsed.nodes) ?? []) {
    nodeArrayIds.push(n.$component_ref);
  }
  const seenNodeIds = new Set();
  for (const id of nodeArrayIds) {
    if (seenNodeIds.has(id)) errors.push(`duplicate node reference in nodes array: ${id}`);
    seenNodeIds.add(id);
  }

  // Exactly one StartNode among referenced components used by the flow.
  const startNodes = Object.entries(refs).filter(([, c]) => c.component_type === "StartNode");
  if (startNodes.length !== 1) {
    errors.push(
      `flow must have exactly one StartNode in $referenced_components (got ${startNodes.length})`,
    );
  }

  // Exactly one EndNode among referenced components used by the flow.
  const endNodes = Object.entries(refs).filter(([, c]) => c.component_type === "EndNode");
  if (endNodes.length !== 1) {
    errors.push(
      `flow must have exactly one EndNode in $referenced_components (got ${endNodes.length})`,
    );
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Untrusted URL scan
// ---------------------------------------------------------------------------

// Default URL allow-list for A2AAgent.agent_url and MCPToolBox.url.
// Empty string is treated as trusted because existing reference agents declare
// A2AAgent components with `agent_url: ""` as a structural placeholder when
// the agent is invoked in-process, so no out-of-band HTTP call is made.
// If a future contributor wants to forbid this, lift the allow-list constant
// into config.
const DEFAULT_TRUSTED_URL_PREFIXES = ["{{CINATRA_BASE_URL}}", "/"];

/**
 * @param {string} url
 * @returns {boolean}
 */
function isTrustedUrl(url) {
  if (typeof url !== "string") return false;
  if (url === "") return true;
  for (const prefix of DEFAULT_TRUSTED_URL_PREFIXES) {
    if (url.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Flag A2AAgent.agent_url and MCPToolBox.url values that point at
 * non-allowlisted external hosts. The default allow-list accepts
 * {{CINATRA_BASE_URL}} placeholders, relative paths starting with `/`,
 * and empty strings.
 * @param {Record<string, unknown>} parsed
 * @returns {FlowFinding[]}
 */
export function scanOasForUntrustedUrls(parsed) {
  /** @type {FlowFinding[]} */
  const findings = [];
  const refs =
    /** @type {Record<string, Record<string, unknown>> | undefined} */ (parsed.$referenced_components) ?? {};
  for (const [id, comp] of Object.entries(refs)) {
    const ct = comp.component_type;
    /** @type {"agent_url" | "url" | null} */
    let field = null;
    /** @type {unknown} */
    let url = undefined;
    if (ct === "A2AAgent") {
      field = "agent_url";
      url = comp.agent_url;
    } else if (ct === "MCPToolBox") {
      field = "url";
      url = comp.url;
    } else {
      continue;
    }
    if (typeof url !== "string") continue;
    if (isTrustedUrl(url)) continue;
    findings.push({
      code: "untrusted_external_url",
      severity: "blocker",
      message: `untrusted ${field} on ${String(ct)} ${id}: ${url}`,
      location: `$referenced_components.${id}.${field}`,
      source: "deterministic",
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// llm-bridge wiring scan
// ---------------------------------------------------------------------------

/**
 * @param {unknown} container
 * @returns {boolean}
 */
function hasAgentIdField(container) {
  if (!container || typeof container !== "object") return false;
  const agentId = /** @type {Record<string, unknown>} */ (container).agent_id;
  return typeof agentId === "string" && agentId.length > 0;
}

/**
 * Flag ApiNodes that target /api/llm-bridge without an agent_id in body, data,
 * or config. The bridge cannot resolve the
 * calling agent's compiled toolboxes without an agent_id.
 * @param {Record<string, unknown>} parsed
 * @returns {FlowFinding[]}
 */
export function scanOasForLlmBridgeWiring(parsed) {
  /** @type {FlowFinding[]} */
  const findings = [];
  const refs =
    /** @type {Record<string, Record<string, unknown>> | undefined} */ (parsed.$referenced_components) ?? {};
  for (const [id, comp] of Object.entries(refs)) {
    if (comp.component_type !== "ApiNode") continue;
    if (!isLlmBridgeUrl(comp.url)) continue;
    const hasInBody = hasAgentIdField(comp.body);
    const hasInData = hasAgentIdField(comp.data);
    const hasInConfig = hasAgentIdField(comp.config);
    if (hasInBody || hasInData || hasInConfig) continue;
    findings.push({
      code: "llm_bridge_missing_agent_id",
      severity: "blocker",
      message: `ApiNode ${id} targets /api/llm-bridge but data/body/config lacks agent_id; the bridge cannot resolve the calling agent's compiled toolboxes`,
      location: `$referenced_components.${id}`,
      source: "deterministic",
    });
  }
  return findings;
}
