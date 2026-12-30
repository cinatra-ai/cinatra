// The rules OAS-RUNTIME-006, 007 and 015 on made-up flows (cinatra#7021),
// each with the complete findings an author reads.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { scanOasForRuntimeInvariantFindings } from "../validate-oas-runtime-invariants";

type Json = Record<string, unknown>;

const BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const model = (more: Json = {}) => ({ component_type: "ApiNode", id: "plum", url: BRIDGE, data: {}, ...more });
const flow = (steps: Json, cinatra?: Json, more: Json = {}) => ({
  component_type: "Flow",
  id: "made-up-flow",
  $referenced_components: steps,
  ...(cinatra ? { metadata: { cinatra } } : {}),
  ...more,
});
const tools = (value: unknown) => ({ metadata: { cinatra: { tools: value } } });
const at = (...keys: string[]) => ["$", ...keys.map((key) => `$referenced_components.${key}`)].join(".");

const LLM = { llm: { preferredProvider: "made-up" } };
const BOXES = { toolboxes: ["web_search"] };

const says = (code: string, location: string, message: string) => ({ code, severity: "blocker", message, location, source: "deterministic" });
const noModel = (id: string, path: string) =>
  says(
    "OAS-RUNTIME-006",
    path,
    `ApiNode "${id}" at ${path} targets /api/llm-bridge and the agent declares top-level metadata.cinatra.llm, but the ApiNode does not carry data.cinatra_llm in source. WayFlow loads source OAS directly; the compile-time injectCinatraLlmIntoApiNodes pass only runs during agent_source_compile/publish and never reaches the runtime body. Add data.cinatra_llm: { preferredProvider, preferredModel, capabilityRequired? } to the ApiNode's data block matching the top-level metadata.cinatra.llm declaration. See packages/agents/src/__tests__/source-oas-cinatra-llm-injection.test.ts for the contract.`,
  );
const noBoxes = (id: string, path: string) =>
  says(
    "OAS-RUNTIME-007",
    path,
    `ApiNode "${id}" at ${path} targets /api/llm-bridge and the agent declares top-level metadata.cinatra.toolboxes, but the ApiNode does not carry data.toolbox_ids in source. WayFlow loads source OAS directly; the compile-time propagateToolboxesIntoApiNodes pass only runs during agent_source_compile/publish and never reaches the runtime body. Without source-side data.toolbox_ids, the bridge defaults to ["cinatra-mcp"] and your declared toolbox restriction is silently lost. Add data.toolbox_ids: [...] to the ApiNode's data block matching the top-level metadata.cinatra.toolboxes declaration.`,
  );
const badTools = (id: string, path: string, reason: string) =>
  says(
    "OAS-RUNTIME-015",
    path,
    `ApiNode "${id}" at ${path} targets /api/llm-bridge and its metadata.cinatra.tools declaration is not accepted: ${reason}. The form is metadata.cinatra.tools: a list of distinct lower-case tool names of the application.`,
  );
const misplacedTools = (id: string, path: string) =>
  says(
    "OAS-RUNTIME-015",
    path,
    `Node "${id}" at ${path} carries metadata.cinatra.tools; the key is read on model-bridge steps only (an ApiNode whose url targets /api/llm-bridge). Declare the tools on the model-bridge step that uses them.`,
  );
const sharedId = (id: string, paths: string[]) =>
  says(
    "OAS-RUNTIME-015",
    paths[0]!,
    `Model-bridge steps share the id "${id}" (${paths.join(", ")}) and at least one of them declares metadata.cinatra.tools. A step's declaration is read by its id, so each model-bridge step that declares tools carries an id of its own.`,
  );

/** An object without the usual prototype, which the rules do not read as an object. */
const bare = (values: Json): Json => Object.assign(Object.create(null), values);
/** A flow with one such step in an inner flow of each kind, and the whole path of each step. */
const inEachKind = (step: Json, cinatra?: Json) =>
  flow(
    {
      a: { component_type: "FlowNode", id: "a", subflow: flow({ x: { ...step, id: "one" } }) },
      b: { component_type: "ParallelFlowNode", id: "b", subflows: [flow({}), flow({ y: { ...step, id: "two" } })] },
      c: { component_type: "PluginCatchExceptionNode", id: "c", flow: flow({ z: { ...step, id: "three" } }) },
    },
    cinatra,
  );
const IN_EACH_KIND: Array<[string, string]> = [
  ["one", "$.$referenced_components.a.subflow.$referenced_components.x"],
  ["two", "$.$referenced_components.b.subflows[1].$referenced_components.y"],
  ["three", "$.$referenced_components.c.flow.$referenced_components.z"],
];

const CASES: Array<[string, Json, unknown[]]> = [
  // 006
  ["one model step without its model", flow({ a: model() }, LLM), [noModel("plum", at("a"))]],
  ["a model step without data", flow({ a: model({ data: undefined }) }, LLM), [noModel("plum", at("a"))]],
  ["a model written as a text", flow({ a: model({ data: { cinatra_llm: "made-up" } }) }, LLM), [noModel("plum", at("a"))]],
  ["each model step without its model, one in an inner flow too", flow({ a: model(), b: { component_type: "FlowNode", id: "b", subflow: flow({ c: model({ id: "fig" }) }) } }, LLM), [noModel("plum", at("a")), noModel("fig", `${at("b")}.subflow.$referenced_components.c`)]],
  ["the name of a step that has no id", flow({ a: model({ id: undefined, name: "Quince" }), b: model({ id: undefined }) }, LLM), [noModel("Quince", at("a")), noModel("<unknown>", at("b"))]],
  ["a model step without its model in each kind of inner flow", inEachKind(model(), LLM), IN_EACH_KIND.map(([id, path]) => noModel(id, path))],
  ["a model in an object without the usual prototype", flow({ a: model({ data: { cinatra_llm: bare({}) } }) }, LLM), [noModel("plum", at("a"))]],
  ["nothing when the agent names its model in an object without the usual prototype", flow({ a: model() }, { llm: bare({}) }), []],
  ["nothing when the model step has its model", flow({ a: model({ data: { cinatra_llm: {} } }) }, LLM), []],
  ["nothing when the agent names no model", flow({ a: model() }), []],
  ["nothing about the model of a step that calls something else", flow({ a: model({ url: "{{CINATRA_BASE_URL}}/api/plum" }) }, { ...LLM, ...BOXES }), []],
  ["nothing about the model of a step of another kind at the same address", flow({ a: model({ component_type: "ToolNode" }) }, { ...LLM, ...BOXES }), []],
  // 007
  ["one model step that lacks its toolboxes", flow({ a: model() }, BOXES), [noBoxes("plum", at("a"))]],
  ["a model step without its toolboxes and without data", flow({ a: model({ data: undefined }) }, BOXES), [noBoxes("plum", at("a"))]],
  ["a toolbox written as a text", flow({ a: model({ data: { toolbox_ids: "web_search" } }) }, BOXES), [noBoxes("plum", at("a"))]],
  ["a model step that lacks its toolboxes in each kind of inner flow", inEachKind(model(), BOXES), IN_EACH_KIND.map(([id, path]) => noBoxes(id, path))],
  ["toolboxes in data without the usual prototype", flow({ a: model({ data: bare({ toolbox_ids: [] }) }) }, BOXES), [noBoxes("plum", at("a"))]],
  ["the model before the toolboxes when both are missing", flow({ a: model() }, { ...LLM, ...BOXES }), [noModel("plum", at("a")), noBoxes("plum", at("a"))]],
  ["nothing when the model step has a list of toolboxes, an empty one too", flow({ a: model({ data: { toolbox_ids: [] } }) }, BOXES), []],
  ["nothing when the agent names no toolbox", flow({ a: model() }, { toolboxes: [] }), []],
  ["nothing when a toolbox of the agent is no text", flow({ a: model() }, { toolboxes: ["web_search", 1] }), []],
  // 015
  ["tools that are no list", flow({ a: model(tools("web_search")) }), [badTools("plum", at("a"), "the value is not a list")]],
  ["a tool that is no text", flow({ a: model(tools([1])) }), [badTools("plum", at("a"), "an entry is not a text value")]],
  ["a tool that is blank", flow({ a: model(tools([" "])) }), [badTools("plum", at("a"), "an entry is empty or blank")]],
  ["a tool with a blank in it", flow({ a: model(tools(["web search"])) }), [badTools("plum", at("a"), 'the entry "web search" contains whitespace')]],
  ["a tool in upper case", flow({ a: model(tools(["Web"])) }), [badTools("plum", at("a"), 'the entry "Web" contains upper-case letters')]],
  ["a tool that stands twice", flow({ a: model(tools(["web", "web"])) }), [badTools("plum", at("a"), 'the entry "web" is written more than once')]],
  ["nothing about a list of tools that is right, an empty one too", flow({ a: model(tools(["web", "seed"])), b: model({ id: "fig", ...tools([]) }) }), []],
  ["tools on a step that calls no model", flow({ a: { component_type: "ToolNode", id: "kiwi", ...tools(["web"]) } }), [misplacedTools("kiwi", at("a"))]],
  [
    "tools on a step in each kind of inner flow",
    inEachKind({ component_type: "ToolNode", ...tools([]) }),
    IN_EACH_KIND.map(([id, path]) => misplacedTools(id, path)),
  ],
  [
    "tools on each kind of inner flow itself",
    flow({
      a: { component_type: "FlowNode", id: "a", subflow: flow({}, { tools: [] }, { id: "one" }) },
      b: { component_type: "ParallelFlowNode", id: "b", subflows: [flow({}), flow({}, { tools: [] }, { id: "two" })] },
      c: { component_type: "PluginCatchExceptionNode", id: "c", flow: flow({}, { tools: [] }, { id: "three" }) },
    }),
    [misplacedTools("one", `${at("a")}.subflow`), misplacedTools("two", `${at("b")}.subflows[1]`), misplacedTools("three", `${at("c")}.flow`)],
  ],
  ["a wrong list of tools on a model step in each kind of inner flow", inEachKind(model(tools("web"))), IN_EACH_KIND.map(([id, path]) => badTools(id, path, "the value is not a list"))],
  ["nothing about tools in an object without the usual prototype", flow({ a: { component_type: "ToolNode", id: "kiwi", metadata: { cinatra: bare({ tools: ["web"] }) } } }), []],
  ["nothing about tools on the flow itself", flow({ a: model() }, { tools: ["web"] }), []],
  ["two model steps with one id when one names its tools", flow({ a: model(), b: model(tools(["web"])) }), [sharedId("plum", [at("a"), at("b")])]],
  ["nothing about two model steps with one id when none names tools", flow({ a: model(), b: model() }), []],
];

const RULES = ["OAS-RUNTIME-006", "OAS-RUNTIME-007", "OAS-RUNTIME-015"];

describe("the runtime rules OAS-RUNTIME-006, 007 and 015", () => {
  // The code moved; each case passes before the move too.
  // red-first-pin: finds one model step without its model
  // red-first-pin: finds a model step without data
  // red-first-pin: finds a model written as a text
  // red-first-pin: finds each model step without its model, one in an inner flow too
  // red-first-pin: finds the name of a step that has no id
  // red-first-pin: finds a model step without its model in each kind of inner flow
  // red-first-pin: finds a model in an object without the usual prototype
  // red-first-pin: finds nothing when the agent names its model in an object without the usual prototype
  // red-first-pin: finds nothing when the model step has its model
  // red-first-pin: finds nothing when the agent names no model
  // red-first-pin: finds nothing about the model of a step that calls something else
  // red-first-pin: finds nothing about the model of a step of another kind at the same address
  // red-first-pin: finds one model step that lacks its toolboxes
  // red-first-pin: finds a model step without its toolboxes and without data
  // red-first-pin: finds a toolbox written as a text
  // red-first-pin: finds a model step that lacks its toolboxes in each kind of inner flow
  // red-first-pin: finds toolboxes in data without the usual prototype
  // red-first-pin: finds the model before the toolboxes when both are missing
  // red-first-pin: finds nothing when the model step has a list of toolboxes, an empty one too
  // red-first-pin: finds nothing when the agent names no toolbox
  // red-first-pin: finds nothing when a toolbox of the agent is no text
  // red-first-pin: finds tools that are no list
  // red-first-pin: finds a tool that is no text
  // red-first-pin: finds a tool that is blank
  // red-first-pin: finds a tool with a blank in it
  // red-first-pin: finds a tool in upper case
  // red-first-pin: finds a tool that stands twice
  // red-first-pin: finds nothing about a list of tools that is right, an empty one too
  // red-first-pin: finds tools on a step that calls no model
  // red-first-pin: finds tools on a step in each kind of inner flow
  // red-first-pin: finds tools on each kind of inner flow itself
  // red-first-pin: finds a wrong list of tools on a model step in each kind of inner flow
  // red-first-pin: finds nothing about tools in an object without the usual prototype
  // red-first-pin: finds nothing about tools on the flow itself
  // red-first-pin: finds two model steps with one id when one names its tools
  // red-first-pin: finds nothing about two model steps with one id when none names tools
  it.each(CASES)("finds %s", (_name, document, expected) => {
    expect(scanOasForRuntimeInvariantFindings(document).filter((finding) => RULES.includes(finding.code))).toStrictEqual(expected);
  });

  it("reads each case with the functions of the check package", async () => {
    const file = "agent-flow-model-steps.mjs";
    expect(existsSync(new URL(`../../../extensions/check/src/${file}`, import.meta.url)), `${file} stands in the check package`).toBe(true);
    const rules = await import("../../../extensions/check/src/agent-flow-model-steps.mjs");
    for (const [name, document, expected] of CASES) {
      const findings = [
        ...rules.scanForCinatraLlmInSource(document),
        ...rules.scanForToolboxIdsInSource(document),
        ...rules.scanForStepToolDeclarations(document),
      ];
      expect(findings, name).toStrictEqual(expected);
    }
  });
});
