import { expect, it } from "vitest";
import { parseLifecycleConfigText, readManifestLifecycle, refreshArtifactProducers, serializeLifecycleConfig } from "@/lib/lifecycle/lifecycle-policy";
import { deriveArtifactProducers } from "../artifact-producers";
import { snapshotNodesFromLifecycleConfig, snapshotNodesMetadata } from "../step-snapshots";

const ref = ($component_ref: string) => ({ $component_ref });
const model = { component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/llm-bridge" };
const agent = { component_type: "AgentNode" };
const file = (tool = "artifact_materialize") => ({
  component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool },
});
const start = { component_type: "StartNode" };
const end = { component_type: "EndNode" };
function flow(nodes: Record<string, object>, edges: string[], control?: string[]) {
  const ids = Object.keys(nodes);
  return {
    component_type: "Flow", nodes: ids.map(ref), start_node: ref(ids[0]),
    $referenced_components: Object.fromEntries(Object.entries(nodes).map(([id, n]) => [id, { id, ...n }])),
    data_flow_connections: edges.map(pair => {
      const [a, b, output = "x", input = "x"] = pair.split(" ");
      return { source_node: ref(a), destination_node: ref(b), source_output: output, destination_input: input };
    }),
    control_flow_connections: (control ?? ids.slice(1).map((b, i) => ids[i] + " " + b)).map(pair => {
      const [a, b, from_branch] = pair.split(" ");
      return { from_node: ref(a), to_node: ref(b), from_branch };
    }),
  };
}
const expected = { save: { modelNode: "write", step: "write", artifactNode: "save" } };
it("finds a single bridge producer and serializes the compiled map without a manifest", () => {
  const artifactProducers = deriveArtifactProducers(flow({ start, write: model, save: file(), end }, ["write save"]));
  expect(artifactProducers).toEqual(expected);
  const text = serializeLifecycleConfig({ artifactProducers });
  expect(text).toBe('{"artifactProducers":{"save":{"modelNode":"write","step":"write","artifactNode":"save"}}}');
  expect(parseLifecycleConfigText(text)).toEqual({ artifactProducers });
  expect(snapshotNodesFromLifecycleConfig(text)).toEqual(["save", "write"]);
});
it("keeps the later model when both outputs feed the filing", () => {
  expect(deriveArtifactProducers(flow({ draft: model, write: agent, save: file() },
    ["draft write", "draft save x title", "write save"]))).toEqual(expected);
});
it("rejects independent model inputs even in sequential control order", () => {
  expect(deriveArtifactProducers(flow({ draft: model, write: agent, save: file() },
    ["draft save x title", "write save"]))).toEqual({});
});
const wrap = (subflow: object) => ({ component_type: "FlowNode", subflow });
it("records one snapshot for a shared subflow and unions declared root nodes", () => {
  const inner = flow({ start, write: agent, save: file("artifact_image_generate"), end }, ["write save"]);
  const artifactProducers = deriveArtifactProducers(flow({ box: wrap(inner) }, []));
  expect(artifactProducers).toEqual({ save: { modelNode: "write", step: "box", artifactNode: "box" } });
  expect(snapshotNodesFromLifecycleConfig({ artifactProducers, regenerate: [
    { step: "box", artifactNode: "other", noteInput: "note" },
  ] })).toEqual(["box", "other"]);
});
it("crosses referenced output and inline input boundaries by port", () => {
  const child = flow({ start, write: model, end }, ["write end"]);
  const sink = flow({ start, save: file("artifact_page_capture"), end }, ["start save"]);
  const root = flow({ unrelated: agent, make: wrap(ref("child")), capture: wrap(sink) },
    ["unrelated capture x unused", "make capture"]);
  Object.assign(root.$referenced_components, { child });
  expect(deriveArtifactProducers(root)).toEqual({ save: { modelNode: "write", step: "make", artifactNode: "capture" } });
});
it("rejects a wrapper containing two models", () => {
  const inner = flow({ start, draft: agent, write: model, end }, ["draft write", "write end"]);
  expect(deriveArtifactProducers(flow({ box: wrap(inner), save: file() }, ["box save"]))).toEqual({});
});
it("keeps the span through a branching check and excludes its exit branch", () => {
  const root = flow({ write: model, check: { component_type: "BranchingNode" }, save: file(), exit: agent },
    ["write check", "check save"], ["write check", "check save pass", "check exit fail"]);
  expect(deriveArtifactProducers(root)).toEqual(expected);
});
it.each([
  { component_type: "InputMessageNode" },
  { component_type: "ApiNode", metadata: { cinatra: { publishes: true } } },
  agent,
])("rejects an intervening $component_type even off the data path", middle => {
  expect(deriveArtifactProducers(flow({ write: model, middle, save: file() }, ["write save"]))).toEqual({});
});
it("omits a filing fed only by start inputs", () => {
  expect(deriveArtifactProducers(flow({ start, save: file() }, ["start save"]))).toEqual({});
});
it("refreshes only the derived entries and ignores a manifest-supplied map", () => {
  const regenerate = [{ artifactNode: "save", step: "write", noteInput: "note" }];
  const declared = serializeLifecycleConfig({ regenerate });
  const combined = refreshArtifactProducers(declared, expected);
  expect(readManifestLifecycle({ cinatra: { lifecycle: { regenerate, artifactProducers: expected } } })).toEqual({ regenerate });
  expect(parseLifecycleConfigText(combined)).toEqual({ regenerate, artifactProducers: expected });
  expect(refreshArtifactProducers(combined, {})).toBe(declared);
  expect(refreshArtifactProducers(serializeLifecycleConfig({ artifactProducers: expected }), {})).toBeNull();
});
it("indexes each filing independently and sends all root endpoints", () => {
  const root = flow({ write: model, save: file(), copy: file(), end }, ["write save", "write copy"]);
  const artifactProducers = deriveArtifactProducers(root);
  expect(artifactProducers).toEqual({ ...expected, copy: { ...expected.save, artifactNode: "copy" } });
  expect(snapshotNodesMetadata({ runId: "run", sourceType: undefined, lifecycleConfig: { artifactProducers } }))
    .toEqual({ cinatra_snapshot_nodes: ["copy", "save", "write"], cinatra_snapshot_run_id: "run" });
});
it.each([agent, { component_type: "PluginInputMessageNode" }])("rejects $component_type inside the filing wrapper", extra => {
  const sink = flow({ start, extra, save: file(), end }, ["start save"]);
  expect(deriveArtifactProducers(flow({ write: model, box: wrap(sink) }, ["write box"]))).toEqual({});
});
it("rejects a producer that asks for approval", () => {
  const write = { ...agent, metadata: { cinatra: { requiresApproval: true } } };
  expect(deriveArtifactProducers(flow({ write, save: file() }, ["write save"]))).toEqual({});
});
it("keeps a model call whose result a later step approves", () => {
  const write = { ...model, metadata: { cinatra: { requiresApproval: true, publishes: false } } };
  expect(Object.keys(deriveArtifactProducers(flow({ write, save: file() }, ["write save"])))).toEqual(["save"]);
});
it("compiles the projection without a lifecycle declaration", async () => {
  const { compileOasAgentJson } = await import("../oas-compiler");
  const x = { title: "x", type: "string" };
  const root = flow({
    start: { ...start, name: "Start", inputs: [] },
    write: { ...model, name: "Write", http_method: "POST", data: {}, outputs: [x] },
    save: {
      ...file(), name: "Save", http_method: "POST", inputs: [x],
      data: {
        tool: "artifact_materialize", agent_run_id: "{{ cinatra_run_id }}",
        input: { node_id: "save", extension: "document", content: "{{ x }}", title: "Sample", declaredMime: "text/plain" },
      },
    },
    end: { ...end, name: "End", outputs: [] },
  }, ["write save"]);
  const source = {
    ...root, agentspec_version: "26.1.0", id: "sample", name: "Sample",
    metadata: { cinatra: { type: "node" } }, inputs: [], outputs: [],
    control_flow_connections: root.control_flow_connections.map((edge, i) => ({
      ...edge, component_type: "ControlFlowEdge", name: "control" + i,
    })),
    data_flow_connections: root.data_flow_connections.map(edge => ({
      ...edge, component_type: "DataFlowEdge", name: "content",
    })),
  };
  const result = await compileOasAgentJson({
    packageName: "sample", oasSourcePath: "/sample/cinatra/oas.json", oasSource: Buffer.from(JSON.stringify(source)),
  });
  expect(result).toMatchObject({ ok: true, value: { artifactProducers: expected } });
});
