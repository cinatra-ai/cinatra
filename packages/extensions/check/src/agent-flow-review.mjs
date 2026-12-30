// The rule about the targets of a review step in an agent's flow (cinatra#4150).
// The app's compile and install roads, the CI gate and the check of a file list
// read it from here (cinatra#7020). Each function takes parsed values and reads
// nothing else.

import { gateLabel, walkFlowComponents } from "./agent-flow.mjs";
import { resolveComponentRef } from "./agent-flow-inputs.mjs";

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The titles of a list of input descriptors.
 * @param {unknown} inputs
 * @returns {unknown[]}
 */
const titlesOf = (inputs) => (Array.isArray(inputs) ? inputs.filter(isPlainObject).map((input) => input.title) : []);

/**
 * The artifact-review marker exactly as the compiler puts it on an
 * InputMessageNode step (cinatra#1796): `metadata.cinatra.artifactReview.targetsInput`
 * when it is a non-empty string, otherwise undefined.
 * @param {unknown} component
 * @returns {string | undefined}
 */
export function readArtifactReviewTargetsInput(component) {
  const raw = /** @type {{ metadata?: { cinatra?: { artifactReview?: { targetsInput?: unknown } } } } | null | undefined} */ (component)
    ?.metadata?.cinatra?.artifactReview?.targetsInput;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

/**
 * OAS-RUNTIME-013 (cinatra#4150): a review step marked for artifact review
 * (metadata.cinatra.artifactReview.targetsInput) must be an InputMessageNode
 * listed directly in the root flow, and its named targets input must be one the
 * run can supply. The traces:
 *   - The compiler sets the marker (artifactReviewTargetsInput) only in its
 *     InputMessageNode branch, over the steps it builds from the root flow's
 *     `nodes` (packages/agents/src/oas-compiler.ts); a marked node anywhere else
 *     never becomes a review step.
 *   - The run reads the targets from two places, in this order
 *     (resolveDeclaredReviewTargets, src/lib/artifacts/artifact-review-target.ts):
 *     the step's pause payload, then the run's start parameters. The pause
 *     payload carries the step's declared inputs only when it sets
 *     surfaceGateInputs: true (the compiler's surfaceGateInputKeys, cinatra#4457);
 *     the start parameters carry a start input, a name that both the root flow
 *     and its StartNode declare (as OAS-RUNTIME-004/005 read it).
 * Limits: this rule does not prove that a value actually arrives. A surfaced
 * input that nothing feeds, a producer that runs after the step, or a step the
 * run never reaches is not judged here (cinatra#4897).
 * @param {Record<string, unknown>} document
 * @returns {import("./agent-flow.mjs").FlowFinding[]}
 */
export function reviewTargetFindings(document) {
  /** @type {import("./agent-flow.mjs").FlowFinding[]} */
  const findings = [];
  const components = isPlainObject(document.$referenced_components) ? document.$referenced_components : {};
  /** @type {Set<unknown>} */
  const rootSteps = new Set();
  for (const entry of Array.isArray(document.nodes) ? document.nodes : []) {
    const key = resolveComponentRef(entry);
    if (key !== null) rootSteps.add(components[key]);
  }
  const startNode = components[resolveComponentRef(document.start_node) ?? "start"];
  const flowTitles = titlesOf(document.inputs);
  const startInputs = new Set(titlesOf(isPlainObject(startNode) ? startNode.inputs : undefined).filter((title) => flowTitles.includes(title)));
  walkFlowComponents(document, (node, path) => {
    const target = readArtifactReviewTargetsInput(node);
    if (target === undefined) return;
    /** @type {string | null} */
    let why = null;
    if (node.component_type !== "InputMessageNode" || !rootSteps.has(node)) {
      why = "it is not an InputMessageNode listed in the root flow's nodes, so the compiler never makes it a review step";
    } else if (!startInputs.has(target)) {
      const { cinatra } = /** @type {{ cinatra: Record<string, unknown> }} */ (node.metadata);
      if (cinatra.surfaceGateInputs !== true) {
        why = `"${target}" is not a start input of the root flow and the step does not set metadata.cinatra.surfaceGateInputs: true`;
      } else if (!titlesOf(node.inputs).includes(target)) {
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
