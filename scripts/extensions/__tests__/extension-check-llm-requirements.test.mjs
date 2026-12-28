// cinatra#7022: the shared check compares `cinatra.llmRequirements` with the flow.
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const PDF = { preferredProvider: "gemini", capabilityRequired: "media_input" };
const TOOLS = { capabilityRequired: "function_tools" };
// Root block, a step of a subflow with another block, and a step that repeats the root block.
const FLOW = {
  component_type: "Flow",
  metadata: { cinatra: { llm: { ...PDF, preferredModel: "some-model" } } },
  nodes: [{ component_type: "ApiNode", data: { cinatra_llm: PDF } }],
  $referenced_components: {
    sub: { component_type: "Flow", nodes: [{ component_type: "ApiNode", data: { cinatra_llm: TOOLS } }] },
  },
};
const NEED = [TOOLS, PDF];

function findings(llmRequirements, flow = FLOW, kind = "agent") {
  const cinatra = { apiVersion: "cinatra.ai/v1", kind, ...(llmRequirements === undefined ? {} : { llmRequirements }) };
  const pkg = { name: "@fixtures/pdf-agent", version: "0.1.0", files: ["cinatra"], cinatra };
  const files = [
    { path: "package.json", bytes: Buffer.from(JSON.stringify(pkg)) },
    { path: "cinatra/oas.json", bytes: Buffer.from(JSON.stringify(flow)) },
  ];
  return checkExtensionFiles(files).findings.filter((f) => f.rule.startsWith("manifest.agent-llm-requirements"));
}
const rules = (...args) => findings(...args).map((f) => f.rule);

describe("cinatra.llmRequirements in the shared check (cinatra#7022)", () => {
  it("is silent on one item per different block, sorted, without the model", () => {
    expect(rules(NEED)).toEqual([]);
  });

  it("warns about a missing entry and says what to write", () => {
    const [finding] = findings(undefined);
    expect(finding.rule).toBe("manifest.agent-llm-requirements-missing");
    expect(finding.severity).toBe("advisory");
    expect(finding.detail).toContain(`"llmRequirements": ${JSON.stringify(NEED)}`);
  });

  it.each([
    ["a block left out", [PDF]],
    ["another order", [PDF, TOOLS]],
    ["a doubled item", [TOOLS, PDF, PDF]],
  ])("warns about %s", (_, written) => {
    expect(rules(written)).toEqual(["manifest.agent-llm-requirements-differs"]);
  });

  it.each([
    ["no list", PDF],
    ["an empty list", []],
    ["an item without a key", [{}]],
    ["another key", [{ ...PDF, preferredModel: "some-model" }]],
    ["an unknown capability", [{ capabilityRequired: "other" }]],
    ["an empty provider", [{ preferredProvider: "" }]],
  ])("warns about %s as badly formed", (_, written) => {
    expect(rules(written)).toEqual(["manifest.agent-llm-requirements-malformed"]);
  });

  it("asks for no entry when the flow declares no need, and names a surplus one", () => {
    const bare = { component_type: "Flow", metadata: { cinatra: { llm: { preferredModel: "some-model" } } } };
    expect(rules(undefined, bare)).toEqual([]);
    expect(findings([PDF], bare)[0].detail).toContain('leave "llmRequirements" out');
  });

  it("reads agent packages only", () => {
    expect(rules(undefined, FLOW, "skill")).toEqual([]);
  });
});
