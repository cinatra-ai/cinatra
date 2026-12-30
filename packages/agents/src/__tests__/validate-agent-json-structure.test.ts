// The build of a flow document as the authoring roads refuse it (cinatra#7021):
// the exact sentence for each fault, and none of them for a sound flow.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { validateOasAgentJson } from "../validate-agent-json";

type Json = Record<string, unknown>;

const ref = (id: string) => ({ $component_ref: id });

function flow(change: { root?: Json; cinatra?: Json; components?: Json } = {}): Json {
  return {
    component_type: "Flow",
    id: "made-up-flow",
    name: "made-up-flow",
    metadata: { cinatra: { ...change.cinatra } },
    nodes: [ref("start"), ref("end")],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start" },
      end: { component_type: "EndNode", id: "end", name: "end" },
      ...change.components,
    },
    ...change.root,
  };
}

const agentNode = (cinatra: Json) => ({ components: { step: { component_type: "AgentNode", id: "step", metadata: { cinatra } } } });
const END = { component_type: "EndNode", id: "second", name: "second" };
const START = { component_type: "StartNode", id: "second", name: "second" };

const STRUCTURE = /^(legacy field|AgentNode step\.|unresolved |duplicate node|flow must have)/;
const structureErrors = (document: Json) => validateOasAgentJson(document).filter((error) => STRUCTURE.test(error));

const AT = "not in local $referenced_components nor a known global id";
const CASES: Array<[string, Json, string[]]> = [
  ["a sound flow", flow(), []],
  ["an old field at the root", flow({ root: { componentType: "Flow" } }), ["legacy field componentType must not appear in cinatra/oas.json"]],
  [
    "an old field in the metadata",
    flow({ cinatra: { taskSpec: {} } }),
    ["legacy field metadata.cinatra.taskSpec must not appear in cinatra/oas.json (derived at compile time or moved to Agent.system_prompt)"],
  ],
  [
    "an unknown owner of the approval",
    flow(agentNode({ hitlOwnedBy: "parent" })),
    ['AgentNode step.metadata.cinatra.hitlOwnedBy must be "childAgent" or "self" (got "parent")'],
  ],
  [
    "a surface override without a child agent",
    flow(agentNode({ hitlOwnedBy: "self", a2uiSurfaceIdOverride: "card" })),
    ['AgentNode step.metadata.cinatra.a2uiSurfaceIdOverride only valid when hitlOwnedBy === "childAgent"'],
  ],
  ["a surface override with a child agent", flow(agentNode({ hitlOwnedBy: "childAgent", a2uiSurfaceIdOverride: "card" })), []],
  ["an approval flag that is no boolean", flow(agentNode({ requiresApproval: "yes" })), ["AgentNode step.metadata.cinatra.requiresApproval must be a boolean"]],
  ["a reference to nothing", flow({ root: { start_node: ref("gone") } }), [`unresolved $component_ref "gone" at start_node (${AT})`]],
  [
    "a reference of an inner flow to a component of the outer flow",
    flow({ components: { inner: { component_type: "Flow", start_node: ref("start"), $referenced_components: {} } } }),
    [`unresolved $component_ref "start" at $referenced_components.inner.start_node (${AT})`],
  ],
  [
    "a reference inside a component of an inner flow to a component of the outer flow",
    flow({ components: { inner: { component_type: "Flow", $referenced_components: { step: { agent: ref("start") } } } } }),
    [`unresolved $component_ref "start" at $referenced_components.inner.$referenced_components.step.agent (${AT})`],
  ],
  ["a node named twice", flow({ root: { nodes: [ref("start"), ref("end"), ref("end")] } }), ["duplicate node reference in nodes array: end"]],
  ["two start nodes", flow({ components: { second: START } }), ["flow must have exactly one StartNode in $referenced_components (got 2)"]],
  ["two end nodes", flow({ components: { second: END } }), ["flow must have exactly one EndNode in $referenced_components (got 2)"]],
];

describe("the build of a flow document", () => {
  // The code moved; each case passes before the move too.
  // red-first-pin: tells of a sound flow
  // red-first-pin: tells of an old field at the root
  // red-first-pin: tells of an old field in the metadata
  // red-first-pin: tells of an unknown owner of the approval
  // red-first-pin: tells of a surface override without a child agent
  // red-first-pin: tells of a surface override with a child agent
  // red-first-pin: tells of an approval flag that is no boolean
  // red-first-pin: tells of a reference to nothing
  // red-first-pin: tells of a reference of an inner flow to a component of the outer flow
  // red-first-pin: tells of a reference inside a component of an inner flow to a component of the outer flow
  // red-first-pin: tells of a node named twice
  // red-first-pin: tells of two start nodes
  // red-first-pin: tells of two end nodes
  it.each(CASES)("tells of %s", (_name, document, expected) => {
    expect(structureErrors(document)).toEqual(expected);
  });

  it("reads each case with the function of the check package", async () => {
    const place = new URL("../../../extensions/check/src/agent-flow-structure.mjs", import.meta.url);
    expect(existsSync(place), "the function stands in the check package").toBe(true);
    const { flowStructureErrors } = await import("../../../extensions/check/src/agent-flow-structure.mjs");
    for (const [name, document, expected] of CASES) expect(flowStructureErrors(document), name).toEqual(expected);
  });
});
