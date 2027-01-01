import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkRewriteSteps, HOST_PASSTHROUGH_URL, walkComponents } from "../artifact-binding";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";

const ref = ($component_ref: string) => ({ $component_ref });
const node = (id: string, component_type: string, cinatra = {}) => ({
  id, name: id, component_type, metadata: { cinatra }, inputs: [], outputs: [],
});
const extension = "@paper-town/sheets";
const produces = [{ extension, objectTypeId: "@paper-town/sheets:sheet" }];
const draft = node("draft", "LlmNode");
const file = {
  ...node("file", "ApiNode", { rewriteStep: "draft" }),
  url: HOST_PASSTHROUGH_URL, http_method: "POST",
  inputs: [{ title: "body", type: "string" }],
  data: { tool: "artifact_materialize", input: {
    extension, node_id: "file", declaredMime: "text/markdown", title: "Sheet", content: "{{ body }}",
  } },
};
const bridge = {
  ...node("draft", "ApiNode", { requiresApproval: true }),
  url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {},
  outputs: [{ title: "text", type: "string" }],
};
function flow(steps: { id: string; [key: string]: unknown }[]) {
  const nodes = [node("start", "StartNode"), ...steps, node("end", "EndNode")];
  return {
    component_type: "Flow", id: "sheets", name: "Sheets", agentspec_version: "26.1.0",
    metadata: { cinatra: { type: "leaf", produces } }, inputs: [], outputs: [],
    nodes: nodes.map(({ id }) => ref(id)), start_node: ref("start"),
    $referenced_components: Object.fromEntries(nodes.map((n) => [n.id, n])) as Record<string, unknown>,
    data_flow_connections: [] as object[],
    control_flow_connections: nodes.slice(1).map(({ id }, i) => ({
      component_type: "ControlFlowEdge", name: `to_${id}`, from_node: ref(nodes[i].id), to_node: ref(id),
    })),
  };
}
const invalid = (why: string, id = "file") => ({ ok: false, error: `REWRITE_STEP_INVALID: ${why} (node "${id}")` });
const declared = (rewriteStep: unknown) => ({ ...file, metadata: { cinatra: { rewriteStep } } });
const notAModelStep = invalid("rewriteStep must name a model step");
const unread = invalid("graph cannot be read whole");
const asks = invalid("rewriteStep asks for human input");
const byAgent = { ...node("draft", "AgentNode"), agent: ref("scribe") };
const scribe = (cinatra = {}) => node("scribe", "Agent", cinatra);
const holding = (child: ReturnType<typeof flow>, own = {}) => ({
  ...node("branch", "FlowNode"), subflow: ref("child"), $referenced_components: { child, ...own },
});

describe("rewriteStep", () => {
  it.each([
    ["a model step", draft],
    ["a bridge step", bridge],
    ["an agent step", byAgent],
  ])("accepts %s", (_label, writer) => {
    expect(checkRewriteSteps(flow([writer, file]), { scribe: scribe() })).toEqual({ ok: true });
  });
  it.each(["artifact_image_generate", "artifact_page_capture"])("takes a %s step for a filing step", (tool) => {
    expect(checkRewriteSteps(flow([draft, { ...file, data: { tool } }]))).toEqual({ ok: true });
  });
  it("reads a data block written as a JSON string", () => {
    const written = { ...file, data: JSON.stringify(file.data) };
    expect(checkRewriteSteps(flow([draft, written]))).toEqual({ ok: true });
  });
  it("refuses a declaration on a step that files nothing", () => {
    expect(checkRewriteSteps(flow([draft, { ...file, data: { tool: "read_sheet" } }])))
      .toEqual(invalid("rewriteStep requires a filing tool"));
    expect(checkRewriteSteps(flow([draft, node("note", "LlmNode", { rewriteStep: "draft" })])))
      .toEqual(invalid("rewriteStep requires a filing step", "note"));
  });
  it("refuses a declaration on the agent behind a step", () => {
    const doc = flow([byAgent, { ...file, metadata: { cinatra: {} } }]);
    expect(checkRewriteSteps(doc, { scribe: scribe({ rewriteStep: "missing" }) }))
      .toEqual(invalid("rewriteStep requires a filing step", "scribe"));
  });
  it.each([
    ["missing", "unknown rewriteStep"],
    [" ", "rewriteStep must be a non-empty string"],
    [42, "rewriteStep must be a non-empty string"],
    [null, "rewriteStep must be a non-empty string"],
  ])("refuses invalid rewriteStep %j", (rewriteStep, why) => {
    expect(checkRewriteSteps(flow([draft, declared(rewriteStep)]))).toEqual(invalid(why));
  });
  it("refuses a step that is no model step", () => {
    expect(checkRewriteSteps(flow([node("draft", "ApiNode"), file]))).toEqual(notAModelStep);
  });
  it("refuses a publishing writer", () => {
    expect(checkRewriteSteps(flow([node("draft", "LlmNode", { publishes: true }), file])))
      .toEqual(invalid("rewriteStep publishes"));
    expect(checkRewriteSteps(flow([byAgent, file]), { scribe: scribe({ publishes: true }) }))
      .toEqual(invalid("rewriteStep publishes"));
  });
  // The compile's precedence: the step's own value over the backing agent's.
  it.each([
    [{ requiresApproval: false }, { requiresApproval: true }, true],
    [{ requiresApproval: true }, { requiresApproval: false }, false],
    [{}, { requiresApproval: true }, false],
    [{ hitlOwnedBy: "self" }, { hitlOwnedBy: "childAgent" }, true],
    [{}, { hitlOwnedBy: "childAgent" }, false],
  ])("takes %j on the step over %j on its agent", (own, agent, ok) => {
    const writer = { ...node("draft", "AgentNode", own), agent: ref("scribe") };
    const result = checkRewriteSteps(flow([writer, file]), { scribe: scribe(agent) });
    expect(result).toEqual(ok ? { ok: true } : asks);
  });
  it("reads a step's own definitions before the outer ones", () => {
    const writer = { ...byAgent, $referenced_components: { scribe: scribe({ requiresApproval: true }) } };
    const doc = flow([writer, file]);
    Object.assign(doc.$referenced_components, { scribe: scribe() });
    expect(checkRewriteSteps(doc)).toEqual(asks);
  });
  it("finds a declaration in a flow that the holding node defines itself", () => {
    const doc = flow([holding(flow([node("draft", "ApiNode"), file]))]);
    expect(checkRewriteSteps(doc)).toEqual(notAModelStep);
  });
  it("finds a nested declaration and resolves its writer from the enclosing flow", () => {
    const child = flow([draft, file]);
    Reflect.deleteProperty(child.$referenced_components, "draft");
    const doc = flow([holding(child)]);
    Object.assign(doc.$referenced_components, { draft });
    expect(checkRewriteSteps(doc)).toEqual({ ok: true });
  });
  it.each([
    ["MapNode", (child: ReturnType<typeof flow>) => ({ ...node("each", "MapNode"), subflow: child })],
    ["ParallelFlowNode", (child: ReturnType<typeof flow>) => ({ ...node("each", "ParallelFlowNode"), subflows: [child] })],
    ["PluginCatchExceptionNode", (child: ReturnType<typeof flow>) => ({ ...node("each", "PluginCatchExceptionNode"), flow: child })],
    ["ExtendedFlow", (child: ReturnType<typeof flow>) => ({ ...node("each", "FlowNode"), subflow: { ...child, component_type: "ExtendedFlow" } })],
  ])("reads a declaration inside a %s", (_kind, hold) => {
    expect(checkRewriteSteps(flow([hold(flow([draft, file]))]))).toEqual({ ok: true });
    expect(checkRewriteSteps(flow([hold(flow([node("draft", "ApiNode"), file]))]))).toEqual(notAModelStep);
  });
  it("refuses an ambiguous name across flows", () => {
    const twin = holding(flow([node("draft", "LlmNode")]));
    expect(checkRewriteSteps(flow([draft, file, twin]))).toEqual(invalid("ambiguous rewriteStep"));
  });
  it("refuses a declaration in a graph with a reference that resolves nowhere", () => {
    const doc = flow([draft, file]);
    doc.nodes.push(ref("missing"));
    expect(checkRewriteSteps(doc)).toEqual(unread);
    expect(checkRewriteSteps(flow([byAgent, file]))).toEqual(unread);
  });
  it("leaves a graph without a declaration alone", () => {
    const doc = flow([draft, { ...file, metadata: { cinatra: {} } }]);
    doc.nodes.push(ref("missing"));
    expect(checkRewriteSteps(doc)).toEqual({ ok: true });
  });
});

// The compile and the loader read a reference written as a bare id too.
describe("rewriteStep with references written as bare ids", () => {
  const bareBranch = (subflow: string) => ({ ...node("branch", "FlowNode"), subflow });
  const drafting = (rewriteStep: string) => flow([node("draft", "LlmNode"), declared(rewriteStep)]);
  it("refuses a subflow that resolves nowhere, as the object form is refused", () => {
    expect(checkRewriteSteps(flow([draft, file, bareBranch("missing")]))).toEqual(unread);
  });
  it("checks a declaration in a flow that only the registry holds", () => {
    expect(checkRewriteSteps(flow([bareBranch("child")]), { child: drafting("nowhere") }))
      .toEqual(invalid("unknown rewriteStep"));
    expect(checkRewriteSteps(flow([bareBranch("child")]), { child: drafting("draft") })).toEqual({ ok: true });
  });
  it("counts the steps of a registry flow for an ambiguous name", () => {
    const doc = flow([draft, file, bareBranch("child")]);
    expect(checkRewriteSteps(doc, { child: flow([node("draft", "LlmNode")]) }))
      .toEqual(invalid("ambiguous rewriteStep"));
  });
  it("walks a registry node that a nested flow lists by its bare id", () => {
    const child = flow([draft]);
    (child.nodes as unknown[]).push("each");
    const each = { ...node("each", "FlowNode"), subflow: drafting("nowhere") };
    expect(checkRewriteSteps(flow([holding(child)]), { each })).toEqual(invalid("unknown rewriteStep"));
  });
  it("takes no string in the data of a step for a reference", () => {
    const content = { component_type: "Agent", name: "made up", agent: "the writer", tools: ["web_search"] };
    const written = { ...file, data: { ...file.data, agent: "the writer", tools: ["web_search"], input: { content } } };
    expect(checkRewriteSteps(flow([draft, written]))).toEqual({ ok: true });
  });
  it.each(["Flow", "ExtendedFlow"])("reads no flow, no step and no declaration in a payload shaped like a %s", (kind) => {
    const example = {
      component_type: kind, id: "sample", nodes: ["a", "draft", "ghost"],
      $referenced_components: { ghost: node("ghost", "LlmNode") },
      metadata: { cinatra: { rewriteStep: "nobody" } },
    };
    const writer = { ...draft, data: { example } };
    expect(checkRewriteSteps(flow([writer, file]))).toEqual({ ok: true });
    expect(checkRewriteSteps(flow([writer, declared("ghost")]))).toEqual(invalid("unknown rewriteStep"));
    expect(checkRewriteSteps(flow([{ ...draft, metadata: {}, data: { example } }]))).toEqual({ ok: true });
  });
  it("follows no reference object and reads no definitions in a payload", () => {
    const writes = (example: unknown) => ({ ...draft, data: { example } });
    const dangling = { nodes: [{ $component_ref: "missing" }] };
    expect(checkRewriteSteps(flow([writes(dangling), file]))).toEqual({ ok: true });
    const table = { ghost: { ...node("ghost", "LlmNode"), metadata: { cinatra: { rewriteStep: "nobody" } } } };
    const nodes = [{ $component_ref: "ghost" }];
    const shape = { component_type: "Flow", id: "sample" };
    for (const example of [{ ...shape, $referenced_components: table, nodes }, { ...shape, nodes, $referenced_components: table }])
      expect(checkRewriteSteps(flow([writes(example), file]))).toEqual({ ok: true });
    const inner = { component_type: "Flow", id: "inner", nodes: [{ $component_ref: "g" }], $referenced_components: { g: node("g", "LlmNode") } };
    const held = { $referenced_components: { inner }, use: { $component_ref: "inner" } };
    expect(checkRewriteSteps(flow([writes(held), declared("g")]))).toEqual(invalid("unknown rewriteStep"));
  });
});

describe("walkComponents", () => {
  it("resolves a reference in the nearest definitions", () => {
    const near = node("near", "Agent");
    const value = { $component_ref: "scribe", $referenced_components: { scribe: near } };
    const [first] = [...walkComponents(value, [{ scribe: node("far", "Agent") }], "flow")];
    expect(first.unresolved).toBe(false);
    expect([...walkComponents(value, [{ scribe: node("far", "Agent") }], "flow")].map((w) => w.component.id))
      .not.toContain("far");
  });
  it("marks a reference that resolves nowhere", () => {
    expect([...walkComponents(ref("gone"), [], "flow")].map((w) => w.unresolved)).toEqual([true]);
  });
  it("reads no string as an id below a reference that data makes, and a held component as one", () => {
    const inner = { component_type: "Agent", id: "inner", agent: "the writer" };
    const use = { $component_ref: "inner" };
    const shape = { component_type: "Flow", id: "sample" };
    const unread = (root: unknown) => [...walkComponents(root, [{}], "n")].some((w) => w.unresolved);
    for (const sample of [{ ...shape, $referenced_components: { inner }, use }, { ...shape, use, $referenced_components: { inner } }])
      expect(unread({ component_type: "ApiNode", id: "n", data: { sample } })).toBe(false);
    expect(unread({ component_type: "ApiNode", id: "n", data: { use }, $referenced_components: { inner } })).toBe(true);
  });
});

async function compile(doc: ReturnType<typeof flow>, components = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rewrite-step-"));
  try {
    const packageName = "@paper-town/scribe";
    const oasSourcePath = join(dir, "cinatra", "oas.json");
    const registryPath = join(dir, "components.json");
    mkdirSync(join(dir, "cinatra"));
    writeFileSync(oasSourcePath, JSON.stringify(doc));
    writeFileSync(registryPath, JSON.stringify({ components }));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: packageName, version: "1.0.0", cinatra: { produces } }));
    return await compileOasAgentJson({ packageName, oasSourcePath, registryPath });
  } finally {
    __resetRegistryCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("compileOasAgentJson", () => {
  it("accepts a declaration that names a bridge step", async () => {
    const result = await compile(flow([bridge, file]));
    expect(result.ok ? "ok" : result.error).toBe("ok");
  });
  it("refuses a writer whose registry agent alone asks a person", async () => {
    const result = await compile(flow([byAgent, file]), { scribe: scribe({ requiresApproval: true }) });
    expect(result).toEqual(asks);
  });
  it("leaves a filing without a declaration alone", async () => {
    const result = await compile(flow([bridge, { ...file, metadata: { cinatra: {} } }]));
    expect(result.ok ? "ok" : result.error).toBe("ok");
  });
});
