// cinatra#7022: the shared check compares `cinatra.llmRequirements` with the flow.
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const PDF = { preferredProvider: "gemini", capabilityRequired: "media_input" };
const TOOLS = { capabilityRequired: "function_tools" };
// One need only at the root, another only at a model step of a subflow.
const step = (cinatra_llm, url = "{{CINATRA_BASE_URL}}/api/llm-bridge") => ({ component_type: "ApiNode", url, data: { cinatra_llm } });
const FLOW = {
  component_type: "Flow",
  metadata: { cinatra: { llm: { ...PDF, preferredModel: "some-model" } } },
  nodes: [{ $component_ref: "sub" }],
  $referenced_components: {
    sub: { component_type: "Flow", nodes: [{ $component_ref: "ask" }], $referenced_components: { ask: step(TOOLS) } },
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

  it("reads no block of a schema example or of a step that calls something else", () => {
    const block = { preferredProvider: "example-provider" };
    const flow = {
      component_type: "Flow",
      outputs: [{ title: "flow", examples: [{ metadata: { cinatra: { llm: block } }, data: { cinatra_llm: block } }] }],
      $referenced_components: { other: step(block, "{{CINATRA_BASE_URL}}/api/other") },
    };
    expect(rules(undefined, flow)).toEqual([]);
  });

  const flowOf = (components) => ({ component_type: "Flow", $referenced_components: components });
  const deep = (levels) => (levels === 0 ? flowOf({ ask: step(TOOLS) }) : flowOf({ sub: deep(levels - 1) }));

  it.each([
    ["a query", flowOf({ ask: step(TOOLS, "{{CINATRA_BASE_URL}}/api/llm-bridge?x=1") })],
    ["a trailing slash", flowOf({ ask: step(TOOLS, "/api/llm-bridge/") })],
    ["a fragment", flowOf({ ask: step(TOOLS, "/api/llm-bridge#a") })],
    ["an inline subflow", flowOf({ sub: { component_type: "FlowNode", subflow: flowOf({ ask: step(TOOLS) }) } })],
    ["an inline parallel subflow", flowOf({ fan: { component_type: "ParallelFlowNode", subflows: [flowOf({}), flowOf({ ask: step(TOOLS) })] } })],
    ["the flow of a catch node", flowOf({ soft: { component_type: "PluginCatchExceptionNode", flow: flowOf({ ask: step(TOOLS) }) } })],
    ["the 17th level", deep(17)],
    ["the 60th level", deep(60)],
    ["data written as a JSON text", flowOf({ ask: { ...step(TOOLS), data: JSON.stringify({ cinatra_llm: TOOLS }) } })],
  ])("reads a model step with %s", (_, flow) => {
    expect(rules([TOOLS], flow)).toEqual([]);
    expect(rules(undefined, flow)).toEqual(["manifest.agent-llm-requirements-missing"]);
  });

  it("asks for no entry when a model step has no data", () => {
    expect(rules(undefined, flowOf({ ask: { ...step(TOOLS), data: undefined } }))).toEqual([]);
  });

  it("reads no step whose address only begins like the model bridge", () => {
    expect(rules(undefined, flowOf({ ask: step(TOOLS, "/api/llm-bridge/status") }))).toEqual([]);
  });

  const AT = "$.$referenced_components.ask.data";
  it.each([
    ["an unknown capability", { ask: step({ capabilityRequired: "other" }) }, `${AT}.cinatra_llm.capabilityRequired`],
    ["a provider that is no text", { ask: step({ preferredProvider: 7 }) }, `${AT}.cinatra_llm.preferredProvider`],
    ["a provider that a template fills in", { ask: step({ preferredProvider: "{{ provider }}" }) }, `${AT}.cinatra_llm.preferredProvider`],
    ["settings that are no object", { ask: step("function_tools") }, `${AT}.cinatra_llm`],
    ["data that is a list", { ask: { ...step(TOOLS), data: [{ cinatra_llm: TOOLS }] } }, AT],
    ["data that is no JSON", { ask: { ...step(TOOLS), data: '{ "cinatra_llm": {{ need }} }' } }, AT],
  ])("says where a need cannot be read: %s", (_, components, place) => {
    const found = findings(undefined, flowOf(components));
    expect(found.map((f) => [f.rule, f.file, f.severity])).toEqual([["manifest.agent-llm-requirements-unreadable-flow", "cinatra/oas.json", "advisory"]]);
    expect(found[0].detail).toContain(place);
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
