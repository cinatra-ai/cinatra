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
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import {
  checkOptionalSteps,
  declaresOptionalStep,
  findOptionalStepToolLimit,
  readOptionalStepToolReadingsFor,
  type OptionalStepToolReadings,
} from "../validate-oas-runtime-invariants";
import { validateOasAgentJson } from "../validate-agent-json";
import { readTrustedOptionalStepToolLimit } from "../agent-run-serde";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

// The host's registration pass does not load under this package's aliases; the reading over the real pass is held by
// src/lib/authz/__tests__/send-tools-carry-recorded-decision.test.ts.
vi.mock("@/lib/extension-self-mcp", () => ({ readDeclaredStepOf: async () => null, readOutwardToolNames: async () => new Set<string>() }));

type Node = Record<string, unknown>;
type Doc = Record<string, unknown>;

const BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const PASSTHROUGH = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
/** A tool of core whose registration states that it acts outward. */
const OUTWARD = Object.keys(AGENT_BUILDER_TOOL_META).find((name) => AGENT_BUILDER_TOOL_META[name]!.outward !== undefined)!;

const DECL = { tolerates: ["could_not_run"], defaults: { cues: "" }, reason: "The page may be down." };

function apiNode(id: string, cinatra?: Record<string, unknown>, extra: Node = {}): Node {
  return {
    component_type: "ApiNode",
    id,
    name: id,
    url: `https://example.invalid/${id}`,
    http_method: "GET",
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
// Core's real readings (the outward set and the inventory's classifications), loaded as the compile loads them.
let READINGS: OptionalStepToolReadings;
beforeAll(async () => {
  // A reader that is missing (before this change) fails each test on its own, not the whole file.
  try {
    READINGS = (await readOptionalStepToolReadingsFor(flowWithOptional()))!;
  } catch {
    // each test that needs READINGS fails
  }
});
const check = (doc: Doc) => {
  const res = checkOptionalSteps(doc, READINGS);
  return res.ok ? "ok" : res.error;
};
/** A model step with the given tool list (undefined: no `tools` key). */
const modelStep = (id: string, tools?: unknown): Node =>
  apiNode(id, { riskClass: "read_only", ...(tools === undefined ? {} : { tools }) }, { url: BRIDGE, http_method: "POST" });
const passthroughStep = (id: string, tool?: unknown): Node =>
  apiNode(id, { riskClass: "read_only" }, { url: PASSTHROUGH, http_method: "POST", data: tool === undefined ? {} : { tool } });
const optionalAround = (inner: Node[], cinatra: Record<string, unknown> = {}) =>
  flowNodeAround(inner, { riskClass: "read_only", optional: DECL, ...cinatra });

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
    expect(await readOptionalStepToolReadingsFor(doc)).toBeUndefined();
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
  it("on a node that is not an ApiNode or a FlowNode, an AgentNode included", async () => {
    const doc = buildFlow({ middle: [apiNode("a")] });
    ((doc.$referenced_components as Record<string, Node>).end as Node).metadata = { cinatra: { optional: DECL } };
    expect(check(doc)).toMatch(/^OPTIONAL_MISPLACED: node "end" .*only an ApiNode or a FlowNode/);
    const agent: Node = { component_type: "AgentNode", id: "read_site", name: "read_site", agent: { $component_ref: "x" }, outputs: [{ title: "cues", type: "string" }], metadata: { cinatra: { riskClass: "read_only", optional: DECL } } };
    expect(check(flowWithOptional(DECL, {}, agent))).toMatch(/^OPTIONAL_MISPLACED: node "read_site" .*child agent cannot be read/);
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

describe("cinatra#6415 — OPTIONAL_NOT_READ_ONLY (fail closed: what cannot be proven to only read)", () => {
  it("the node does not declare riskClass read_only", async () => {
    expect(await compileError(flowWithOptional(DECL, { riskClass: "write" }))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "read_site" .*riskClass "read_only"/);
    const bare = apiNode("read_site", { optional: DECL });
    expect(await compileError(flowWithOptional(DECL, {}, bare))).toMatch(/^OPTIONAL_NOT_READ_ONLY/);
  });
  it("a node inside it declares another risk class", async () => {
    expect(await compileError(optionalAround([apiNode("save", { riskClass: "write" })]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "save" inside node "site_flow"/);
  });
  it("a model step without a tool list: at the step itself and inside an optional FlowNode", async () => {
    const own = modelStep("read_site");
    (own.metadata as { cinatra: Record<string, unknown> }).cinatra.optional = DECL;
    expect(await compileError(flowWithOptional(DECL, {}, own))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "read_site" is a model step that declares no valid tool list/);
    expect(await compileError(optionalAround([modelStep("think")]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "think" inside node "site_flow" is a model step that declares no valid tool list/);
  });
  it("a model step with an invalid tool list is refused; an empty list is accepted", () => {
    expect(check(optionalAround([modelStep("think", ["Not A Name"])]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "think" .*no valid tool list/);
    expect(check(optionalAround([modelStep("think", "objects_get")]))).toMatch(/no valid tool list/);
    expect(check(optionalAround([modelStep("think", [])]))).toBe("ok");
  });
  it("a model step's tools: outward, a write by name, a non-read or unclassified action are refused; a read is accepted", async () => {
    expect(await compileError(optionalAround([modelStep("think", [OUTWARD])]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "think" inside node "site_flow" names a tool that core does not classify as a read/);
    for (const tool of ["objects_save", "dashboards_create", "made_up_connector_post", "made_up_connector_lookup"]) {
      expect(check(optionalAround([modelStep("think", [tool])]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "think" .*does not classify as a read/);
    }
    await compiled(optionalAround([modelStep("think", ["objects_get"])]));
  });
  // red-first-pin: a built-in kind that runs code or touches files cannot be named by a model step in an optional step
  it("a built-in kind that runs code or touches files cannot be named by a model step in an optional step", async () => {
    // So its list never meets a served tool of the container's name, and it is never offered the sandbox (cinatra#6457).
    for (const tool of ["container_skills", "sandbox_execution", "shell"]) {
      for (const tools of [[tool], ["objects_get", tool]]) {
        expect(await compileError(optionalAround([modelStep("think", tools)])), tool).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "think" .*does not classify as a read/);
      }
    }
  });
  it("a passthrough step: outward, writes, other actions, an unreadable or missing tool are refused; a read is accepted", async () => {
    expect(await compileError(optionalAround([passthroughStep("send", OUTWARD)]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "send" .*not classify as a read/);
    for (const tool of ["objects_save", "trigger_config_set", "dashboards_create", "artifact_image_generate", "extension_tool", "run_refuse", "{{ tool }}"]) {
      expect(check(optionalAround([passthroughStep("call", tool)]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "call" .*not classify as a read/);
    }
    expect(check(optionalAround([passthroughStep("call")]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "call" .*tool cannot be read/);
    await compiled(optionalAround([passthroughStep("read", "artifact_content_read")]));
  });
  it("a tool classified as a read is refused when its registration states that it acts outward, or when no registration could be read (cinatra#6473)", () => {
    const flows = [optionalAround([modelStep("step", ["objects_get"])]), optionalAround([passthroughStep("step", "artifact_content_read")])];
    const judged = (outwardToolNames: ReadonlySet<string> | null) => flows.map((doc) => {
      const res = checkOptionalSteps(doc, { ...READINGS, outwardToolNames });
      return res.ok ? "ok" : res.error;
    });
    expect(judged(new Set())).toEqual(["ok", "ok"]);
    for (const error of judged(new Set(["objects_get", "artifact_content_read"]))) {
      expect(error).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "step" inside node "site_flow" names a tool whose registration states that it acts outward/);
    }
    for (const error of judged(null)) expect(error).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "step" .*could not be read, so it cannot be proven/);
    // The built-in web search of a model step needs no registration. A passthrough step calls a registered tool, never a
    // built-in kind, and a tool registered under that name is judged by what its registration states.
    const search = (step: Node, outwardToolNames: ReadonlySet<string> | null) =>
      checkOptionalSteps(optionalAround([step]), { ...READINGS, passthroughToolAction: () => "read", outwardToolNames }).ok;
    const [model, passthrough] = [modelStep("step", ["web_search"]), passthroughStep("step", "web_search")];
    expect([null, new Set<string>(), new Set(["web_search"])].map((names) => search(model, names))).toEqual([true, true, false]);
    expect([null, new Set<string>(), new Set(["web_search"])].map((names) => search(passthrough, names))).toEqual([false, true, false]);
  });
  it("any other call that is not a GET is refused", () => {
    expect(check(optionalAround([apiNode("post", { riskClass: "read_only" }, { http_method: "POST" })]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "post" .*method other than GET/);
    expect(check(optionalAround([apiNode("templated", { riskClass: "read_only" }, { http_method: "{{ m }}" })]))).toMatch(/method other than GET/);
    expect(check(optionalAround([apiNode("head", { riskClass: "read_only" }, { http_method: "HEAD" })]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "head" .*method other than GET/);
    // The method in any letter case, as the creation review reads it and the HTTP client sends it.
    expect(check(optionalAround([apiNode("lower", { riskClass: "read_only" }, { http_method: "get" })]))).toBe("ok");
    expect(check(optionalAround([apiNode("get", { riskClass: "read_only" })]))).toBe("ok");
  });
  it("an agent or tool step inside it cannot be read from this flow", () => {
    const agent: Node = { component_type: "AgentNode", id: "child", name: "child", agent: { $component_ref: "child_agent" } };
    const doc = optionalAround([agent]);
    (doc.$referenced_components as Record<string, Node>).child_agent = { component_type: "A2AAgent", id: "child_agent", name: "child_agent", agent_url: "https://example.invalid" };
    expect(check(doc)).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "child" .*agent or a tool step/);
    const tool: Node = { component_type: "ToolNode", id: "tool", name: "tool", tool: { component_type: "ServerTool", id: "t", name: "t" } };
    expect(check(optionalAround([tool]))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "tool" .*agent or a tool step/);
  });
  it("a subflow written as a bare id is read too", () => {
    const doc = optionalAround([passthroughStep("save", "objects_save")]);
    ((doc.$referenced_components as Record<string, Node>).site_flow as Node).subflow = "child_flow";
    expect(check(doc)).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "save" inside node "site_flow"/);
  });
  it("without core's tool readings, a step that holds a call is refused", () => {
    const doc = optionalAround([passthroughStep("read", "artifact_content_read")]);
    const without = checkOptionalSteps(doc, undefined);
    expect(without.ok ? "ok" : without.error).toMatch(/^OPTIONAL_NOT_READ_ONLY: .*tool readings were not given/);
    expect(check(doc)).toBe("ok");
  });
});

describe("cinatra#6415 — OPTIONAL_WAITS", () => {
  it("an input message inside it", () => {
    const ask: Node = { component_type: "InputMessageNode", id: "ask", name: "ask", outputs: [{ title: "answer", type: "string" }] };
    expect(check(optionalAround([ask]))).toMatch(/^OPTIONAL_WAITS: node "ask" inside node "site_flow" asks a person/);
  });
  it("a root FlowNode that asks for approval, or declares gate steps", async () => {
    expect(await compileError(optionalAround([apiNode("read", { riskClass: "read_only" })], { requiresApproval: true }))).toMatch(/^OPTIONAL_WAITS: node "site_flow" asks a person for approval/);
    expect(check(optionalAround([apiNode("read", { riskClass: "read_only" })], { gateSteps: [{ name: "Review" }] }))).toMatch(/^OPTIONAL_WAITS: node "site_flow"/);
  });
  it("an agent step whose values, as the compile merges them, ask a person: its own or its backing agent's", () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ requiresApproval: true }, {}],
      [{ hitlOwnedBy: "childAgent" }, {}],
      [{}, { requiresApproval: true }],
      [{}, { hitlOwnedBy: "childAgent" }],
    ];
    for (const [own, backing] of cases) {
      const agent: Node = { component_type: "AgentNode", id: "child", name: "child", agent: { $component_ref: "child_agent" }, metadata: { cinatra: own } };
      const doc = optionalAround([agent]);
      (doc.$referenced_components as Record<string, Node>).child_agent = { component_type: "A2AAgent", id: "child_agent", name: "child_agent", metadata: { cinatra: backing } };
      expect(check(doc)).toMatch(/^OPTIONAL_WAITS: node "child" inside node "site_flow" asks a person for approval or hands its questions/);
    }
  });
  it("a context step or a trigger wait inside it", () => {
    const ctx: Node = { component_type: "FlowNode", id: "ctx", name: "ctx", subflow: { $component_ref: "nowhere" }, metadata: { cinatra: { purpose: "author-placed-context-resolution-for-slot1" } } };
    expect(check(optionalAround([ctx]))).toMatch(/^OPTIONAL_WAITS: node "ctx" .*context step/);
    const wait: Node = { component_type: "TriggerWaitNode", id: "wait", name: "wait", outputs: [] };
    expect(check(optionalAround([wait]))).toMatch(/^OPTIONAL_WAITS: node "wait" .*trigger/);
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
  it("a default is judged against the output's nested schema as the product reads it (json_schema.items / properties)", () => {
    const withOutput = (output: Node, value: unknown) =>
      flowWithOptional({ tolerates: ["could_not_run"], defaults: { cues: value } }, {}, apiNode("read_site", { riskClass: "read_only", optional: { tolerates: ["could_not_run"], defaults: { cues: value } } }, { outputs: [output] }));
    const list = { title: "cues", type: "array", json_schema: { items: { type: "string" } } };
    expect(check(withOutput(list, [1]))).toMatch(/^OPTIONAL_DEFAULTS: node "read_site" .*does not validate/);
    expect(check(withOutput(list, ["blue"]))).toBe("ok");
    const record = { title: "cues", type: "object", json_schema: { properties: { colour: { type: "string" } }, required: ["colour"] } };
    expect(check(withOutput(record, { colour: 3 }))).toMatch(/^OPTIONAL_DEFAULTS: .*does not validate/);
    expect(check(withOutput(record, {}))).toMatch(/^OPTIONAL_DEFAULTS: .*does not validate/);
    expect(check(withOutput(record, { colour: "blue" }))).toBe("ok");
    // Top-level items, and an output with no nested schema, as before.
    expect(check(withOutput({ title: "cues", type: "array", items: { type: "integer" } }, ["x"]))).toMatch(/does not validate/);
    expect(check(withOutput({ title: "cues", type: "array" }, [1, "x"]))).toBe("ok");
  });
  it("a FlowNode without outputs of its own takes its child flow's outputs", async () => {
    await compiled(flowNodeAround([apiNode("read", { riskClass: "read_only" })], { riskClass: "read_only", optional: { tolerates: ["could_not_run"], defaults: { cues: "" } } }));
  });
});

describe("cinatra#6415 — the rule check of a proposed agent reports the same refusals", () => {
  it("validateOasAgentJson carries the compile's code; a valid declaration adds nothing", () => {
    const outward = { toolReadings: READINGS };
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

// cinatra#6459: the run no longer reads a step's tool list, except for a model step this check
// admitted as read-only on its list: a model step inside an optional step keeps exactly that list.
describe("cinatra#6459 — the tool list a run still enforces is the list of an optional model step", () => {
  const limit = (doc: Doc, stepId: string) => findOptionalStepToolLimit(doc, stepId);
  const optionalModelStep = (tools: unknown) =>
    flowWithOptional(DECL, {}, apiNode("read_site", { riskClass: "read_only", optional: DECL, tools }, { url: BRIDGE, http_method: "POST" }));

  it("an optional model step that lists no tool is admitted and limited to no tool", () => {
    const doc = optionalModelStep([]);
    expect(check(doc)).toBe("ok");
    expect(limit(doc, "read_site")).toEqual({ kind: "declared", tools: [] });
    expect(readTrustedOptionalStepToolLimit(JSON.stringify(doc), "read_site")).toEqual({ kind: "declared", tools: [] });
  });

  it("a model step inside an optional FlowNode is limited to its list", () => {
    const doc = optionalAround([modelStep("think", ["objects_get"])]);
    expect(check(doc)).toBe("ok");
    expect(limit(doc, "think")).toEqual({ kind: "declared", tools: ["objects_get"] });
  });

  it("a model step that is not inside an optional step is not limited, whatever it lists", () => {
    for (const tools of [[], ["objects_get"], undefined]) {
      const doc = buildFlow({ middle: [modelStep("think", tools), apiNode("use_cues")] });
      expect(limit(doc, "think")).toEqual({ kind: "undeclared" });
      expect(readTrustedOptionalStepToolLimit(JSON.stringify(doc), "think")).toEqual({ kind: "undeclared" });
    }
    // Next to an optional step: only the optional step's own model steps are limited.
    const doc = optionalAround([modelStep("think", [])]);
    (doc.$referenced_components as Record<string, Node>).other = modelStep("other", []);
    expect(limit(doc, "other")).toEqual({ kind: "undeclared" });
  });

  it("fails closed: an optional model step without a valid list is limited to no tool", () => {
    for (const tools of [undefined, "objects_get", ["Not A Name"]]) {
      expect(limit(optionalAround([modelStep("think", tools)]), "think")).toEqual({ kind: "declared", tools: [] });
    }
  });

  it("refuses a source it cannot read and a step id that is not a text", () => {
    expect(() => readTrustedOptionalStepToolLimit("not a flow", "think")).toThrow("step_tool_source_invalid");
    expect(() => readTrustedOptionalStepToolLimit(JSON.stringify(optionalModelStep([])), "")).toThrow("step_tool_reader_unavailable");
    expect(() => readTrustedOptionalStepToolLimit(JSON.stringify(optionalModelStep([])), "read_site", {})).toThrow("step_tool_reader_unavailable");
  });
});
