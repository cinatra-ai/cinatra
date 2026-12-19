/**
 * cinatra#6415 stage 1 — the optional-step declaration in the compiler and the
 * rule check.
 *
 * An agent declares on a step of its own flow `metadata.cinatra.optional`:
 * `{ tolerates, defaults, reason? }`. The compile reads it and refuses every
 * misuse (each with its own code, naming node ids only); a valid declaration on
 * a step of the root flow is carried on the compiled step. Nothing about how a
 * run executes changes in this stage: the loader refuses to mount such a flow
 * (docker/wayflow/tests/test_optional_step_refusal.py).
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/optional-step-declaration-6415.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { checkOptionalSteps, declaresOptionalStep, readOutwardToolNamesFor } from "../validate-oas-runtime-invariants";
import { validateOasAgentJson } from "../validate-agent-json";
import { OUTWARD_EFFECT_TOOL_NAMES } from "@/lib/authz/mcp-boundary";

type Node = Record<string, unknown>;
type Doc = Record<string, unknown>;

const BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const PASSTHROUGH = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const OUTWARD = [...OUTWARD_EFFECT_TOOL_NAMES][0]!;

const DECL = { tolerates: ["could_not_run"], defaults: { cues: "" }, reason: "The page may be down." };

function apiNode(id: string, cinatra?: Record<string, unknown>, extra: Node = {}): Node {
  return {
    component_type: "ApiNode",
    id,
    name: id,
    url: `https://example.invalid/${id}`,
    http_method: "POST",
    data: {},
    outputs: [{ title: id === "read_site" ? "cues" : `${id}_out`, type: "string" }],
    ...(cinatra === undefined ? {} : { metadata: { cinatra } }),
    ...extra,
  };
}

const startNode = (id = "start"): Node => ({ component_type: "StartNode", id, name: id, inputs: [], metadata: { cinatra: { required: [] } } });
const endNode = (id = "end"): Node => ({ component_type: "EndNode", id, name: id, outputs: [] });

/** A linear flow start -> middle... -> end; `dataEdges` are [source, output, destination, input]. */
function buildFlow(opts: {
  id?: string;
  middle: Node[];
  extraRefs?: Record<string, Node>;
  dataEdges?: Array<[string, string, string, string]>;
  extraControl?: Array<[string, string, string?]>;
  rootCinatra?: Record<string, unknown>;
  prefix?: string;
}): Doc {
  const p = opts.prefix ?? "";
  const chain = [startNode(`${p}start`), ...opts.middle, endNode(`${p}end`)];
  const refs: Record<string, Node> = {};
  for (const n of chain) refs[n.id as string] = n;
  Object.assign(refs, opts.extraRefs ?? {});
  const control = chain.slice(1).map((n, i) => ({
    component_type: "ControlFlowEdge",
    name: `e${i}`,
    from_node: { $component_ref: chain[i]!.id as string },
    to_node: { $component_ref: n.id as string },
  }));
  for (const [from, to, branch] of opts.extraControl ?? []) {
    control.push({ component_type: "ControlFlowEdge", name: `x_${from}_${to}`, from_node: { $component_ref: from }, to_node: { $component_ref: to }, ...(branch ? { from_branch: branch } : {}) } as never);
  }
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: opts.id ?? "optional-flow",
    name: opts.id ?? "optional-flow",
    metadata: { cinatra: { type: "flow", ...(opts.rootCinatra ?? {}) } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: chain[0]!.id as string },
    nodes: chain.map((n) => ({ $component_ref: n.id as string })),
    control_flow_connections: control,
    data_flow_connections: (opts.dataEdges ?? []).map(([s, o, d, i]) => ({
      component_type: "DataFlowEdge",
      name: `${s}_${o}_${d}_${i}`,
      source_node: { $component_ref: s },
      source_output: o,
      destination_node: { $component_ref: d },
      destination_input: i,
    })),
    $referenced_components: refs,
  };
}

/** A read-only step `read_site` whose `cues` output the next step `use_cues` reads. */
function flowWithOptional(optional: unknown = DECL, cinatra: Record<string, unknown> = {}, readSite?: Node): Doc {
  return buildFlow({
    middle: [readSite ?? apiNode("read_site", { riskClass: "read_only", optional, ...cinatra }), apiNode("use_cues")],
    dataEdges: [["read_site", "cues", "use_cues", "cues"]],
  });
}

/** A root FlowNode `site_flow` wrapping a child flow (kept in the root refs) whose steps are `inner`. */
function flowNodeAround(inner: Node[], cinatra: Record<string, unknown>, innerEdges: Array<[string, string, string, string]> = []): Doc {
  const child = buildFlow({ id: "child_flow", middle: inner, prefix: "child_", dataEdges: innerEdges });
  (child as { outputs: unknown[] }).outputs = [{ title: "cues", type: "string" }];
  return buildFlow({
    middle: [
      { component_type: "FlowNode", id: "site_flow", name: "site_flow", subflow: { $component_ref: "child_flow" }, metadata: { cinatra } },
      apiNode("use_cues"),
    ],
    extraRefs: { child_flow: child },
    dataEdges: [["site_flow", "cues", "use_cues", "cues"]],
  });
}

let tempDir: string;
beforeEach(() => {
  __resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "oas6415-"));
});
afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

async function compile(doc: Doc) {
  const p = path.join(tempDir, "agent.json");
  writeFileSync(p, JSON.stringify(doc, null, 2));
  return compileOasAgentJson({ packageName: "@cinatra-ai/optional-fixture-agent", oasSourcePath: p, registryPath: path.join(tempDir, "components.json") });
}
async function compiled(doc: Doc) {
  const res = await compile(doc);
  expect(res.ok, res.ok ? "" : res.error).toBe(true);
  if (!res.ok) throw new Error("unreachable");
  return res.value;
}
async function compileError(doc: Doc): Promise<string> {
  const res = await compile(doc);
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error("unreachable");
  return res.error;
}
const check = (doc: Doc) => {
  const res = checkOptionalSteps(doc, OUTWARD_EFFECT_TOOL_NAMES);
  return res.ok ? "ok" : res.error;
};

describe("cinatra#6415 — a valid declaration compiles and is carried on the compiled step", () => {
  it("a root FlowNode step carries tolerates, defaults and reason; the other steps carry nothing", async () => {
    const decl = { tolerates: ["reported_failure", "could_not_run"], defaults: { cues: "none" }, reason: "A page that cannot be read gives no cues." };
    const value = await compiled(flowNodeAround([apiNode("read", { riskClass: "read_only" })], { riskClass: "read_only", optional: decl }));
    const steps = value.approvalPolicy.steps;
    const site = steps.find((s) => s.name === "site_flow");
    // The kinds are kept in their fixed order, whatever order the author wrote.
    expect(site?.optional).toEqual({ tolerates: ["could_not_run", "reported_failure"], defaults: { cues: "none" }, reason: decl.reason });
    expect(steps.filter((s) => s.optional !== undefined)).toHaveLength(1);
  });

  it("a declaration on a root ApiNode and on a step of a nested child flow compiles", async () => {
    await compiled(flowWithOptional());
    // The child's own declaration, judged within the child's flow (its own edges and data edges).
    const inner = apiNode("read_site", { riskClass: "read_only", optional: { tolerates: ["could_not_run"], defaults: { cues: "" } } });
    const doc = flowNodeAround([inner, apiNode("child_use")], { riskClass: "read_only" }, [["read_site", "cues", "child_use", "cues"]]);
    const value = await compiled(doc);
    // A nested declaration is checked, and no compiled step (the root's steps) carries it.
    expect(value.approvalPolicy.steps.every((s) => s.optional === undefined)).toBe(true);
  });

  it("a flow with no declaration compiles as before and never reads the outward set", async () => {
    const doc = buildFlow({ middle: [apiNode("read_site"), apiNode("use_cues")] });
    expect(declaresOptionalStep(doc)).toBe(false);
    expect(await readOutwardToolNamesFor(doc)).toBeUndefined();
    const value = await compiled(doc);
    expect(JSON.stringify(value.approvalPolicy.steps)).not.toContain("optional");
  });

  it("the publish stop is not bypassed: the next step of an optional step stays a publishing step", async () => {
    const publish = apiNode("publish", { riskClass: "write", publishes: true }, { url: BRIDGE });
    const doc = buildFlow({
      middle: [apiNode("read_site", { riskClass: "read_only", optional: DECL }), publish],
      dataEdges: [["read_site", "cues", "publish", "cues"]],
    });
    const value = await compiled(doc);
    // The run continues at the normal next step, which is the publishing step: the
    // loader puts its stop in front of it (test_optional_step_refusal.py shows the edge).
    expect(value.publishingSteps).toEqual(["publish"]);
  });
});

describe("cinatra#6415 — OPTIONAL_MALFORMED: only the exact shape", () => {
  it.each([
    ["not an object", true],
    ["a list", [DECL]],
    ["an unknown key", { ...DECL, branch: "next" }],
    ["no tolerates", { defaults: {} }],
    ["an empty tolerates", { tolerates: [], defaults: {} }],
    ["an unknown kind", { tolerates: ["could_not_run", "timeout"], defaults: {} }],
    ["a kind twice", { tolerates: ["could_not_run", "could_not_run"], defaults: {} }],
    ["without could_not_run", { tolerates: ["reported_failure"], defaults: {} }],
    ["no defaults", { tolerates: ["could_not_run"] }],
    ["defaults as a list", { tolerates: ["could_not_run"], defaults: [] }],
    ["an empty reason", { tolerates: ["could_not_run"], defaults: {}, reason: " " }],
    ["a reason over 200 characters", { tolerates: ["could_not_run"], defaults: {}, reason: "x".repeat(201) }],
    ["a reason that is no text", { tolerates: ["could_not_run"], defaults: {}, reason: 3 }],
  ])("%s refuses", async (_label, optional) => {
    const error = await compileError(flowWithOptional(optional));
    expect(error).toMatch(/^OPTIONAL_MALFORMED: node "read_site"/);
  });
});

describe("cinatra#6415 — OPTIONAL_MISPLACED", () => {
  it("on the flow root", async () => {
    expect(await compileError(buildFlow({ middle: [apiNode("a")], rootCinatra: { optional: DECL } }))).toMatch(/^OPTIONAL_MISPLACED: the flow root/);
  });
  it("on a component no flow lists as a node", async () => {
    const doc = buildFlow({ middle: [apiNode("a")], extraRefs: { loose: apiNode("loose", { riskClass: "read_only", optional: DECL }) } });
    expect(await compileError(doc)).toMatch(/^OPTIONAL_MISPLACED: node "loose" .*no flow lists it/);
  });
  it("on a node that is not an ApiNode, AgentNode or FlowNode", async () => {
    const doc = buildFlow({ middle: [apiNode("a")] });
    ((doc.$referenced_components as Record<string, Node>).end as Node).metadata = { cinatra: { optional: DECL } };
    expect(check(doc)).toMatch(/^OPTIONAL_MISPLACED: node "end" .*only an ApiNode, AgentNode or FlowNode/);
  });
});

describe("cinatra#6415 — OPTIONAL_PUBLISHES", () => {
  it("on a node that publishes", async () => {
    const doc = flowWithOptional(DECL, { publishes: true }, apiNode("read_site", { riskClass: "read_only", optional: DECL, publishes: true }, { url: BRIDGE }));
    expect(await compileError(doc)).toMatch(/^OPTIONAL_PUBLISHES: node "read_site"/);
  });
  it("with a publishing node inside it", () => {
    const doc = flowNodeAround([apiNode("read", { riskClass: "read_only", publishes: true })], { riskClass: "read_only", optional: DECL });
    expect(check(doc)).toMatch(/^OPTIONAL_PUBLISHES: node "site_flow" .*node "read" inside it/);
  });
});

describe("cinatra#6415 — OPTIONAL_NOT_READ_ONLY", () => {
  it("the node does not declare riskClass read_only", async () => {
    expect(await compileError(flowWithOptional(DECL, { riskClass: "write" }))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "read_site" .*riskClass "read_only"/);
    const bare = apiNode("read_site", { optional: DECL });
    expect(await compileError(flowWithOptional(DECL, {}, bare))).toMatch(/^OPTIONAL_NOT_READ_ONLY/);
  });
  it("a node inside it declares another risk class", async () => {
    const doc = flowNodeAround([apiNode("save", { riskClass: "write" })], { riskClass: "read_only", optional: DECL });
    expect(await compileError(doc)).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "save" inside node "site_flow"/);
  });
  it("a model step inside it lists a tool of core's outward set", async () => {
    const model = apiNode("think", { riskClass: "read_only", tools: ["web_search", OUTWARD] }, { url: BRIDGE });
    const doc = flowNodeAround([model], { riskClass: "read_only", optional: DECL });
    expect(await compileError(doc)).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "think" inside node "site_flow" names a tool that acts outward/);
    // A tool outside the set is fine.
    (model.metadata as { cinatra: { tools: string[] } }).cinatra.tools = ["web_search"];
    await compiled(doc);
  });
  it("a passthrough step inside it calls an outward tool or writes", async () => {
    const send = apiNode("send", { riskClass: "read_only" }, { url: PASSTHROUGH, data: { tool: OUTWARD } });
    expect(await compileError(flowNodeAround([send], { riskClass: "read_only", optional: DECL }))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "send"/);
    const save = apiNode("save", { riskClass: "read_only" }, { url: PASSTHROUGH, data: { tool: "objects_save" } });
    expect(await compileError(flowNodeAround([save], { riskClass: "read_only", optional: DECL }))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "save" .*passthrough step that writes/);
    const read = apiNode("read", { riskClass: "read_only" }, { url: PASSTHROUGH, data: { tool: "artifact_content_read" } });
    await compiled(flowNodeAround([read], { riskClass: "read_only", optional: DECL }));
  });
  it("without core's outward set, a step that names a tool is refused (fail closed)", () => {
    const read = apiNode("read", { riskClass: "read_only" }, { url: PASSTHROUGH, data: { tool: "artifact_content_read" } });
    const doc = flowNodeAround([read], { riskClass: "read_only", optional: DECL });
    const without = checkOptionalSteps(doc, undefined);
    expect(without.ok ? "ok" : without.error).toMatch(/^OPTIONAL_NOT_READ_ONLY: .*outward tool set was not given/);
    expect(check(doc)).toBe("ok");
  });
});

describe("cinatra#6415 — OPTIONAL_WAITS", () => {
  it("an input message inside it", () => {
    const ask: Node = { component_type: "InputMessageNode", id: "ask", name: "ask", outputs: [{ title: "answer", type: "string" }] };
    expect(check(flowNodeAround([ask], { riskClass: "read_only", optional: DECL }))).toMatch(/^OPTIONAL_WAITS: node "ask" inside node "site_flow" asks a person/);
  });
  it("an agent step that asks for approval or hands its questions to a child", () => {
    for (const cinatra of [{ requiresApproval: true }, { hitlOwnedBy: "childAgent" }]) {
      const agent: Node = { component_type: "AgentNode", id: "child", name: "child", agent: { $component_ref: "x" }, metadata: { cinatra: { riskClass: "read_only", ...cinatra } } };
      expect(check(flowNodeAround([agent], { riskClass: "read_only", optional: DECL }))).toMatch(/^OPTIONAL_WAITS: node "child"/);
    }
  });
  it("a context step or a trigger wait inside it", () => {
    const ctx: Node = { component_type: "FlowNode", id: "ctx", name: "ctx", subflow: { $component_ref: "nowhere" }, metadata: { cinatra: { purpose: "author-placed-context-resolution-for-slot1" } } };
    expect(check(flowNodeAround([ctx], { riskClass: "read_only", optional: DECL }))).toMatch(/^OPTIONAL_WAITS: node "ctx" .*context step/);
    const wait: Node = { component_type: "TriggerWaitNode", id: "wait", name: "wait", outputs: [] };
    expect(check(flowNodeAround([wait], { riskClass: "read_only", optional: DECL }))).toMatch(/^OPTIONAL_WAITS: node "wait" .*trigger/);
  });
});

describe("cinatra#6415 — OPTIONAL_NEXT_STEP: exactly one normal next step", () => {
  it("a step with a second outgoing branch is refused", async () => {
    const doc = buildFlow({
      middle: [apiNode("read_site", { riskClass: "read_only", optional: DECL }), apiNode("use_cues")],
      dataEdges: [["read_site", "cues", "use_cues", "cues"]],
      extraControl: [["read_site", "end", "failed"]],
    });
    expect(await compileError(doc)).toMatch(/^OPTIONAL_NEXT_STEP: node "read_site" .*has 2 outgoing control edges/);
  });
});

describe("cinatra#6415 — OPTIONAL_DEFAULTS", () => {
  it("an output a data edge reads has no default", async () => {
    expect(await compileError(flowWithOptional({ tolerates: ["could_not_run"], defaults: {} }))).toMatch(/^OPTIONAL_DEFAULTS: node "read_site" has an output that a data edge reads/);
  });
  it("a default for an output the step does not have", async () => {
    expect(await compileError(flowWithOptional({ tolerates: ["could_not_run"], defaults: { cues: "", colour: "" } }))).toMatch(/^OPTIONAL_DEFAULTS: .*an output the step does not have/);
  });
  it("a default that does not validate against its output's schema", async () => {
    expect(await compileError(flowWithOptional({ tolerates: ["could_not_run"], defaults: { cues: 3 } }))).toMatch(/^OPTIONAL_DEFAULTS: .*does not validate/);
  });
  it("a FlowNode without outputs of its own takes its child flow's outputs", async () => {
    await compiled(flowNodeAround([apiNode("read", { riskClass: "read_only" })], { riskClass: "read_only", optional: { tolerates: ["could_not_run"], defaults: { cues: "" } } }));
  });
});

describe("cinatra#6415 — the rule check of a proposed agent reports the same refusals", () => {
  it("validateOasAgentJson carries the compile's code; a valid declaration adds nothing", () => {
    const outward = { outwardToolNames: OUTWARD_EFFECT_TOOL_NAMES };
    expect(validateOasAgentJson(flowWithOptional({ tolerates: ["could_not_run"], defaults: {} }), outward).join("\n")).toContain("OPTIONAL_DEFAULTS: node \"read_site\"");
    expect(validateOasAgentJson(flowWithOptional(DECL, { riskClass: "write" }), outward).join("\n")).toContain("OPTIONAL_NOT_READ_ONLY");
    expect(validateOasAgentJson(flowWithOptional(DECL), outward).filter((e) => e.startsWith("OPTIONAL_"))).toEqual([]);
  });
  it("a message names node ids only, never a value the pack wrote", async () => {
    const error = await compileError(flowWithOptional({ tolerates: ["could_not_run"], defaults: { cues: "secret-looking-value" }, reason: "x".repeat(300) }));
    expect(error).not.toContain("secret-looking-value");
    expect(error).not.toContain("xxxx");
  });
});
