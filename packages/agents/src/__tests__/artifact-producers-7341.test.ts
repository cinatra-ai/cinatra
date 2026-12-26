import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parseLifecycleConfigText, readManifestLifecycle, refreshArtifactProducers, serializeLifecycleConfig } from "@/lib/lifecycle/lifecycle-policy";
import { PASSTHROUGH_TOOL_CLASSIFICATIONS } from "@/lib/authz/inventory-augment";
import { forEachPinnedAgentFlow } from "../../../../scripts/audit/outward-tool-publishing-step-gate.mjs";
import { deriveArtifactProducers as derive } from "../artifact-binding";
import { snapshotNodesFromLifecycleConfig, snapshotNodesMetadata } from "../step-snapshots";

const deriveArtifactProducers = (document: Parameters<typeof derive>[0]) => derive(document, PASSTHROUGH_TOOL_CLASSIFICATIONS);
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
const REPO_ROOT = join(fileURLToPath(import.meta.url), "../../../../..");

/** Puts `call` behind the step `id` in whichever flow of the document holds that step; returns how often it did. */
function addCallAfter(value: unknown, id: string, call: { id: string }): number {
  if (!value || typeof value !== "object") return 0;
  let done = Object.values(value).reduce<number>((sum, inner) => sum + addCallAfter(inner, id, call), 0);
  const held = value as { nodes?: unknown[]; control_flow_connections?: Record<string, unknown>[]; $referenced_components?: object };
  const edge = held.control_flow_connections?.find(e => (e.from_node as { $component_ref?: string })?.$component_ref === id);
  if (edge) {
    held.nodes!.push(ref(call.id));
    held.$referenced_components = { ...held.$referenced_components, [call.id]: call };
    held.control_flow_connections!.push({ from_node: ref(call.id), to_node: edge.to_node });
    edge.to_node = ref(call.id);
    done += 1;
  }
  return done;
}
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
const branch = { component_type: "BranchingNode" };
const native = { component_type: "LlmNode" };
const message = { component_type: "OutputMessageNode" };
const question = { component_type: "InputMessageNode" };
const publish = { ...message, metadata: { cinatra: { publishes: true } } };
const read = file("objects_read");
const refuse = file("run_refuse");
const boxed = { save: { modelNode: "write", step: "box", artifactNode: "box" } };
const map = (subflow: object) => ({ component_type: "MapNode", subflow });
const inner = flow({ start, end }, ["start end"]);
const line = (middle: object) => flow({ start, write: model, middle, save: file(), end }, ["write save"]);
const direct = (write: object) => flow({ start, write, save: file(), end }, ["write save"]);
function checked(exit: object) {
  return flow({ start, write: model, check: branch, save: file(), exit, end },
    ["write save"], ["start write", "write check", "check save pass", "check exit fail", "save end", "exit end"]);
}

// Each column is the expected result for the entire sample at that level.
const cases: [string, ReturnType<typeof flow>, boolean, boolean, boolean][] = [
  // Kind                                      Sample                            Top    Flow   Map
  ["StartNode",                                line(start),                      true,  true,  false],
  ["EndNode",                                  line(end),                        true,  true,  false],
  ["FlowNode",                                 line(wrap(inner)),                true,  true,  false],
  ["BranchingNode",                            checked(message),                 true,  true,  false],
  ["ApiNode bridge",                           direct(model),                    true,  true,  false],
  ["LlmNode",                                  direct(native),                   true,  true,  false],
  ["AgentNode",                                direct(agent),                    true,  true,  false],
  ["ApiNode filing",                           direct(agent),                    true,  true,  false],
  ["ApiNode objects_read",                     line(read),                       true,  true,  false],
  ["ApiNode artifacts_get",                    line(file("artifacts_get")),      true,  true,  false],
  ["ApiNode artifact_content_read",            line(file("artifact_content_read")), true, true, false],
  ["PluginTemplateNode", line({ component_type: "PluginTemplateNode" }),         true,  true,  false],
  ["PluginExtractNode", line({ component_type: "PluginExtractNode" }),           true,  true,  false],
  ["PluginRegexNode", line({ component_type: "PluginRegexNode" }),               true,  true,  false],
  ["OutputMessageNode",                        line(message),                    true,  true,  false],
  ["MapNode",                                  line(map(inner)),                 false, false, false],
  ["ParallelMapNode", line({ component_type: "ParallelMapNode", subflow: inner }), false, false, false],
  ["ParallelFlowNode", line({ component_type: "ParallelFlowNode", subflows: [inner] }), false, false, false],
  ["CatchExceptionNode", line({ component_type: "CatchExceptionNode", flow: inner }), false, false, false],
  ["PluginCatchExceptionNode", line({ component_type: "PluginCatchExceptionNode", flow: inner }), false, false, false],
  ["InputMessageNode",                         line(question),                   false, false, false],
  ["PluginInputMessageNode", line({ component_type: "PluginInputMessageNode" }), false, false, false],
  ["ApiNode other tool",                       line(refuse),                     false, false, false],
  ["ApiNode write",                            line(file("objects_save")),       false, false, false],
  ["ApiNode other URL", line({ ...model, url: "https://example.invalid/api/llm-bridge" }), false, false, false],
  ["UnknownNode", line({ component_type: "UnknownNode" }),                       false, false, false],
];
for (const [kind, sample, top, nested, mapped] of cases) {
  it.each([
    { level: "top", document: sample, result: top ? expected : {} },
    { level: "FlowNode", document: flow({ box: wrap(sample) }, []), result: nested ? boxed : {} },
    { level: "MapNode", document: flow({ box: map(sample) }, []), result: mapped ? boxed : {} },
  ])(kind + " in $level", ({ document, result }) => {
    expect(deriveArtifactProducers(document)).toEqual(result);
  });
}

it.each([
  { action: "refuses", exit: refuse, allowed: true },
  { action: "creates a record with objects_save", exit: file("objects_save"), allowed: false },
  { action: "reads", exit: read, allowed: false },
  { action: "asks", exit: question, allowed: false },
  { action: "publishes", exit: publish, allowed: false },
  { action: "files", exit: file(), allowed: false },
  { action: "calls a model", exit: agent, allowed: false },
])("checks the arm that $action", ({ exit, allowed }) => {
  expect(deriveArtifactProducers(checked(exit))).toEqual(allowed ? expected : {});
  expect(deriveArtifactProducers(flow({ box: wrap(checked(exit)) }, []))).toEqual(allowed ? boxed : {});
});
it.each([
  { name: "another refusal", tail: refuse, allowed: false },
  { name: "a read", tail: read, allowed: false },
  { name: "its closing message", tail: message, allowed: true },
  { name: "a publishing message", tail: publish, allowed: false },
  { name: "a write", tail: file("objects_save"), allowed: false },
])("checks a refusal followed by $name", ({ tail, allowed }) => {
  const sample = flow({ start, write: model, check: branch, save: file(), refuse, tail, end }, ["write save"],
    ["start write", "write check", "check save pass", "check refuse fail", "refuse tail", "tail end", "save end"]);
  expect(deriveArtifactProducers(sample)).toEqual(allowed ? expected : {});
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual(allowed ? boxed : {});
});
it("rejects a branch arm going directly to the end with nothing on it", () => {
  const sample = flow({ write: model, check: branch, save: file(), end }, ["write save"],
    ["write check", "check save yes", "check end no", "save end"]);
  expect(deriveArtifactProducers(sample)).toEqual({});
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
it("rejects a way back to the producing step after the filing", () => {
  const sample = flow({ write: model, save: file(), check: branch, end }, ["write save"],
    ["write save", "save check", "check write again", "check end done"]);
  expect(deriveArtifactProducers(sample)).toEqual({});
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
it("rejects a refusal step that goes on after a bad answer", () => {
  const sample = checked({ ...refuse, ignore_bad_http_requests: true });
  expect(deriveArtifactProducers(sample)).toEqual({});
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
it("does not end a way at a refusal that more than a message follows", () => {
  const sample = flow({ start, check: branch, write: model, refuse, save: file(), end }, ["write save"],
    ["start check", "check write go", "check refuse stop", "refuse save", "write save", "save end"]);
  expect(deriveArtifactProducers(sample)).toEqual({});
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
it("allows a message ending before the model, also when the step is embedded", () => {
  const sample = flow({ start, check: branch, write: model, save: file(), missing: message, end }, ["write save"],
    ["start check", "check write go", "check missing none", "write save", "save end", "missing end"]);
  expect(deriveArtifactProducers(sample)).toEqual(expected);
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual(boxed);
});
it("rejects a message arm that goes on to a write", () => {
  const sample = flow({ start, write: model, check: branch, save: file(), note: message, extra: file("objects_save"), end },
    ["write save"], ["start write", "write check", "check save pass", "check note fail", "note extra", "extra end", "save end"]);
  expect(deriveArtifactProducers(sample)).toEqual({});
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
// The drafting step of the pinned outreach flow ends with a message on two arms before its model step.
it("names the drafting step of the pinned outreach flow, and none once a message arm holds a call", () => {
  const name = "@cinatra-ai/email-outreach-agent";
  let pinned: Record<string, unknown> | undefined;
  const { notRead } = forEachPinnedAgentFlow(REPO_ROOT, (agent: string, document: Record<string, unknown>) => {
    if (agent === name) pinned = document;
  }) as { notRead: string[] };
  if (!pinned) {
    // The required-only tree does not hold this pack.
    expect(notRead).toContain(name);
    return;
  }
  expect(deriveArtifactProducers(pinned)).toEqual({
    "drafts-file_drafts": { modelNode: "drafts-draft", step: "drafts_flow", artifactNode: "drafts_flow" },
  });
  const changed = structuredClone(pinned);
  expect(addCallAfter(changed, "drafts-inputs_missing", { id: "extra-call", ...file("objects_save") })).toBe(1);
  expect(deriveArtifactProducers(changed)).toEqual({});
});
it("counts two branch labels to the same filing once", () => {
  const sample = flow({ write: model, check: branch, save: file(), end }, ["write save"],
    ["write check", "check save yes", "check save no", "save end"]);
  expect(deriveArtifactProducers(sample)).toEqual(expected);
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual(boxed);
});
it("requires a complete path to the end only when the filing is wrapped", () => {
  const sample = flow({ write: model, save: file() }, ["write save"]);
  expect(deriveArtifactProducers(sample)).toEqual(expected);
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
it("does not read the name of a map output", () => {
  const sample = flow({ batch: map(flow({ start, write: model, end }, ["write end"])), save: file() }, ["batch save"]);
  Object.defineProperty(sample.data_flow_connections[0], "source_output", {
    get() { throw new Error("unexpected map port lookup"); },
  });
  expect(deriveArtifactProducers(sample)).toEqual({});
});
it("rejects a tool after filing inside a rerun step", () => {
  const sample = flow({ start, write: model, save: file(), extra: refuse, end }, ["write save"]);
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
it.each(["save", "write"])("rejects a second arm leading to %s", target => {
  const sample = checked(read);
  sample.control_flow_connections.at(-1)!.to_node = ref(target);
  expect(deriveArtifactProducers(sample)).toEqual({});
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
it("rejects a loop inside a FlowNode even off the filing path", () => {
  const sample = checked(read);
  sample.control_flow_connections.at(-1)!.to_node = ref("exit");
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
it("allows a rejoining read before the model only at top level because wrapping requires a single path", () => {
  const sample = flow({ start, check: branch, read, write: model, save: file(), end }, ["write save"],
    ["start check", "check read yes", "check write no", "read write", "write save", "save end"]);
  expect(deriveArtifactProducers(sample)).toEqual(expected);
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
it("allows a read exit before the model only at top level because a rerun exit must refuse", () => {
  const sample = flow({ start, check: branch, read, write: model, save: file(), end }, ["write save"],
    ["start check", "check read stop", "check write go", "read end", "write save", "save end"]);
  expect(deriveArtifactProducers(sample)).toEqual(expected);
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
});
it("rejects an arm bypassing the model on the way to filing", () => {
  const sample = flow({ start, check: branch, write: model, save: file(), end }, ["write save"],
    ["start check", "check save skip", "check write go", "write save", "save end"]);
  expect(deriveArtifactProducers(sample)).toEqual({});
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
  expect(deriveArtifactProducers({ ...sample, start_node: undefined })).toEqual({});
  expect(deriveArtifactProducers({ ...sample, start_node: ref("write") })).toEqual(expected);
});
it.each([
  { name: "refuses", exit: refuse, allowed: true },
  { name: "returns without producing", exit: read, allowed: false },
  { name: "only says so and returns to the flow around it", exit: message, allowed: false },
])("checks a producer wrapper whose other arm $name", ({ exit, allowed }) => {
  const child = flow({ start, check: branch, write: model, exit, end }, ["write end"],
    ["start check", "check write go", "check exit stop", "write end", "exit end"]);
  const sample = flow({ box: wrap(child), save: file() }, ["box save"]);
  expect(deriveArtifactProducers(sample)).toEqual(allowed
    ? { save: { modelNode: "write", step: "box", artifactNode: "save" } }
    : {});
});
it("names a native model call, and counts it between the bridge and filing", () => {
  // The last model call is the native one: only it and what follows would be rerun.
  expect(deriveArtifactProducers(flow({ draft: model, write: native, save: file() },
    ["draft write", "write save"]))).toEqual(expected);
  const sample = flow({ draft: model, write: native, save: file(), end }, ["draft write", "write save"]);
  expect(deriveArtifactProducers(sample)).toEqual(expected);
  expect(deriveArtifactProducers(flow({ box: wrap(sample) }, []))).toEqual({});
  expect(deriveArtifactProducers(line(native))).toEqual({});
  expect(deriveArtifactProducers(flow({ box: wrap(line(native)) }, []))).toEqual({});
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
it("stops at the first filing and sends its root endpoints", () => {
  const root = flow({ write: model, save: file(), copy: file(), end }, ["write save", "write copy"]);
  const artifactProducers = deriveArtifactProducers(root);
  expect(artifactProducers).toEqual(expected);
  expect(snapshotNodesMetadata({ runId: "run", sourceType: undefined, lifecycleConfig: { artifactProducers } }))
    .toEqual({ cinatra_snapshot_nodes: ["save", "write"], cinatra_snapshot_run_id: "run" });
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
  const blocked = await compileOasAgentJson({
    packageName: "sample", oasSourcePath: "/sample/cinatra/oas.json",
    oasSource: Buffer.from(JSON.stringify(source, (key, value) =>
      key === "url" && value === model.url ? "https://example.invalid/call" : value)),
  });
  expect(blocked).toMatchObject({ ok: true, value: { artifactProducers: {} } });
});
