// Regression tests for ci-validate-agents' agent-definition classifier
// (epic #1873 W6/W7). The agent-definition validator must recognize the
// THIRD agent form — an assistant-kind agent that declares via
// cinatra/config.json's `assistant` block instead of a cinatra/oas.json —
// and DEFER its validation to the assistant-declaration gate, WITHOUT opening
// a fail-open hole for a genuinely broken agent.

import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, expect } from "vitest";
import { classifyAgentDefinition, validateOasDefinition } from "../ci-validate-agents.mjs";
import { compileOasAgentJson, validateOasFlowStructural } from "../../packages/agents/src/oas-compiler";

const PKG = "@cinatra-ai/cinatra-assistant";

/** A well-formed assistant declaration (mirrors the real cinatra-assistant
 *  cinatra/config.json; matches the pinned validateAssistantConfig schema). */
const VALID_ASSISTANT = {
  formatVersion: 1,
  assistant: {
    abiVersion: 1,
    displayName: "Cinatra",
    preferredTag: "cinatra",
    persona: "You are the Cinatra AI assistant.",
    skillBundle: ["chat-assistant-core"],
    launch: { kind: "local" },
    delivery: { kind: "host-runtime" },
  },
};

describe("classifyAgentDefinition", () => {
  it("routes an OAS agent to the OAS validator", () => {
    expect(classifyAgentDefinition({ hasOas: true, hasLegacy: false, config: null, packageName: PKG }))
      .toEqual({ verdict: "oas" });
  });

  it("OAS wins even when a config.json is also present (no premature skip)", () => {
    expect(classifyAgentDefinition({ hasOas: true, hasLegacy: false, config: VALID_ASSISTANT, packageName: PKG }))
      .toEqual({ verdict: "oas" });
  });

  it("routes a legacy agent.json agent to the legacy validator", () => {
    // Title kept for the test counter. Since #4920 the old cinatra/agent.json is not read: it fails and names the file to move.
    expect(classifyAgentDefinition({ hasOas: false, hasLegacy: true, config: null, packageName: PKG })).toEqual({
      verdict: "old-layout",
      errors: ["move cinatra/agent.json to cinatra/oas.json: the product reads only cinatra/oas.json and does not load cinatra/agent.json"],
    });
  });

  it("SKIPS (defers) a valid config.json-declared assistant", () => {
    expect(classifyAgentDefinition({ hasOas: false, hasLegacy: false, config: VALID_ASSISTANT, packageName: PKG }))
      .toEqual({ verdict: "assistant" });
  });

  it("FAILS a config.json with a MALFORMED assistant block (fail-closed, no green-wash)", () => {
    const bad = { formatVersion: 1, assistant: { ...VALID_ASSISTANT.assistant, preferredTag: "Not A Token" } };
    const res = classifyAgentDefinition({ hasOas: false, hasLegacy: false, config: bad, packageName: PKG });
    expect(res.verdict).toBe("assistant-invalid");
    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.errors.join("\n")).toContain("preferredTag");
  });

  it("FAILS a config.json with NO assistant block (falls through to missing-definition)", () => {
    expect(classifyAgentDefinition({ hasOas: false, hasLegacy: false, config: { formatVersion: 1 }, packageName: PKG }))
      .toEqual({ verdict: "missing" });
  });

  it("FAILS a genuinely broken agent (no oas.json, no agent.json, no config.json)", () => {
    expect(classifyAgentDefinition({ hasOas: false, hasLegacy: false, config: null, packageName: PKG }))
      .toEqual({ verdict: "missing" });
  });
});

/** The smallest Flow that compiles: every key in it outside $referenced_components is one the compiler requires. */
const minimalFlow = () => ({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "made-up-agent",
  name: "Made-up agent",
  metadata: { cinatra: { type: "flow" } },
  inputs: [{ title: "topic", type: "string" }],
  outputs: [{ title: "topic", type: "string" }],
  start_node: { $component_ref: "start" },
  nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
  control_flow_connections: [
    {
      component_type: "ControlFlowEdge",
      name: "start_to_end",
      from_node: { $component_ref: "start" },
      to_node: { $component_ref: "end" },
    },
  ],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "Start", inputs: [{ title: "topic", type: "string" }] },
    end: { component_type: "EndNode", id: "end", name: "End", outputs: [{ title: "topic", type: "string" }] },
  },
});

/** The same Flow with every optional key the check reads, each holding a value the compiler's flow schema takes. */
const fullFlow = () => {
  const flow = minimalFlow();
  flow.metadata.cinatra.hitlScreens = ["made-up-screen"];
  for (const port of [...flow.inputs, ...flow.outputs]) {
    Object.assign(port, { format: "uri", description: "A made-up port.", cinatra: { artifact: {} } });
  }
  const edgeKeys = (id) => ({ id, description: "A made-up edge.", metadata: {} });
  Object.assign(flow.control_flow_connections[0], edgeKeys("made-up-control-edge"), { from_branch: null });
  flow.data_flow_connections = [
    {
      component_type: "DataFlowEdge",
      name: "topic_to_end",
      ...edgeKeys("made-up-data-edge"),
      source_node: { $component_ref: "start" },
      source_output: "topic",
      destination_node: { $component_ref: "end" },
      destination_input: "topic",
    },
  ];
  return flow;
};

/** Every key and array position of a document, as a path. */
function positionsOf(value, path = []) {
  if (value === null || typeof value !== "object") return [];
  return Object.keys(value).flatMap((key) => [[...path, key], ...positionsOf(value[key], [...path, key])]);
}

const REMOVE = Symbol("remove");

/** A copy of a made-up Flow with one position removed or replaced. */
function changedFlow(path, replacement, flow = minimalFlow) {
  const doc = flow();
  const parent = path.slice(0, -1).reduce((node, key) => node[key], doc);
  const key = path.at(-1);
  if (replacement !== REMOVE) parent[key] = replacement;
  else if (Array.isArray(parent)) parent.splice(Number(key), 1);
  else delete parent[key];
  return doc;
}

describe("validateOasDefinition", () => {
  // A document that fits the old formatVersion 1 schema in every field, so only the OAS Flow requirement refuses it (#4920).
  const OLD_SCHEMA_DOCUMENT = {
    formatVersion: 1,
    packageName: "@cinatra-ai/made-up-agent",
    packageVersion: "1.0.0",
    name: "Made-up agent",
    description: "A made-up agent.",
    executionMode: "deterministic",
    inputSchema: { type: "object", properties: {} },
    compiledPlan: [],
  };
  const NOT_A_FLOW = 'cinatra/oas.json must be an OAS Flow document (component_type "Flow" with an agentspec_version string)';

  it("refuses a non-Flow oas.json with formatVersion 1", () => {
    expect(validateOasDefinition(OLD_SCHEMA_DOCUMENT)).toEqual([NOT_A_FLOW]);
  });

  it("refuses a document that is not an object", () => {
    expect(validateOasDefinition(null)).toEqual([NOT_A_FLOW]);
  });

  it("accepts an OAS Flow document", () => {
    expect(validateOasDefinition(minimalFlow())).toEqual([]);
  });

  it.each(["orchestrator", "leaf", "node", "flow"])("accepts metadata.cinatra.type %s", (type) => {
    expect(validateOasDefinition({ ...minimalFlow(), metadata: { cinatra: { type } } })).toEqual([]);
  });

  it("refuses an agentspec_version the compiler does not accept", () => {
    expect(validateOasDefinition({ ...minimalFlow(), agentspec_version: "25.4.1" })).toEqual([
      'agentspec_version must be "26.1.0", the one version the compiler accepts (found "25.4.1")',
    ]);
  });

  it("refuses a Flow without the fields the compiler requires, naming each", () => {
    const bare = {
      agentspec_version: "26.1.0",
      component_type: "Flow",
      id: "made-up-agent",
      name: "Made-up agent",
      metadata: { cinatra: {} },
    };
    expect(validateOasDefinition(bare)).toEqual([
      'metadata.cinatra.type is required and must be one of "orchestrator", "leaf", "node", "flow"',
      "inputs is required and must be an array",
      "outputs is required and must be an array",
      "nodes is required and must be an array",
      "control_flow_connections is required and must be an array",
      'start_node is required and must be a component reference ({"$component_ref": "<id>"})',
      "$referenced_components is required and must be an object",
    ]);
  });

  it("names the entry of a list that the compiler refuses", () => {
    expect(validateOasDefinition(changedFlow(["inputs", "0", "type"], REMOVE))).toEqual([
      "inputs[0] must be an object with a string title and a string type",
    ]);
  });

  it.each([
    ["inputs.0.format", 7, "inputs[0].format must be a string when present"],
    ["inputs.0.description", null, "inputs[0].description must be a string when present"],
    ["outputs.0.cinatra", "made-up", "outputs[0].cinatra must be an object when present"],
    ["outputs.0.cinatra.artifact", [], "outputs[0].cinatra.artifact must be an object when present"],
    ["control_flow_connections.0.id", 7, "control_flow_connections[0].id must be a string when present"],
    ["control_flow_connections.0.description", null, "control_flow_connections[0].description must be a string when present"],
    ["control_flow_connections.0.metadata", [], "control_flow_connections[0].metadata must be an object when present"],
    ["control_flow_connections.0.from_branch", 7, "control_flow_connections[0].from_branch must be a string or null when present"],
    ["metadata.cinatra.hitlScreens", "made-up-screen", "metadata.cinatra.hitlScreens must be an array of strings when present"],
    ["metadata.cinatra.hitlScreens", [7], "metadata.cinatra.hitlScreens must be an array of strings when present"],
    ["data_flow_connections", null, "data_flow_connections must be an array when present"],
    [
      "data_flow_connections.0.source_output",
      7,
      "data_flow_connections[0] must be a DataFlowEdge with a string name, the references source_node and destination_node and the strings source_output and destination_input",
    ],
    ["data_flow_connections.0.metadata", "made-up", "data_flow_connections[0].metadata must be an object when present"],
  ])("refuses %s holding %j, naming it", (position, value, error) => {
    expect(validateOasDefinition(changedFlow(position.split("."), value, fullFlow))).toEqual([error]);
  });
});

/** Where the check and the compiler's flow schema disagree, over every one-position change of a made-up Flow. */
function differencesFrom(flow) {
  const differences = [];
  for (const path of positionsOf(flow())) {
    for (const replacement of [REMOVE, null, 7, "other", [], {}, [null]]) {
      const doc = changedFlow(path, replacement, flow);
      const compilerRefuses = validateOasFlowStructural(doc).length > 0;
      const checkRefuses = validateOasDefinition(doc).length > 0;
      if (compilerRefuses !== checkRefuses) {
        const change = replacement === REMOVE ? "removed" : JSON.stringify(replacement);
        differences.push(`${path.join(".")} ${change}: compiler refuses=${compilerRefuses}, check refuses=${checkRefuses}`);
      }
    }
  }
  return differences;
}

describe("validateOasDefinition against the compiler", () => {
  it("passes a document the compiler compiles", async () => {
    const flow = minimalFlow();
    expect(validateOasDefinition(flow)).toEqual([]);
    const compiled = await compileOasAgentJson({
      packageName: "@cinatra-ai/made-up-agent",
      oasSourcePath: "/nonexistent/cinatra/oas.json",
      oasSource: Buffer.from(JSON.stringify(flow)),
      registryPath: "/nonexistent/components.json",
    });
    expect(compiled.ok ? "compiled" : compiled.error).toBe("compiled");
  });

  // Fails when the compiler's flow schema requires something the check does not read, or the reverse.
  it("refuses exactly what the compiler's flow schema refuses, at every position of that document", () => {
    expect(validateOasFlowStructural(minimalFlow())).toEqual([]);
    expect(differencesFrom(minimalFlow)).toEqual([]);
  });

  it("refuses exactly what the compiler's flow schema refuses, at every position of a flow with every optional key", () => {
    expect(validateOasFlowStructural(fullFlow())).toEqual([]);
    expect(validateOasDefinition(fullFlow())).toEqual([]);
    expect(differencesFrom(fullFlow)).toEqual([]);
  });
});

describe("scripts/ci-validate-agents.mjs under plain node", () => {
  // The CI job installs nothing and uses no loader, so everything the script imports must load as it is.
  it("loads without a loader", () => {
    const script = pathToFileURL(fileURLToPath(new URL("../ci-validate-agents.mjs", import.meta.url))).href;
    expect(() =>
      execFileSync(process.execPath, ["--input-type=module", "--eval", `await import(${JSON.stringify(script)});`], {
        stdio: "pipe",
      }),
    ).not.toThrow();
  });
});
