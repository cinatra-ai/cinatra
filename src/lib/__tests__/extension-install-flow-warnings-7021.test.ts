// cinatra#7021: an agent whose flow the application refuses where an agent is written
// installs, and the result of the installation holds the warning. The installer runs as in production over
// one tarball: the real store unpacks and verifies it, and the readers of the pipeline
// read the files. Replaced are the registry, the database, the trust policy (the package
// is not signed), the activation and the removal. The flow compiles too.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tar from "tar";
import { afterAll, describe, expect, it } from "vitest";

import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { makeDefaultSuppliedInstallPipelineDeps } from "@/lib/extension-install-pipeline-deps";
import { materializePackageToStore } from "@/lib/extension-package-store";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { compileOasAgentJson } from "../../../packages/agents/src/oas-compiler";

type Json = Record<string, unknown>;

const root = mkdtempSync(join(tmpdir(), "flow-warnings-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The test agent of the check, which breaks no rule; a case changes its flow only. */
const AGENT = join(__dirname, "../../../packages/extensions/check/test-packages/agent-good");
const { name: NAME, version: VERSION } = JSON.parse(readFileSync(join(AGENT, "package.json"), "utf8")) as { name: string; version: string };
const ref = (id: string) => ({ $component_ref: id });
const text = (title: string, more: Json = {}) => ({ title, type: "string", ...more });
const edge = (from: string, output: string, to: string, input: string) => ({ component_type: "DataFlowEdge", name: `${from}_${output}_to_${to}_${input}`, source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input });
const after = (from: string, to: string) => ({ component_type: "ControlFlowEdge", name: `${from}_to_${to}`, from_node: ref(from), to_node: ref(to) });

/** A flow that loads; a test changes one part. */
const flow = ({ call = {}, more = {}, components = {}, hidden }: { call?: Json; more?: Json; components?: Json; hidden?: string } = {}): Json => ({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "made-up-agent",
  name: "Made up",
  metadata: { cinatra: { packageName: NAME, type: "leaf" } },
  inputs: [text("cinatra_run_id"), ...(hidden ? [text(hidden)] : [])],
  outputs: [text("answer")],
  start_node: ref("start"),
  nodes: [ref("start"), ref("call"), ref("end")],
  control_flow_connections: [after("start", "call"), after("call", "end")],
  data_flow_connections: [edge("start", "cinatra_run_id", "call", "agent_run_id"), edge("call", "body", "end", "answer")],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start", inputs: [text("cinatra_run_id"), ...(hidden ? [text(hidden)] : [])], metadata: { cinatra: { hidden: hidden ? [hidden] : [] } } },
    call: { component_type: "ApiNode", id: "call", name: "call", url: "{{CINATRA_BASE_URL}}/api/example", http_method: "POST", data: { run: "{{ agent_run_id }}" }, inputs: [text("agent_run_id")], outputs: [text("body")], ...call },
    end: { component_type: "EndNode", id: "end", name: "end", outputs: [text("answer")] },
    ...components,
  },
  ...more,
});

/** Installs an agent with this flow; shows that it is installed and compiles, and gives its `checkWarnings`. */
async function install(oas: Json) {
  const at = mkdtempSync(join(root, "source-"));
  cpSync(AGENT, join(at, "package"), { recursive: true });
  writeFileSync(join(at, "package/cinatra/oas.json"), JSON.stringify(oas));
  await tar.c({ gzip: true, portable: true, cwd: at, file: join(at, "package.tgz") }, ["package"]);
  const bytes = readFileSync(join(at, "package.tgz"));
  const integrity = sriForBytes(bytes);

  const { readRequestedPorts, readDeclaredCompat, readComposedAgentOas, readDependencyEdges, readAccessDeclaration, readAssistantInstallSignals, readSkillPackagingSignals, readWidgetAuthTokenKeys, readWidgetStreamMetadataClaims, preflightMigrations } =
    await makeDefaultSuppliedInstallPipelineDeps();
  const calls = { begun: 0, finalized: 0, removed: 0 };
  let storeDir = "";
  const result = await installExtensionFromRegistry({ packageName: NAME, version: VERSION, orgId: null, storeRoot: mkdtempSync(join(root, "store-")), expectedKind: "agent" }, {
    ...makeTestInstallPipelineDeps(),
    readRequestedPorts, readDeclaredCompat, readComposedAgentOas, readDependencyEdges, readAccessDeclaration, readAssistantInstallSignals, readSkillPackagingSignals, readWidgetAuthTokenKeys, readWidgetStreamMetadataClaims, preflightMigrations,
    resolveIntegrity: async () => ({ integrity, registryUrl: "https://registry.cinatra.ai" }),
    materialize: async (input) => {
      const stored = await materializePackageToStore(input, { fetchTarball: async () => ({ bytes, integrity }) });
      storeDir = stored.storeDir;
      return stored;
    },
    beginInstallOp: async () => void (calls.begun += 1),
    finalizeInstallOp: async () => void (calls.finalized += 1),
    gcStoreDir: async () => void (calls.removed += 1),
  });
  expect({ ...calls, installed: result.installed }).toEqual({ begun: 1, finalized: 1, removed: 0, installed: true });
  const compiled = await compileOasAgentJson({ packageName: NAME, oasSourcePath: join(storeDir, "cinatra/oas.json") });
  expect(compiled.ok ? "compiles" : compiled.error).toBe("compiles");
  return result.checkWarnings;
}

describe("an agent whose flow the application refuses where an agent is written", () => {
  // red-first-expect: to deeply equal { state
  it.each<[string, Json, string, string, string]>([
    ["an input of a step that no placeholder uses", flow({ call: { inputs: [text("agent_run_id"), text("note")] } }), "flow.step-inputs-not-as-used", "OAS-RUNTIME-001", 'ApiNode "call" declares ["note"] in inputs[] but the template body has no matching'],
    ["a condition in the form of another language", flow({ call: { data: { run: "{{ agent_run_id }}", note: "{{ note ? note : 'none' }}" } } }), "flow.placeholder-condition-form", "OAS-RUNTIME-002", 'Found JS-style ternary inside Jinja placeholder'],
    ["a number with a whole default", flow({ more: { outputs: [text("answer"), text("share", { type: "number", default: 1 })] } }), "flow.number-default-whole", "OAS-RUNTIME-003", 'Property "share" at '],
    ["a run id without an edge", flow({ more: { data_flow_connections: [edge("call", "body", "end", "answer")] } }), "flow.run-id-not-supplied", "OAS-RUNTIME-004", 'ApiNode "call" declares "agent_run_id" in inputs[] but no DataFlowEdge feeds it'],
    ["an output of the end step without a source", flow({ more: { data_flow_connections: [edge("start", "cinatra_run_id", "call", "agent_run_id")] } }), "flow.output-without-source", "OAS-RUNTIME-005", 'EndNode declares output "answer" but no DataFlowEdge sources it'],
    ["an output of the end step from an output that the step does not have", flow({ more: { data_flow_connections: [edge("start", "cinatra_run_id", "call", "agent_run_id"), edge("call", "text", "end", "answer")] } }), "flow.output-without-source", "OAS-RUNTIME-005", 'EndNode declares output "answer" and a DataFlowEdge sources it from output "text" of "call"'],
    ["a toolbox at an address outside", flow({ components: { box: { component_type: "MCPToolBox", id: "box", name: "box", url: "https://example.com/mcp" } } }), "flow.address-outside", "untrusted_external_url", 'untrusted url on MCPToolBox box: '],
    ["a model step without agent_id", flow({ call: { url: "{{CINATRA_BASE_URL}}/api/llm-bridge" } }), "flow.model-step-without-agent-id", "llm_bridge_missing_agent_id", 'ApiNode call targets /api/llm-bridge but data/body/config lacks agent_id'],
    ["an input step whose input has no usable name", flow({ components: { ask: { component_type: "InputMessageNode", id: "ask", name: "ask", inputs: [text("the draft")], outputs: [text("reply")] } } }), "flow.input-step-form", "OAS-RUNTIME-013", 'declares input title(s) ["the draft"]'],
    ["a hidden input that nothing supplies", flow({ hidden: "topic" }), "flow.hidden-input-not-supplied", "OAS-RUNTIME-014", 'hidden Flow input "topic" can never be supplied'],
    ["a condition with an empty object", flow({ call: { data: { run: "{{ agent_run_id }}", note: "{{ ready ? {} : fallback }}" } } }), "flow.placeholder-condition-form", "OAS-RUNTIME-002", '"{{ ready ? {} : fallback }}"'],
  ])("installs, and the warning is in the result: %s", async (_what, oas, rule, code, words) => {
    const warnings = await install(oas);
    expect(warnings).toEqual({ state: "checked", warnings: [
      { rule, severity: "warning", file: "cinatra/oas.json", message: expect.stringContaining(`The application refuses this flow when an agent is written or changed there (${code}): `), fix: expect.stringMatching(/^In cinatra\/oas\.json, /) },
    ] });
    expect(warnings).toMatchObject({ warnings: [{ message: expect.stringContaining(words) }] });
  });

  it("installs without a warning when its flow breaks no rule", async () => {
    expect(await install(flow())).toEqual({ state: "checked", warnings: [] });
  });
});
