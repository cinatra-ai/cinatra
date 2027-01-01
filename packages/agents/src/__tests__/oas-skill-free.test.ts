import { describe, it, expect } from "vitest";
import path from "node:path";

import { forEachPinnedAgentFlow } from "../../../../scripts/audit/outward-tool-publishing-step-gate.mjs";

/**
 * HARD INVARIANT regression test: an agent's flow (`cinatra/oas.json`) carries
 * no `skillIds` / `skill_ids` field, at any depth, a schema property of that
 * name included. The skills layer resolves an agent's skills; a flow that names
 * them would be ignored without a word, because the model bridge drops request
 * fields it does not know.
 *
 * The opposite direction, an agent package that ships a skill of its own
 * instead of its instructions, is refused by the skill packaging gate
 * (scripts/audit/skill-packaging-gate.mjs) and at install.
 */

const REPO_ROOT = path.resolve(__dirname, "../../../..");

/** Where a value has a `skillIds` / `skill_ids` FIELD; a text that holds the word is none. */
function skillFieldPaths(value: unknown, at = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => skillFieldPaths(v, `${at}[${i}]`));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, v]) => [
    ...(key === "skillIds" || key === "skill_ids" ? [`${at}.${key}`] : []),
    ...skillFieldPaths(v, `${at}.${key}`),
  ]);
}

describe("OAS skill-free invariant", () => {
  // Every pinned agent's flow, read at its pinned commit by the shared reader.
  const flows: Array<{ packageName: string; oas: unknown }> = [];
  forEachPinnedAgentFlow(REPO_ROOT, (packageName: string, oas: unknown) => {
    flows.push({ packageName, oas });
  });

  it("reads at least one flow (sanity)", () => {
    expect(flows.length).toBeGreaterThan(0);
  });

  it.each(flows)("$packageName: no skillIds / skill_ids field anywhere in the flow", ({ oas }) => {
    expect(skillFieldPaths(oas)).toEqual([]);
  });

  it("refuses the field at any depth", () => {
    const step = (data: unknown) => ({ $referenced_components: { ask: { component_type: "ApiNode", id: "ask", data } } });
    expect(skillFieldPaths(step({ skillIds: [] }))).toEqual(["$.$referenced_components.ask.data.skillIds"]);
    expect(skillFieldPaths(step({ steps: [{ skill_ids: ["made-up"] }] }))).toEqual([
      "$.$referenced_components.ask.data.steps[0].skill_ids",
    ]);
  });

  it("accepts the word as a value", () => {
    expect(skillFieldPaths({ inputs: [{ title: "topic", type: "string", description: "skillIds", examples: ["skill_ids"] }] })).toEqual([]);
  });
});
