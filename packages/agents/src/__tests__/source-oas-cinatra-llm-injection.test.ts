/**
 * Hermetic gate for runtime-correctness of `data.cinatra_llm`
 * across all authored cinatra agent OAS files.
 *
 * Why this exists:
 *   WayFlow's loader reads `agents/<vendor>/<packageName>/cinatra/oas.json`
 *   directly. The compile-time `injectCinatraLlmIntoApiNodes` only runs during
 *   `agent_source_compile` / `agent_source_publish` — never at WayFlow load
 *   time. Source-as-runtime means runtime-required fields MUST live in source.
 *
 * Rule:
 *   For the `cinatra/oas.json` of every pinned agent whose
 *   top-level `metadata.cinatra.llm` is set, every model step (an `ApiNode`
 *   that targets `/api/llm-bridge`) MUST carry `data.cinatra_llm` matching the
 *   top-level declaration. The steps are the ones the run reads
 *   (`forEachRunStep`): nested flows and a parallel node's inline subflows
 *   included, a node's payload not.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/source-oas-cinatra-llm-injection.test.ts
 */
import * as path from "node:path";

import { describe, it, expect } from "vitest";

import { forEachRunStep, isModelBridgeApiNode } from "../validate-oas-runtime-invariants";
import { forEachPinnedAgentFlow } from "../../../../scripts/audit/outward-tool-publishing-step-gate.mjs";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

type CinatraLlm = {
  preferredProvider?: string;
  preferredModel?: string;
  capabilityRequired?: string;
};

type AgentRow = {
  packageName: string;
  oas: Record<string, unknown>;
  topLevelLlm: CinatraLlm;
};

function listAgents(): AgentRow[] {
  const rows: AgentRow[] = [];
  forEachPinnedAgentFlow(REPO_ROOT, (packageName: string, oas: Record<string, unknown>) => {
    const md = ((oas.metadata as Record<string, unknown>) ?? {}).cinatra as
      | Record<string, unknown>
      | undefined;
    const llm = md?.llm as CinatraLlm | undefined;
    if (llm && typeof llm === "object") {
      rows.push({ packageName, oas, topLevelLlm: llm });
    }
  });
  return rows;
}

/** What is wrong with the model statements of one flow, one line each; empty when nothing is. */
function llmStatementFaults(oas: Record<string, unknown>, topLevelLlm: CinatraLlm): string[] {
  const faults: string[] = [];
  let bridges = 0;
  forEachRunStep(oas, ({ node, path: at }) => {
    if (!isModelBridgeApiNode(node)) return;
    bridges += 1;
    const nodeLlm = (node.data as { cinatra_llm?: CinatraLlm } | undefined)?.cinatra_llm;
    if (nodeLlm === undefined || nodeLlm === null) {
      faults.push(
        `${at} is missing data.cinatra_llm: WayFlow loads source, so cinatra_llm must live in source to reach the ` +
          `bridge (packages/agents/src/oas-compiler.ts injectCinatraLlmIntoApiNodes has the expected shape)`,
      );
      return;
    }
    // Each present field must match the top-level (per-node overrides are
    // allowed in principle but currently no agent uses them; if a future
    // agent does override, this comparison is the place to document the
    // exception).
    for (const field of ["preferredProvider", "preferredModel", "capabilityRequired"] as const) {
      if (topLevelLlm[field] !== undefined && nodeLlm[field] !== topLevelLlm[field]) {
        faults.push(`${at} ${field} is ${JSON.stringify(nodeLlm[field])}, the top level says ${JSON.stringify(topLevelLlm[field])}`);
      }
    }
  });
  if (bridges === 0) faults.push("declares metadata.cinatra.llm but has no /api/llm-bridge ApiNode (orphan declaration)");
  return faults;
}

describe("source OAS: cinatra_llm runtime correctness across all bridge-using agents", () => {
  const agents = listAgents();

  it("at least one agent declares metadata.cinatra.llm (sanity)", () => {
    expect(agents.length).toBeGreaterThan(0);
  });

  it.each(agents)(
    "$packageName: every /api/llm-bridge ApiNode carries data.cinatra_llm matching the top-level",
    ({ oas, topLevelLlm }) => {
      expect(llmStatementFaults(oas, topLevelLlm)).toEqual([]);
    },
  );

  describe("the comparison reads the steps the run reads", () => {
    const LLM: CinatraLlm = { preferredProvider: "made-up-provider", preferredModel: "made-up-model" };
    const modelStep = (id: string, llm: CinatraLlm) => ({
      component_type: "ApiNode",
      id,
      url: "{{CINATRA_BASE_URL}}/api/llm-bridge",
      data: { cinatra_llm: llm },
    });
    /** A flow with one right model step at the top and `inline` in a parallel node's inline subflow. */
    const flowWithInline = (inline: Record<string, unknown>) => ({
      component_type: "Flow",
      $referenced_components: {
        top: modelStep("top", LLM),
        both: {
          component_type: "ParallelFlowNode",
          id: "both",
          subflows: [{ component_type: "Flow", $referenced_components: { inner: inline } }],
        },
      },
    });

    it("refuses another model in a parallel node's inline subflow", () => {
      const faults = llmStatementFaults(flowWithInline(modelStep("inner", { ...LLM, preferredModel: "another-model" })), LLM);
      expect(faults).toEqual([
        '$.$referenced_components.both.subflows[0].$referenced_components.inner preferredModel is "another-model", the top level says "made-up-model"',
      ]);
    });

    it("accepts the same model there, and a payload that only looks like a model step", () => {
      const inner = modelStep("inner", LLM);
      const withPayload = { ...inner, data: { ...inner.data, example: modelStep("shown", { preferredModel: "another-model" }) } };
      expect(llmStatementFaults(flowWithInline(withPayload), LLM)).toEqual([]);
    });
  });
});
