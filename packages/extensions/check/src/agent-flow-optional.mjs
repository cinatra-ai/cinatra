// The form of the declaration of an optional step in an agent's flow
// (`metadata.cinatra.optional`), read from the value alone. The app reads it
// from here (packages/agents/src/validate-oas-runtime-invariants.ts, which also
// reads where such a step may stand; cinatra#7021).

import { isPlainObject as isObj } from "./agent-flow-graph.mjs";
import { forEachNestedObject } from "./agent-flow.mjs";

/** @typedef {import("./agent-flow.mjs").FlowFinding} FlowFinding */

/** @type {readonly ["could_not_run", "reported_failure"]} */
export const OPTIONAL_FAILURE_KINDS = Object.freeze(["could_not_run", "reported_failure"]);
export const OPTIONAL_REASON_MAX = 200;

/** @typedef {(typeof OPTIONAL_FAILURE_KINDS)[number]} OptionalFailureKind */

/**
 * @param {object} object
 * @param {string} key
 */
const hasOwnKey = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * The value of `metadata.cinatra.optional`, read for its form alone: what it
 * holds, or what is wrong with it. Where it may stand is not read here.
 * @param {unknown} value
 * @returns {{ ok: true, value: { tolerates: OptionalFailureKind[], defaults: Record<string, unknown>, reason?: string } } | { ok: false, reason: string }}
 */
export function readOptionalStepShape(value) {
  if (!isObj(value)) return { ok: false, reason: "is not an object" };
  for (const key of Object.keys(value)) {
    if (key !== "tolerates" && key !== "defaults" && key !== "reason") return { ok: false, reason: "holds a key other than tolerates, defaults and reason" };
  }
  const tolerates = value.tolerates;
  if (!Array.isArray(tolerates) || tolerates.length === 0) return { ok: false, reason: "has no list tolerates" };
  /** @type {OptionalFailureKind[]} */
  const kinds = [];
  for (const kind of tolerates) {
    if (!(/** @type {readonly unknown[]} */ (OPTIONAL_FAILURE_KINDS)).includes(kind)) return { ok: false, reason: "lists in tolerates a value other than could_not_run and reported_failure" };
    if (kinds.includes(kind)) return { ok: false, reason: "lists a kind in tolerates twice" };
    kinds.push(kind);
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
      defaults: { ...value.defaults },
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    },
  };
}

/**
 * The declarations of a flow document with a wrong form, each with its place. The flow itself
 * is no step; the app refuses a declaration on it. Where a declaration may stand and what the
 * step may do is judged by the app alone (checkOptionalSteps), which needs to know what the
 * tools of an instance do.
 * @param {Record<string, unknown>} document
 * @returns {FlowFinding[]}
 */
export function optionalStepFormFindings(document) {
  /** @type {FlowFinding[]} */
  const findings = [];
  forEachNestedObject(document, (step, path, _holder, name) => {
    const cinatra = isObj(step.metadata) ? step.metadata.cinatra : undefined;
    if (step === document || !isObj(cinatra) || !hasOwnKey(cinatra, "optional")) return;
    const shape = readOptionalStepShape(cinatra.optional);
    if (shape.ok) return;
    findings.push({
      code: "OPTIONAL_MALFORMED",
      severity: "blocker",
      message: `node ${JSON.stringify(typeof step.id === "string" ? step.id : name ?? "")} declares metadata.cinatra.optional that ${shape.reason}`,
      location: path,
      source: "deterministic",
    });
  });
  return findings;
}
