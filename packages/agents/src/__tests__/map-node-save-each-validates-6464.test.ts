/**
 * cinatra#6464: a flow whose MapNode saves each item of a list with one
 * passthrough step passes the compile, the install findings and the rule check,
 * and the step inside the MapNode is a step of the flow the host can bind a
 * call to.
 *
 * The flow is carried in this file, so the test loads on the tree before the
 * fix. It is the same made-up flow the flow runtime half runs
 * (docker/wayflow/tests/test_bridge_declared_failure_no_retry.py) and the route
 * half saves through (flow-step-save-origin-6464.integration.test.ts); both
 * read it from docker/wayflow/tests/fixtures/map_node_save_each_contact.json.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/map-node-save-each-validates-6464.test.ts
 */
import { describe, expect, it } from "vitest";

import { compileOasAgentJson } from "../oas-compiler";
import { validateOasAgentJson } from "../validate-agent-json";
import { hasApiNodeStep, scanOasForInstallFindings } from "../validate-oas-runtime-invariants";

const ref = (id: string) => ({ $component_ref: id });
const text = { type: "string" };
const contactSchema = { type: "object", properties: { id: text, name: text }, required: ["id", "name"] };
const controlEdge = (name: string, from: string, to: string) => ({
  component_type: "ControlFlowEdge",
  name,
  from_node: ref(from),
  to_node: ref(to),
});
const dataEdge = (name: string, from: string, output: string, to: string, input: string) => ({
  component_type: "DataFlowEdge",
  name,
  source_node: ref(from),
  source_output: output,
  destination_node: ref(to),
  destination_input: input,
});

const flow: Record<string, unknown> = {
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "example-save-each-contact",
  name: "Example: save each contact",
  description:
    "A made-up flow: a model step finds contacts, and a MapNode saves the pointer of each one with one objects_save call.",
  metadata: {
    cinatra: {
      type: "flow",
      packageName: "@example-org/example-agent",
      hitlScreens: [],
      llm: { preferredProvider: "openai", preferredModel: "gpt-5.5" },
    },
  },
  inputs: [{ title: "cinatra_run_id", type: "string", default: "" }],
  outputs: [{ title: "pointerIds", type: "array", items: text }],
  start_node: ref("start"),
  nodes: [ref("start"), ref("find_contacts"), ref("save_each"), ref("end")],
  control_flow_connections: [
    controlEdge("start_to_find_contacts", "start", "find_contacts"),
    controlEdge("find_contacts_to_save_each", "find_contacts", "save_each"),
    controlEdge("save_each_to_end", "save_each", "end"),
  ],
  data_flow_connections: [
    dataEdge("start_cinatra_run_id_to_find_contacts_agent_run_id", "start", "cinatra_run_id", "find_contacts", "agent_run_id"),
    dataEdge("find_contacts_contacts_to_save_each_iterated_contact", "find_contacts", "contacts", "save_each", "iterated_contact"),
    dataEdge("start_cinatra_run_id_to_save_each_iterated_agent_run_id", "start", "cinatra_run_id", "save_each", "iterated_agent_run_id"),
    dataEdge("save_each_collected_objectId_to_end_pointerIds", "save_each", "collected_objectId", "end", "pointerIds"),
  ],
  $referenced_components: {
    start: {
      component_type: "StartNode",
      id: "start",
      name: "Inputs",
      metadata: { cinatra: { required: [], hidden: ["cinatra_run_id"] } },
      inputs: [{ title: "cinatra_run_id", type: "string", default: "" }],
    },
    find_contacts: {
      component_type: "ApiNode",
      id: "find_contacts",
      name: "Find contacts",
      url: "{{CINATRA_BASE_URL}}/api/llm-bridge",
      http_method: "POST",
      data: {
        agent_id: "example-agent",
        system: "Return the contacts you found, each with its id and its name.",
        user: "Find contacts.",
        agent_run_id: "{{ agent_run_id }}",
        cinatra_llm: { preferredProvider: "openai", preferredModel: "gpt-5.5" },
      },
      inputs: [{ title: "agent_run_id", type: "string" }],
      outputs: [{ title: "contacts", type: "array", items: contactSchema }],
      metadata: { cinatra: { riskClass: "read_only", requiresApproval: false, tools: [] } },
    },
    save_each: {
      component_type: "MapNode",
      id: "save_each",
      name: "Save each contact",
      subflow: ref("save_one_contact"),
    },
    save_one_contact: {
      component_type: "Flow",
      id: "save_one_contact",
      name: "Save one contact",
      inputs: [{ title: "contact", ...contactSchema }, { title: "agent_run_id", type: "string" }],
      outputs: [{ title: "objectId", type: "string" }],
      start_node: ref("one_start"),
      nodes: [ref("one_start"), ref("save_pointer"), ref("one_end")],
      control_flow_connections: [
        controlEdge("one_start_to_save_pointer", "one_start", "save_pointer"),
        controlEdge("save_pointer_to_one_end", "save_pointer", "one_end"),
      ],
      data_flow_connections: [
        dataEdge("one_start_contact_to_save_pointer_contact", "one_start", "contact", "save_pointer", "contact"),
        dataEdge("one_start_agent_run_id_to_save_pointer_agent_run_id", "one_start", "agent_run_id", "save_pointer", "agent_run_id"),
        dataEdge("save_pointer_objectId_to_one_end_objectId", "save_pointer", "objectId", "one_end", "objectId"),
      ],
      $referenced_components: {
        one_start: {
          component_type: "StartNode",
          id: "one_start",
          name: "One contact",
          inputs: [{ title: "contact", ...contactSchema }, { title: "agent_run_id", type: "string" }],
        },
        save_pointer: {
          component_type: "ApiNode",
          id: "save_pointer",
          name: "Save the pointer",
          url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
          http_method: "POST",
          data: {
            tool: "objects_save",
            agent_run_id: "{{ agent_run_id }}",
            input: {
              typeHint: "@example-org/example-crm:contact",
              rawData: {
                type: "contact",
                external_id: "{{ contact.id }}",
                name: "{# pyagentspec-input-hint (do not remove): {{ contact }} #}{{ contact.name }}",
              },
            },
          },
          inputs: [{ title: "contact", ...contactSchema }, { title: "agent_run_id", type: "string" }],
          outputs: [{ title: "objectId", type: "string" }],
          metadata: { cinatra: { riskClass: "write_safe", requiresApproval: false } },
        },
        one_end: {
          component_type: "EndNode",
          id: "one_end",
          name: "Saved",
          outputs: [{ title: "objectId", type: "string" }],
        },
      },
    },
    end: {
      component_type: "EndNode",
      id: "end",
      name: "End",
      outputs: [{ title: "pointerIds", type: "array", items: text }],
    },
  },
};

describe("a MapNode that saves each item of a list", () => {
  // red-first-pin: compiles, and neither the rule check nor the install findings refuse it
  it("compiles, and neither the rule check nor the install findings refuse it", async () => {
    const compiled = await compileOasAgentJson({
      packageName: "@example-org/example-agent",
      oasSourcePath: "/example/example-agent/cinatra/oas.json",
      oasSource: Buffer.from(JSON.stringify(flow), "utf8"),
    });
    expect(compiled.ok, JSON.stringify(compiled).slice(0, 600)).toBe(true);
    expect(validateOasAgentJson(flow)).toEqual([]);
    expect(scanOasForInstallFindings(flow)).toEqual([]);
  });

  // red-first-pin: holds the step inside the MapNode as a step of the flow
  it("holds the step inside the MapNode as a step of the flow", () => {
    expect(hasApiNodeStep(flow, "save_pointer")).toBe(true);
    expect(hasApiNodeStep(flow, "save_another")).toBe(false);
  });
});
