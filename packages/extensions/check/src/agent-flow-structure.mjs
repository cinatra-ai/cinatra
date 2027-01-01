// What an agent's flow document (cinatra/oas.json) must look like, read from the
// document alone: no old fields, the fields of an AgentNode, references that
// resolve, no double node, one StartNode and one EndNode, no outside address,
// and an agent_id at every call of the model bridge. The app's authoring roads
// refuse by it (packages/agents/src/validate-agent-json.ts), and the check of a
// file list and the CI gate give the same as warnings (cinatra#7021).

import { isLlmBridgeUrl, isPlainObject, walkFlowComponents } from "./agent-flow.mjs";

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
 * The parts of an object or a list with their names, one at a time and without a copy of
 * them all; none of another value.
 * @param {unknown} value
 * @returns {Generator<[string | number, unknown], void>}
 */
function* partsOf(value) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) yield [i, value[i]];
  } else if (isPlainObject(value)) {
    for (const key of Object.keys(value)) yield [key, value[key]];
  }
}

/**
 * Whether `holder` has a part of this name.
 * @param {object | null} holder
 * @param {string} name
 * @returns {boolean}
 */
const hasPart = (holder, name) => holder !== null && Object.prototype.propertyIsEnumerable.call(holder, name);

/**
 * A value as JSON text, for a sentence.
 * @param {unknown} value
 * @returns {string}
 */
function shown(value) {
  try {
    return JSON.stringify(value);
  } catch (err) {
    if (err instanceof RangeError) return "a value too long or nested too deeply to show";
    throw err;
  }
}

/**
 * The faults in the build of the flow, as sentences, in the order they are read.
 * @param {Record<string, unknown>} parsed
 * @returns {string[]}
 */
export function flowStructureErrors(parsed) {
  return flowStructureFindings(parsed).map((f) => f.message);
}

/**
 * The faults in the build of the flow, each with its code and its place, in the
 * order they are read. Takes any document: a value of another type than expected
 * is left out. Of each code it gives the first `limit` faults, and then one that
 * counts the others. A name, a value or a path in a sentence ends after `length`
 * characters, and a path is built no further, so long names do not add up.
 * @param {Record<string, unknown>} parsed
 * @param {number} [limit]
 * @param {number} [length]
 * @returns {FlowFinding[]}
 */
export function flowStructureFindings(parsed, limit = Infinity, length = Infinity) {
  /** @type {FlowFinding[]} */
  const findings = [];
  /** @type {Map<string, number>} */
  const counts = new Map();
  /** Counts a fault; true when it is one of the first ones. @type {(code: string) => boolean} */
  const listed = (code) => {
    const count = (counts.get(code) ?? 0) + 1;
    counts.set(code, count);
    return count <= limit;
  };
  /** @type {(text: string | number) => string} */
  const short = (text) => (String(text).length > length ? `${String(text).slice(0, length)}…` : String(text));

  // Legacy field rejection.
  for (const f of LEGACY_FIELDS) {
    if (f in parsed) {
      findings.push({
        code: "legacy_field",
        severity: "blocker",
        message: `legacy field ${f} must not appear in cinatra/oas.json`,
        location: `$.${f}`,
        source: "deterministic",
      });
    }
  }
  const cinatra = isPlainObject(parsed.metadata) ? parsed.metadata.cinatra : undefined;
  if (isPlainObject(cinatra)) {
    for (const f of LEGACY_CINATRA_FIELDS) {
      if (f in cinatra) {
        findings.push({
          code: "legacy_field",
          severity: "blocker",
          message: `legacy field metadata.cinatra.${f} must not appear in cinatra/oas.json (derived at compile time or moved to Agent.system_prompt)`,
          location: `$.metadata.cinatra.${f}`,
          source: "deterministic",
        });
      }
    }
  }

  // Cinatra semantic — per-AgentNode checks
  let startNodes = 0;
  let endNodes = 0;
  for (const [name, comp] of partsOf(parsed.$referenced_components)) {
    if (!isPlainObject(comp)) continue;
    if (comp.component_type === "StartNode") startNodes += 1;
    if (comp.component_type === "EndNode") endNodes += 1;
    if (comp.component_type !== "AgentNode") continue;
    const c = isPlainObject(comp.metadata) ? comp.metadata.cinatra : undefined;
    if (!isPlainObject(c)) continue;
    const id = short(name);
    const at = `$.$referenced_components.${id}.metadata.cinatra`;
    if (c.hitlOwnedBy !== undefined && c.hitlOwnedBy !== "childAgent" && c.hitlOwnedBy !== "self" && listed("agent_node_field_invalid")) {
      findings.push({
        code: "agent_node_field_invalid",
        severity: "blocker",
        message: `AgentNode ${id}.metadata.cinatra.hitlOwnedBy must be "childAgent" or "self" (got ${short(shown(c.hitlOwnedBy))})`,
        location: `${at}.hitlOwnedBy`,
        source: "deterministic",
      });
    }
    // a2uiSurfaceIdOverride is only valid when the node delegates to a child (hitlOwnedBy === "childAgent")
    if (c.a2uiSurfaceIdOverride !== undefined && c.hitlOwnedBy !== "childAgent" && listed("agent_node_field_invalid")) {
      findings.push({
        code: "agent_node_field_invalid",
        severity: "blocker",
        message: `AgentNode ${id}.metadata.cinatra.a2uiSurfaceIdOverride only valid when hitlOwnedBy === "childAgent"`,
        location: `${at}.a2uiSurfaceIdOverride`,
        source: "deterministic",
      });
    }
    if (c.requiresApproval !== undefined && typeof c.requiresApproval !== "boolean" && listed("agent_node_field_invalid")) {
      findings.push({
        code: "agent_node_field_invalid",
        severity: "blocker",
        message: `AgentNode ${id}.metadata.cinatra.requiresApproval must be a boolean`,
        location: `${at}.requiresApproval`,
        source: "deterministic",
      });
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
  // The walk keeps its own stack, so a deeply nested document does not end it.
  /** @typedef {{ holder: Place | null, key: string | number }} Place */
  /** @type {(place: Place | null) => Array<string | number>} */
  const keysTo = (place) => {
    const keys = [];
    for (let at = place; at; at = at.holder) keys.push(at.key);
    return keys.reverse();
  };
  /** The path over these keys, each written by `part`. @type {(keys: Array<string | number>, part: (key: string | number, i: number) => string) => string} */
  const pathOver = (keys, part) => {
    let text = "";
    for (let i = 0; i < keys.length && text.length <= length; i += 1) text += part(keys[i], i);
    return short(text);
  };
  // Each entry is one holder on the way to the present place, with its parts still to
  // read. A part that is no object leaves nothing behind, so a long list of numbers
  // costs no memory. `scope`: the components of the nearest flow that has its own.
  /** @type {Array<{ parts: Generator<[string | number, unknown], void>, place: Place | null, scope: object | null, own: object | null }>} */
  const open = [];
  // An object with a text `$component_ref` is a reference, except a Flow with its own
  // `$referenced_components`: that one is read as a flow, and its `$component_ref` is
  // not looked at. The roads on which an agent is written accept it, so it stays so.
  /** Opens a holder. Of a flow's own components only the parts are read, not the holder itself. @type {(value: object, place: Place | null, outer: object | null, isOwn: boolean) => void} */
  const enter = (value, place, outer, isOwn) => {
    const rec = /** @type {Record<string, unknown>} */ (value);
    const components = !isOwn && rec.component_type === "Flow" ? rec.$referenced_components : undefined;
    const own = typeof components === "object" ? components : null;
    const scope = own ?? outer;

    if (!isOwn && own === null && typeof rec.$component_ref === "string") {
      const target = rec.$component_ref;
      if (!hasPart(scope, target) && !KNOWN_GLOBAL_IDS.has(target) && listed("component_ref_unresolved")) {
        const keys = keysTo(place);
        findings.push({
          code: "component_ref_unresolved",
          severity: "blocker",
          message: `unresolved $component_ref "${short(target)}" at ${pathOver(keys, (key, i) => `${i ? "." : ""}${short(key)}`) || "<root>"} (not in local $referenced_components nor a known global id)`,
          location: `$${pathOver(keys, (key) => (typeof key === "number" ? `[${key}]` : `.${short(key)}`))}`,
          source: "deterministic",
        });
      }
      // The object is a reference and no more: what stands beside it is not read.
      return;
    }
    open.push({ parts: partsOf(value), place, scope, own });
  };
  enter(parsed, null, null, false);
  for (let holder = open.at(-1); holder; holder = open.at(-1)) {
    const next = holder.parts.next();
    if (next.done) {
      open.pop();
      continue;
    }
    const [key, child] = next.value;
    if (typeof child === "object" && child !== null) enter(child, { holder: holder.place, key }, holder.scope, child === holder.own);
  }

  // Duplicate node ids: Object.keys() always returns unique keys, so
  // true "duplicate $referenced_components id" is impossible in a parsed JSON
  // object. The meaningful duplicate check is on the nodes array.
  // A node written in place has no reference, so it is no double of another.
  const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  /** @type {Set<string>} */
  const seenNodeIds = new Set();
  nodes.forEach((node, i) => {
    const id = isPlainObject(node) ? node.$component_ref : undefined;
    if (typeof id !== "string") return;
    if (seenNodeIds.has(id) && listed("duplicate_node_reference")) {
      findings.push({
        code: "duplicate_node_reference",
        severity: "blocker",
        message: `duplicate node reference in nodes array: ${short(id)}`,
        location: `$.nodes[${i}]`,
        source: "deterministic",
      });
    }
    seenNodeIds.add(id);
  });

  // Exactly one StartNode among referenced components used by the flow.
  if (startNodes !== 1) {
    findings.push({
      code: "start_node_count",
      severity: "blocker",
      message: `flow must have exactly one StartNode in $referenced_components (got ${startNodes})`,
      location: "$.$referenced_components",
      source: "deterministic",
    });
  }

  // Exactly one EndNode among referenced components used by the flow.
  if (endNodes !== 1) {
    findings.push({
      code: "end_node_count",
      severity: "blocker",
      message: `flow must have exactly one EndNode in $referenced_components (got ${endNodes})`,
      location: "$.$referenced_components",
      source: "deterministic",
    });
  }

  for (const [code, count] of counts) {
    const one = findings.find((f) => f.code === code);
    if (one && count > limit) findings.push({ ...one, message: `${count - limit} more of these faults are not listed`, location: "$" });
  }

  return findings;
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
 * The components by their keys. A list or a long text in their place has none.
 * @param {Record<string, unknown>} parsed
 * @returns {[string, unknown][]}
 */
function componentsOf(parsed) {
  return isPlainObject(parsed.$referenced_components) ? Object.entries(parsed.$referenced_components) : [];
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
  for (const [id, comp] of componentsOf(parsed)) {
    if (!isPlainObject(comp)) continue;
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
      // The address itself is not repeated: it can hold a key.
      message: `untrusted ${field} on ${ct} ${id}: it starts neither with {{CINATRA_BASE_URL}} nor with /`,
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
 * calling agent's compiled toolboxes without an agent_id. The steps of a flow
 * inside the flow are read too, by the walk that the run uses for its steps
 * (walkFlowComponents).
 * @param {Record<string, unknown>} parsed
 * @returns {FlowFinding[]}
 */
export function scanOasForLlmBridgeWiring(parsed) {
  /** @type {FlowFinding[]} */
  const findings = [];
  walkFlowComponents(parsed, (comp, path, holder) => {
    if (comp.component_type !== "ApiNode" || !isLlmBridgeUrl(comp.url)) return;
    if (hasAgentIdField(comp.body) || hasAgentIdField(comp.data) || hasAgentIdField(comp.config)) return;
    // The place without the "$." of the root, as for a step at the top.
    const location = path.replace(/^\$\./, "");
    const id = holder.endsWith(".$referenced_components") ? path.slice(holder.length + 1) : location;
    findings.push({
      code: "llm_bridge_missing_agent_id",
      severity: "blocker",
      message: `ApiNode ${id} targets /api/llm-bridge but data/body/config lacks agent_id; the bridge cannot resolve the calling agent's compiled toolboxes`,
      location,
      source: "deterministic",
    });
  });
  return findings;
}
