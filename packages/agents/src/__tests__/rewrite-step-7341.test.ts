import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkRewriteSteps, HOST_PASSTHROUGH_URL } from "../artifact-binding";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";

const ref = ($component_ref: string) => ({ $component_ref });
const node = (id: string, component_type: string, cinatra = {}) => ({
  id, name: id, component_type, metadata: { cinatra }, inputs: [], outputs: [],
});
const edge = (from: string, to: string, input = "body", output = "text") => ({
  component_type: "DataFlowEdge", name: `${from}_${to}_${input}`,
  source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input,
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
const direct = edge("draft", "file");
function flow(steps: { id: string; [key: string]: unknown }[], edges = [direct]) {
  const nodes = [node("start", "StartNode"), ...steps, node("end", "EndNode")];
  return {
    component_type: "Flow", id: "sheets", name: "Sheets", agentspec_version: "26.1.0",
    metadata: { cinatra: { type: "leaf", produces } }, inputs: [], outputs: [],
    nodes: nodes.map(({ id }) => ref(id)), start_node: ref("start"),
    $referenced_components: Object.fromEntries(nodes.map((n) => [n.id, n])),
    data_flow_connections: edges,
    control_flow_connections: nodes.slice(1).map(({ id }, i) => ({
      component_type: "ControlFlowEdge", name: `to_${id}`, from_node: ref(nodes[i].id), to_node: ref(id),
    })),
  };
}
const invalid = (why: string) => ({ ok: false, error: `REWRITE_STEP_INVALID: ${why} (node "file")` });
const notFed = invalid("rewriteStep does not feed input.content");
const notAModelStep = invalid("rewriteStep must name a model step");
const unread = invalid("graph cannot be read whole");
const read = node("check", "ApiNode");
const via = [edge("draft", "check"), edge("check", "file")];
const bridge = {
  ...node("draft", "ApiNode", { requiresApproval: true }),
  url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {},
  outputs: [{ title: "text", type: "string" }],
};
const branch = { ...node("branch", "FlowNode"), subflow: flow([], [edge("start", "end", "text", "body")]) };

describe("rewriteStep", () => {
  it("accepts a direct edge", () => {
    expect(checkRewriteSteps(flow([draft, file]))).toEqual({ ok: true });
  });
  it("accepts a check between writing and filing", () => {
    expect(checkRewriteSteps(flow([draft, read, file], via))).toEqual({ ok: true });
  });
  it("crosses both boundaries only on the matching ports", () => {
    const build = (input: string) => flow([draft, branch, file], [
      edge("draft", "branch", input), edge("branch", "file"),
    ]);
    expect(checkRewriteSteps(build("body"))).toEqual({ ok: true });
    expect(checkRewriteSteps(build("other"))).toEqual(notFed);
  });
  it("reads a list from the first name of a filtered expression", () => {
    const input = { content: "{{ bundle.items | tojson }}", memberContentField: "text", memberTitleField: "heading" };
    expect(checkRewriteSteps(flow([draft, { ...file, data: { ...file.data, input } }], [
      edge("draft", "file", "bundle"),
    ]))).toEqual({ ok: true });
  });
  it.each(["{{- draft }}", "{{{ draft }}"])("reads %s and ignores a commented variable", (expression) => {
    const input = { content: "{# {{ other }} #}" + expression };
    const filing = { ...file, data: { ...file.data, input } };
    const build = (port: string) => flow([draft, filing], [edge("draft", "file", port)]);
    expect(checkRewriteSteps(build("draft"))).toEqual({ ok: true });
    expect(checkRewriteSteps(build("other"))).toEqual(notFed);
  });
  it.each(["{{#", "{{ a "])("finishes with 200000 unclosed %s openers", (opener) => {
    const input = { content: opener.repeat(200_000) };
    const doc = flow([draft, { ...file, data: { ...file.data, input } }]);
    expect(() => checkRewriteSteps(doc)).not.toThrow();
  });
  it("reads the image prompt and ignores commented hints", () => {
    const build = (prompt: string) => flow([draft, {
      ...file, data: { tool: "artifact_image_generate", input: { prompt } },
    }], [edge("draft", "file", "image")]);
    expect(checkRewriteSteps(build("{# hint: {{ image }} #}{{ image.prompt }}"))).toEqual({ ok: true });
    expect(checkRewriteSteps(build("{# hint: {{ image }} #}fixed"))).toEqual(invalid("rewriteStep does not feed input.prompt"));
  });
  it("reads the page URL", () => {
    const page = { ...file, data: { tool: "artifact_page_capture", input: { url: "{{ body }}" } } };
    expect(checkRewriteSteps(flow([draft, page]))).toEqual({ ok: true });
  });
  it("refuses a declaration on a non-filing node", () => {
    expect(checkRewriteSteps(flow([draft, { ...file, data: { tool: "read_sheet" } }])))
      .toEqual(invalid("rewriteStep requires a filing tool"));
  });
  it.each([
    ["missing", "unknown rewriteStep"],
    [" ", "rewriteStep must be a non-empty string"],
    [42, "rewriteStep must be a non-empty string"],
    [null, "rewriteStep must be a non-empty string"],
  ])("refuses invalid rewriteStep %j", (rewriteStep, why) => {
    expect(checkRewriteSteps(flow([draft, { ...file, metadata: { cinatra: { rewriteStep } } }]))).toEqual(invalid(why));
  });
  it("refuses a read step", () => {
    expect(checkRewriteSteps(flow([node("draft", "ApiNode"), file]))).toEqual(notAModelStep);
  });
  it("refuses a publishing writer", () => {
    expect(checkRewriteSteps(flow([node("draft", "LlmNode", { publishes: true }), file])))
      .toEqual(invalid("rewriteStep publishes"));
  });
  it("refuses a writer feeding only the title", () => {
    const input = { ...file.data.input, title: "{{ heading }}" };
    expect(checkRewriteSteps(flow([draft, { ...file, data: { ...file.data, input } }], [
      edge("draft", "file", "heading"),
    ]))).toEqual(notFed);
  });
  it("refuses literal content", () => {
    const input = { ...file.data.input, content: "fixed" };
    expect(checkRewriteSteps(flow([draft, { ...file, data: { ...file.data, input } }]))).toEqual(notFed);
  });
  it("refuses an intervening publisher even with another direct path", () => {
    const publish = node("check", "ApiNode", { publishes: true });
    expect(checkRewriteSteps(flow([draft, publish, file], [direct, ...via])))
      .toEqual(invalid("a step between rewriteStep and filing publishes"));
  });
  it("finds a nested declaration and resolves its writer from the enclosing flow", () => {
    const child = flow([draft, file]);
    Reflect.deleteProperty(child.$referenced_components, "draft");
    const doc = flow([{ ...branch, subflow: child }], []);
    Object.assign(doc.$referenced_components, { draft });
    expect(checkRewriteSteps(doc)).toEqual({ ok: true });
    Object.assign(doc.$referenced_components, { draft: node("draft", "ApiNode") });
    expect(checkRewriteSteps(doc)).toEqual(notAModelStep);
  });
  it("refuses a shared sub-flow", () => {
    const call = { ...branch, subflow: ref("shared") };
    const doc = flow([draft, file, call, { ...call, id: "again" }]);
    Object.assign(doc.$referenced_components, { shared: branch.subflow });
    expect(checkRewriteSteps(doc)).toEqual(invalid("sub-flow used more than once"));
  });
  it("defers unresolved sub-flow errors until a declaration opts in", () => {
    const call = { ...branch, subflow: ref("missing") };
    expect(checkRewriteSteps(flow([call], []))).toEqual({ ok: true });
    expect(checkRewriteSteps(flow([draft, file, call]))).toEqual(invalid("unresolved sub-flow"));
  });
  it("refuses an ambiguous name across flows", () => {
    const nested = { ...branch, subflow: flow([draft], []) };
    expect(checkRewriteSteps(flow([draft, file, nested]))).toEqual(invalid("ambiguous rewriteStep"));
  });
  it.each(["/api/llm-bridge", "https://app.example/api/llm-bridge"])("takes a bridge step at %s for a model step", (url) => {
    expect(checkRewriteSteps(flow([{ ...bridge, url }, file]))).toEqual({ ok: true });
  });

  // Every variable a template reads is an input of the filing step, not only the first.
  const written = (content: string) => ({ ...file, data: { ...file.data, input: { ...file.data.input, content } } });
  const feeding = (content: string) => flow([draft, written(content)], [edge("draft", "file", "draft")]);
  it.each([
    "{{ heading ~ draft }}",
    "{{ heading }} {{ items | join(draft) }}",
    "{{ {\"a\": draft}[\"a\"] }}",
  ])("reads every variable of %s", (content) => {
    expect(checkRewriteSteps(feeding(content))).toEqual({ ok: true });
  });
  it.each([
    "{{ body | draft }}",
    "{{ body.draft }}",
    "{{ body is draft }}",
    "{{ body is not draft }}",
    "{{ body ~ \"draft }}\" }}",
    "{{ range(draft=1) }}{{ body }}",
  ])("takes no variable from a name or string in %s", (content) => {
    expect(checkRewriteSteps(feeding(content))).toEqual(notFed);
  });
  // A statement can bind a name of the text (the first case files items, not draft), so such a text is not read.
  it.each([
    "{% for draft in items %}{{ draft }}{% endfor %}",
    "{% set draft = body %}{{ draft }}",
    "{% with draft = body %}{{ draft }}{% endwith %}",
    "{% macro show(draft) %}{{ draft }}{% endmacro %}{{ show(body) }}",
    "{% raw %}{{ draft }}{% endraw %}",
    "{%- if draft -%}fixed{% endif %}",
  ])("refuses the filing text %s", (content) => {
    expect(checkRewriteSteps(feeding(content))).toEqual(invalid("filing text with a template statement cannot be read"));
  });
  it("reads a text whose only statement stands in a comment", () => {
    expect(checkRewriteSteps(feeding("{# {% if x %} #}{{ draft }}"))).toEqual({ ok: true });
  });
  it("reads an edge written as a reference to one defined beside it", () => {
    const base = flow([draft, file], []);
    const doc = { ...base, data_flow_connections: [ref("fed")],
      $referenced_components: { ...base.$referenced_components, fed: edge("draft", "file") } };
    expect(checkRewriteSteps(doc)).toEqual({ ok: true });
    expect(checkRewriteSteps({ ...doc, data_flow_connections: [ref("gone")] })).toEqual(invalid("unresolved data edge node"));
  });
  const model = node("m", "OpenAiConfig");
  const byAgent = { ...node("draft", "AgentNode"), agent: ref("scribe") };
  const scribe = (more: object) => ({ scribe: { ...node("scribe", "Agent"), ...more } });
  it.each([
    ["an agent's model defined beside the agent", byAgent, { ...scribe({ llm_config: ref("m") }), m: model }, true],
    ["an agent's model defined in the agent itself", byAgent, scribe({ llm_config: ref("m"), $referenced_components: { m: model } }), true],
    ["an agent's model defined nowhere", byAgent, scribe({ llm_config: ref("m") }), false],
    ["an agent's model named by a bare id that is defined nowhere", byAgent, scribe({ llm_config: "m" }), false],
    ["a model step's model defined nowhere", { ...draft, llm_config: ref("m") }, {}, false],
  ])("takes a writer with %s", (_label, writer, registry, ok) => {
    expect(checkRewriteSteps(flow([writer, file]), registry)).toEqual(ok ? { ok: true } : invalid("unresolved model"));
  });
  it("follows a publishing path through a later name of an expression", () => {
    const publish = node("send", "ApiNode", { publishes: true });
    const doc = flow([draft, publish, written("{{ heading ~ body }}")],
      [edge("draft", "file", "heading"), edge("draft", "send"), edge("send", "file")]);
    expect(checkRewriteSteps(doc)).toEqual(invalid("a step between rewriteStep and filing publishes"));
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
    const result = checkRewriteSteps(flow([writer, file]), { scribe: node("scribe", "Agent", agent) });
    expect(result).toEqual(ok ? { ok: true } : invalid("rewriteStep asks for human input"));
  });

  // The other nodes that hold flows: a declaration inside them is read; how their ports map to the flow around them is
  // not known here, so no data path is followed through them.
  const holders = [
    ["MapNode", (child: ReturnType<typeof flow>) => ({ ...node("each", "MapNode"), subflow: child })],
    ["ParallelFlowNode", (child: ReturnType<typeof flow>) => ({ ...node("each", "ParallelFlowNode"), subflows: [child] })],
    ["PluginCatchExceptionNode", (child: ReturnType<typeof flow>) => ({ ...node("each", "PluginCatchExceptionNode"), flow: child })],
  ] as const;
  it.each(holders)("reads a declaration inside a %s", (_kind, hold) => {
    expect(checkRewriteSteps(flow([hold(flow([draft, file]))], []))).toEqual({ ok: true });
    expect(checkRewriteSteps(flow([hold(flow([node("draft", "ApiNode"), file]))], []))).toEqual(notAModelStep);
  });
  it.each(holders)("follows no data path into or out of a %s", (_kind, hold) => {
    const filingInside = flow([draft, hold(flow([file], [edge("start", "file")]))], [edge("draft", "each")]);
    expect(checkRewriteSteps(filingInside)).toEqual(unread);
    const writerInside = flow([hold(flow([draft], [edge("draft", "end")])), file], [edge("each", "file")]);
    expect(checkRewriteSteps(writerInside)).toEqual(unread);
    const between = flow([draft, hold(flow([node("send", "ApiNode", { publishes: true })], [])), file],
      [edge("draft", "each"), edge("each", "file")]);
    expect(checkRewriteSteps(between)).toEqual(unread);
  });
  it("refuses a node that holds no flow it should", () => {
    expect(checkRewriteSteps(flow([draft, file, node("each", "ParallelFlowNode")]))).toEqual(invalid("unresolved sub-flow"));
  });

  it("refuses an unresolved node elsewhere in the graph", () => {
    const doc = flow([draft, file]);
    doc.nodes.push(ref("missing"));
    expect(checkRewriteSteps(doc)).toEqual(invalid("unresolved node"));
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
  it("accepts later approval of a bridge result", async () => {
    const result = await compile(flow([bridge, file]));
    expect(result.ok ? "ok" : result.error).toBe("ok");
  });
  it("refuses a writer whose registry agent alone asks a person", async () => {
    const writer = { ...node("draft", "AgentNode"), agent: ref("scribe") };
    const result = await compile(flow([writer, file]), { scribe: node("scribe", "Agent", { requiresApproval: true }) });
    expect(result).toEqual(invalid("rewriteStep asks for human input"));
  });
  it("leaves a filing without a declaration alone", async () => {
    const result = await compile(flow([bridge, { ...file, metadata: { cinatra: {} } }]));
    expect(result.ok ? "ok" : result.error).toBe("ok");
  });
});
