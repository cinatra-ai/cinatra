import { describe, it, expect } from "vitest";
import path from "node:path";

import { forEachRunStep, isModelBridgeApiNode } from "../validate-oas-runtime-invariants";
import { forEachPinnedAgentFlow } from "../../../../scripts/audit/outward-tool-publishing-step-gate.mjs";

/**
 * HARD INVARIANT regression test.
 *
 * SURVIVING invariant (universal): an OAS never carries a `skillIds` /
 * `skill_ids` field. Skills are resolved by the skills layer, never named in
 * `oas.json`.
 *
 * REVERSED invariant (cinatra#2090, epic #2086 S3): this file used to also
 * require the four creation agents to keep a THIN OAS, because their
 * methodology had been lifted into per-agent catalog skills that shipped
 * INSIDE the agent extension. The separation rule reverses that direction by
 * ratified decision: a non-skill extension must not ship a skill bundle at
 * all, and an agent's own self-instruction is configuration, not a shareable
 * skill — so it belongs in the agent's OAS prompt. The scoped check below is
 * inverted accordingly: those four agents must now carry their methodology
 * INLINE, so a regression that pushes it back into a bundled SKILL.md fails
 * here (and, independently, at the skill-packaging gate's
 * SKILL.md-in-a-non-skill-package ban).
 */

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SYSTEM_USER_THRESHOLD = 400; // chars — a thin dispatcher fits; a methodology body does not.

/** The vendor of the four creation agents; another vendor's agent of the same short name is none of them. */
const VENDOR = "@cinatra-ai";

/**
 * The 4 creation agents whose methodology cinatra#2090 folded OUT of a bundled
 * skill and INTO their own OAS prompt configuration. Each must carry a
 * methodology-sized `system` body; a thin OAS here means the methodology went
 * back into a bundle (the exact regression S3 removed).
 *
 * The `no-skillIds anywhere` check applies to EVERY OAS — no scoping —
 * because that rule is universal.
 */
const CREATION_AGENTS_WITH_INLINE_METHODOLOGY = new Set([
  `${VENDOR}/security-reviewer-agent`,
  `${VENDOR}/code-reviewer-agent`,
  `${VENDOR}/planner-agent`,
  `${VENDOR}/author-agent`,
]);

type OasEntry = { packageName: string; oas: Record<string, unknown> };

/** Every pinned agent's flow, read at its pinned commit by the shared reader. */
function walkOasFiles(): OasEntry[] {
  const out: OasEntry[] = [];
  forEachPinnedAgentFlow(REPO_ROOT, (packageName: string, oas: Record<string, unknown>) => {
    out.push({ packageName, oas });
  });
  return out;
}

/** Where a flow has a `skillIds` / `skill_ids` FIELD, at any depth; a text that names the word is none. */
function skillFieldPaths(value: unknown, at = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => skillFieldPaths(v, `${at}[${i}]`));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, v]) => [
    ...(key === "skillIds" || key === "skill_ids" ? [`${at}.${key}`] : []),
    ...skillFieldPaths(v, `${at}.${key}`),
  ]);
}

const METHODOLOGY_KEYS = new Set(["system", "user", "prompt_template", "prompttemplate", "instructions"]);

/**
 * The methodology-sized prompts of a flow: the prompt fields (by key, any case)
 * of the request of each model step the run reads. A text that is only
 * `{{ ... }}` placeholders carries no methodology.
 */
function inlineMethodology(oas: Record<string, unknown>): string[] {
  const found: string[] = [];
  forEachRunStep(oas, ({ node, path: at }) => {
    if (!isModelBridgeApiNode(node)) return;
    for (const [key, text] of Object.entries((node.data ?? {}) as Record<string, unknown>)) {
      if (!METHODOLOGY_KEYS.has(key.toLowerCase()) || typeof text !== "string") continue;
      const isJinjaOnly = text.replace(/\{\{[\s\S]*?\}\}/g, "").trim().length === 0;
      if (text.length > SYSTEM_USER_THRESHOLD && !isJinjaOnly) found.push(`${at}.data.${key}`);
    }
  });
  return found;
}

describe("OAS skill-free invariant", () => {
  // BROAD no-skillIds scan — applies to every OAS, without exception.
  // Skills are resolved only via the catalog/skills layer (nothing in oas.json), enforced universally.
  const broadOasFiles = walkOasFiles();

  it("BROAD no-skillIds scan: walks non-zero OAS files (sanity)", () => {
    expect(broadOasFiles.length).toBeGreaterThan(0);
  });

  for (const { packageName, oas } of broadOasFiles) {
    it(`${packageName}: no skillIds / skill_ids field anywhere in OAS`, () => {
      expect(skillFieldPaths(oas)).toEqual([]);
    });
  }

  it("BROAD no-skillIds scan: refuses the field at any depth", () => {
    const step = (data: unknown) => ({ $referenced_components: { ask: { component_type: "ApiNode", id: "ask", data } } });
    expect(skillFieldPaths(step({ skillIds: [] }))).toEqual(["$.$referenced_components.ask.data.skillIds"]);
    expect(skillFieldPaths(step({ steps: [{ skill_ids: ["made-up"] }] }))).toEqual([
      "$.$referenced_components.ask.data.steps[0].skill_ids",
    ]);
  });

  it("BROAD no-skillIds scan: accepts the word as a value", () => {
    expect(skillFieldPaths({ inputs: [{ title: "topic", type: "string", description: "skillIds", examples: ["skill_ids"] }] })).toEqual([]);
  });

  // SCOPED inline-methodology check (cinatra#2090) — applies only to the 4
  // creation agents whose bundled methodology skill was folded into their OAS.
  const creationOasFiles = broadOasFiles.filter((e) =>
    CREATION_AGENTS_WITH_INLINE_METHODOLOGY.has(e.packageName),
  );

  it("SCOPED inline-methodology scan: all 4 creation agents are present", () => {
    expect(creationOasFiles.length).toBe(CREATION_AGENTS_WITH_INLINE_METHODOLOGY.size);
  });

  it("SCOPED inline-methodology scan: whitelist anti-creep — at most 8 creation agents", () => {
    expect(CREATION_AGENTS_WITH_INLINE_METHODOLOGY.size).toBeLessThanOrEqual(8);
  });

  for (const { packageName, oas } of creationOasFiles) {
    it(`${packageName}: carries its methodology INLINE in OAS (> ${SYSTEM_USER_THRESHOLD} chars) — not in a bundled skill`, () => {
      expect(
        inlineMethodology(oas),
        `OAS inline-methodology invariant: ${packageName} has NO model step with a prompt > ` +
          `${SYSTEM_USER_THRESHOLD} chars. Since cinatra#2090 an agent's own ` +
          `self-instruction lives in its OAS prompt, not in a bundled SKILL.md — a thin ` +
          `OAS here means the methodology moved back into a skill bundle.`,
      ).not.toEqual([]);
    });
  }

  const LONG = "made-up method ".repeat(40);
  const flowWith = (step: Record<string, unknown>) => ({
    component_type: "Flow",
    metadata: { instructions: LONG },
    $referenced_components: {
      both: {
        component_type: "ParallelFlowNode",
        id: "both",
        subflows: [{ component_type: "Flow", $referenced_components: { ask: { component_type: "ApiNode", id: "ask", ...step } } }],
      },
    },
  });
  const BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge";

  it("SCOPED inline-methodology scan: a long text outside a model step's prompt is not a methodology", () => {
    expect(inlineMethodology(flowWith({ url: BRIDGE, data: { system: "thin" } }))).toEqual([]);
    expect(inlineMethodology(flowWith({ url: "{{CINATRA_BASE_URL}}/api/made-up", data: { system: LONG } }))).toEqual([]);
  });

  it("SCOPED inline-methodology scan: finds the prompt of a model step in an inline subflow", () => {
    expect(inlineMethodology(flowWith({ url: BRIDGE, data: { system: LONG } }))).toEqual([
      "$.$referenced_components.both.subflows[0].$referenced_components.ask.data.system",
    ]);
  });
});
