// cinatra#7021: an agent whose flow the flow service would not load installs, and
// the installation returns the warning. The refusing half of the gate and the look
// for warnings both run as they are, over a package folder on the disk, and the flow
// compiles, as the installation goes on to do.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { enforceKindRoleRulesInertly } from "@/lib/extension-kind-role-install-gate";
import { compileOasAgentJson } from "../../../packages/agents/src/oas-compiler";

type Json = Record<string, unknown>;

const root = mkdtempSync(join(tmpdir(), "flow-warnings-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NAME = "@example-org/made-up-agent";
const ref = (id: string) => ({ $component_ref: id });
const text = (title: string, more: Json = {}) => ({ title, type: "string", ...more });
const edge = (from: string, output: string, to: string, input: string) => ({ component_type: "DataFlowEdge", name: `${from}_${output}_to_${to}_${input}`, source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input });
const after = (from: string, to: string) => ({ component_type: "ControlFlowEdge", name: `${from}_to_${to}`, from_node: ref(from), to_node: ref(to) });
const RUN_EDGE = edge("start", "cinatra_run_id", "call", "agent_run_id");
const ANSWER_EDGE = edge("call", "body", "end", "answer");

/** A flow that loads; a test changes one part. */
const flow = ({ call = {}, edges = [RUN_EDGE, ANSWER_EDGE], more = {} }: { call?: Json; edges?: Json[]; more?: Json } = {}): Json => ({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "made-up-agent",
  name: "Made up",
  metadata: { cinatra: { packageName: NAME, type: "leaf" } },
  inputs: [text("cinatra_run_id")],
  outputs: [text("answer")],
  start_node: ref("start"),
  nodes: [ref("start"), ref("call"), ref("end")],
  control_flow_connections: [after("start", "call"), after("call", "end")],
  data_flow_connections: edges,
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start", inputs: [text("cinatra_run_id")] },
    call: { component_type: "ApiNode", id: "call", name: "call", url: "{{CINATRA_BASE_URL}}/api/example", http_method: "POST", data: { run: "{{ agent_run_id }}" }, inputs: [text("agent_run_id")], outputs: [text("body")], ...call },
    end: { component_type: "EndNode", id: "end", name: "end", outputs: [text("answer")] },
  },
  ...more,
});

/** Runs the gate of the installation over this agent and compiles its flow; gives the warnings about the flow. */
async function warningsOf(oas: Json) {
  const storeDir = mkdtempSync(join(root, "store-"));
  const files = {
    "package.json": JSON.stringify({ name: NAME, version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", sdkAbiRange: "^2" } }),
    "cinatra/oas.json": JSON.stringify(oas),
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(storeDir, path)), { recursive: true });
    writeFileSync(join(storeDir, path), content);
  }
  let removed = 0;
  const answer = await enforceKindRoleRulesInertly({ gcStoreDir: async () => void (removed += 1) }, { storeDir, packageName: NAME, isLiveDigest: () => false, expectedKind: "agent" });
  expect(removed).toBe(0);
  expect(answer.state).toBe("checked");
  const compiled = await compileOasAgentJson({ packageName: NAME, oasSourcePath: join(storeDir, "cinatra/oas.json") });
  expect(compiled.ok ? "compiles" : compiled.error).toBe("compiles");
  return answer.state === "checked" ? answer.warnings.filter((warning) => warning.rule.startsWith("flow.")) : [];
}

describe("an agent whose flow the flow service would not load", () => {
  // red-first-expect: expected [] to deeply equal
  it.each<[string, Json, string, string]>([
    ["an input of a step that no placeholder uses", flow({ call: { inputs: [text("agent_run_id"), text("note")] } }), "flow.step-inputs-not-as-used", "OAS-RUNTIME-001"],
    ["a condition in the form of another language", flow({ call: { data: { run: "{{ agent_run_id }}", note: "{{ note ? note : 'none' }}" } } }), "flow.placeholder-condition-form", "OAS-RUNTIME-002"],
    ["a number with a whole default", flow({ more: { outputs: [text("answer"), text("share", { type: "number", default: 1 })] } }), "flow.number-default-whole", "OAS-RUNTIME-003"],
    ["a run id without an edge", flow({ edges: [ANSWER_EDGE] }), "flow.run-id-not-supplied", "OAS-RUNTIME-004"],
    ["an output of the end step without a source", flow({ edges: [RUN_EDGE] }), "flow.output-without-source", "OAS-RUNTIME-005"],
    ["an output of the end step from an output that the step does not have", flow({ edges: [RUN_EDGE, edge("call", "text", "end", "answer")] }), "flow.output-without-source", "OAS-RUNTIME-005"],
    ["a condition with an empty object", flow({ call: { data: { run: "{{ agent_run_id }}", note: "{{ ready ? {} : fallback }}" } } }), "flow.placeholder-condition-form", "OAS-RUNTIME-002"],
  ])("installs, and the warning is in the answer: %s", async (_what, oas, rule, code) => {
    expect(await warningsOf(oas)).toEqual([
      { rule, severity: "warning", file: "cinatra/oas.json", message: expect.stringContaining(`The application refuses this flow when an agent is written or changed there (${code}): `), fix: expect.stringMatching(/^In cinatra\/oas\.json, /) },
    ]);
  });

  it("installs without a warning when the flow loads", async () => {
    expect(await warningsOf(flow())).toEqual([]);
  });
});
