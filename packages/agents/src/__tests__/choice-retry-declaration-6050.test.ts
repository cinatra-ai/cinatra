import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#6050: a choice may declare the answer that asks for its list again.
// The compiler takes it only when the flow's own branching step sends that
// answer back to the step that reads the list; everything else is a compile
// error, because Try again would reach the next node as if it were a pick. The
// flow compiled here is the one the runtime's own test runs.

// red-first-expect: splitGateAnswer is not a function
// red-first-pin: the same flow without the key compiles as before, routed or not

const ports = vi.hoisted(() => ({ session: vi.fn(), run: vi.fn(), prompts: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({ requireAuthSession: ports.session, isPlatformAdmin: () => false }));
vi.mock("../store", () => ({ readAgentRunById: ports.run, readAllHitlPromptsForRun: ports.prompts }));

import { __resetRegistryCacheForTests, compileOasAgentJson } from "../oas-compiler";
import { buildSchemaFieldGatePayload, readGateAnswer, readSchemaFieldGate, splitGateAnswer } from "../hitl-gate-submit";
import { CHOICE_RETRY_ANSWER_KEY, CHOICE_RETRY_RECORD_KEY, choiceDeclarationSchema, choiceRetryPayload, isChoiceRetryRecord } from "../orchestrator-gate-predicate";
import { buildSubmissionMapByStepIndex } from "../run-actions";

type Ref = { $component_ref: string };
type Doc = {
  nodes: Ref[];
  control_flow_connections: Array<{ component_type: string; name: string; from_node: Ref; to_node: Ref; from_branch?: string }>;
  data_flow_connections: Array<{ component_type: string; name: string; source_node: Ref; source_output: string; destination_node: Ref; destination_input: string }>;
  $referenced_components: Record<string, Record<string, unknown>>;
};
const FIXTURE = path.resolve(__dirname, "fixtures/choice-retry-run.json");
/** The copy the runtime's own test reads: its image holds only the runtime's folder. */
const RUNTIME_FIXTURE = path.resolve(__dirname, "../../../../docker/wayflow/tests/fixtures/choice_retry_run.json");
const fixtureFlow = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { flow: Doc }).flow;
const PACKAGE = "@example-org/quill-agent";
const RETRY = "read the quills again";

const choiceOf = (doc: Doc) =>
  (doc.$referenced_components.pick_quill!.metadata as { cinatra: { choice: Record<string, unknown> } }).cinatra.choice;
const ref = (id: string): Ref => ({ $component_ref: id });

async function compile(change: (doc: Doc) => void = () => {}) {
  __resetRegistryCacheForTests();
  const doc = structuredClone(fixtureFlow);
  change(doc);
  const dir = mkdtempSync(path.join(tmpdir(), "choice-retry-6050-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc));
    return await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
async function refusal(change: (doc: Doc) => void): Promise<string> {
  const res = await compile(change);
  return res.ok ? "compiled" : res.error;
}
const edge = (doc: Doc, name: string) => doc.control_flow_connections.find((e) => e.name === name)!;
const dataEdge = (doc: Doc, name: string) => doc.data_flow_connections.find((e) => e.name === name)!;
/** A second request step, beside the one that reads the list. */
function addStep(doc: Doc, id: string) {
  doc.nodes.push(ref(id));
  doc.$referenced_components[id] = { ...structuredClone(doc.$referenced_components.read_quills!), id, name: id };
}
/** A gate that asks for a text of its own. */
function addGate(doc: Doc, id: string) {
  doc.nodes.push(ref(id));
  doc.$referenced_components[id] = {
    component_type: "InputMessageNode", id, name: id, inputs: [], outputs: [{ title: id, type: "string" }],
    metadata: { cinatra: { requiresApproval: true, inputMessageSchema: { type: "object", properties: { [id]: { type: "string" } } } } },
  };
}

/** A step on the way back from the branch to the reading step. */
function routeThrough(doc: Doc, id: string) {
  edge(doc, "route_again").to_node = ref(id);
  doc.control_flow_connections.push({ component_type: "ControlFlowEdge", name: `${id}_to_read`, from_node: ref(id), to_node: ref("read_quills") });
}
/** A flow that holds the one step `inner`, written as the other test files write theirs. */
const flowOf = (id: string, inner: Record<string, unknown>) => ({
  agentspec_version: "26.1.0", component_type: "Flow", id, name: id, metadata: { cinatra: { type: "leaf" } }, inputs: [], outputs: [],
  start_node: ref(inner.id as string), nodes: [ref(inner.id as string)], control_flow_connections: [], data_flow_connections: [],
  $referenced_components: { [inner.id as string]: inner },
});
/** A pause that is no renderer gate: it carries no renderer and no approval flag, as the host's context pause does. */
const pauseNode = (id: string) => ({ component_type: "InputMessageNode", id, name: id, inputs: [], outputs: [{ title: id, type: "string" }], metadata: { cinatra: {} } });
const quietNode = (id: string) => ({ component_type: "ApiNode", id, name: id, inputs: [], outputs: [] });
/** A FlowNode that holds a flow; `purpose` marks it as the host's context step. */
function addFlowStep(doc: Doc, id: string, inner: Record<string, unknown>, purpose?: string) {
  doc.nodes.push(ref(id));
  doc.$referenced_components[id] = { component_type: "FlowNode", id, name: id, subflow: ref(`${id}_flow`), ...(purpose ? { metadata: { cinatra: { purpose } } } : {}) };
  doc.$referenced_components[`${id}_flow`] = flowOf(`${id}_flow`, inner);
}

describe("cinatra#6050: the compiler takes a routed retry value", () => {
  it("the runtime's test runs the same flow and gives the same messages", () => {
    const runtimeCopy = existsSync(RUNTIME_FIXTURE) ? readFileSync(RUNTIME_FIXTURE, "utf8") : "";
    expect(runtimeCopy).toBe(readFileSync(FIXTURE, "utf8"));
  });

  it("carries the value on the step, word for word", async () => {
    const res = await compile();
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) return;
    const step = res.value.approvalPolicy.steps.find((s) => s.nodeType === "input_message");
    expect((step?.choice as { retryValue?: string }).retryValue).toBe(RETRY);
  });

  it("takes a way back that reads the list through further steps", async () => {
    const res = await compile((doc) => {
      addStep(doc, "renew");
      edge(doc, "route_again").to_node = ref("renew");
      doc.control_flow_connections.push({ component_type: "ControlFlowEdge", name: "renew_to_read", from_node: ref("renew"), to_node: ref("read_quills") });
    });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
  });

  it("takes a way back through a step that holds a flow with no pause", async () => {
    const res = await compile((doc) => {
      addFlowStep(doc, "renew", quietNode("renew_call"));
      routeThrough(doc, "renew");
    });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
  });

  it("takes a flow that goes on to another gate after the pick", async () => {
    const res = await compile((doc) => {
      addGate(doc, "ask_ink");
      edge(doc, "route_on").to_node = ref("ask_ink");
      doc.control_flow_connections.push({ component_type: "ControlFlowEdge", name: "ink_to_end", from_node: ref("ask_ink"), to_node: ref("end") });
    });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
  });

  it("the same flow without the key compiles as before, routed or not", async () => {
    for (const change of [() => {}, (doc: Doc) => { doc.$referenced_components.route_pick!.mapping = { other: "again" }; }]) {
      const res = await compile((doc) => { delete choiceOf(doc).retryValue; change(doc); });
      expect(res.ok, res.ok ? "" : res.error).toBe(true);
      if (!res.ok) return;
      const step = res.value.approvalPolicy.steps.find((s) => s.nodeType === "input_message");
      expect(step?.choice && "retryValue" in step.choice).toBe(false);
    }
  });
});

describe("cinatra#6050: the compiler refuses a retry value no branching step routes", () => {
  const code = `CHOICE_RETRY_NOT_ROUTED: InputMessageNode "pick_quill" in ${PACKAGE} metadata.cinatra.choice.retryValue`;

  it.each<[string, string, (doc: Doc) => void]>([
    ["the gate leads straight on", "the one node after this gate must be a BranchingNode",
      (doc) => { edge(doc, "pick_to_route").to_node = ref("end"); }],
    ["another step stands between the gate and the branching step", "the one node after this gate must be a BranchingNode",
      (doc) => {
        addStep(doc, "between");
        edge(doc, "pick_to_route").to_node = ref("between");
        doc.control_flow_connections.push({ component_type: "ControlFlowEdge", name: "between_to_route", from_node: ref("between"), to_node: ref("route_pick") });
      }],
    ["the branching step reads another step's output", "must take its value from this gate's own answer",
      (doc) => { Object.assign(dataEdge(doc, "picked_to_route"), { source_node: ref("read_quills"), source_output: "rows" }); }],
    ["the branching step reads nothing", "must take its value from this gate's own answer",
      (doc) => { doc.data_flow_connections = doc.data_flow_connections.filter((e) => e.name !== "picked_to_route"); }],
    ["the branching step also reads another step's output", "and from nothing else",
      (doc) => { doc.data_flow_connections.push({ ...structuredClone(dataEdge(doc, "picked_to_route")), name: "rows_to_route", source_node: ref("read_quills"), source_output: "rows" }); }],
    ["the mapping names another value", "must give the value a branch of its own",
      (doc) => { doc.$referenced_components.route_pick!.mapping = { "read the quills": "again" }; }],
    ["the mapping sends the value where every pick goes", "must give the value a branch of its own",
      (doc) => { doc.$referenced_components.route_pick!.mapping = { [RETRY]: "default" }; }],
    ["the branch has no edge", "must lead to the node that fills",
      (doc) => { doc.control_flow_connections = doc.control_flow_connections.filter((e) => e.name !== "route_again"); }],
    ["the branch goes on", "must lead to the node that fills",
      (doc) => { edge(doc, "route_again").to_node = ref("end"); }],
    ["the branch asks the question again without reading the list", "must lead to the node that fills",
      (doc) => { edge(doc, "route_again").to_node = ref("pick_quill"); }],
    ["the branch runs a step that does not fill the rows", "must lead to the node that fills",
      (doc) => {
        addStep(doc, "aside");
        edge(doc, "route_again").to_node = ref("aside");
        doc.control_flow_connections.push({ component_type: "ControlFlowEdge", name: "aside_to_pick", from_node: ref("aside"), to_node: ref("pick_quill") });
      }],
    ["another gate is asked on the way back", 'passes the step "ask_ink", which asks the person again on every retry',
      (doc) => {
        addGate(doc, "ask_ink");
        edge(doc, "route_again").to_node = ref("ask_ink");
        doc.control_flow_connections.push({ component_type: "ControlFlowEdge", name: "ink_to_read", from_node: ref("ask_ink"), to_node: ref("read_quills") });
      }],
    ["the host's context step is run on the way back", 'passes the step "ask_context", which asks the person again on every retry',
      (doc) => {
        addFlowStep(doc, "ask_context", pauseNode("ask_context_pause"), "author-placed-context-resolution-for-madeUpSlot");
        routeThrough(doc, "ask_context");
      }],
    ["a marked context step is run on the way back, whatever its flow holds", 'passes the step "ask_context", which asks the person again on every retry',
      (doc) => {
        addFlowStep(doc, "ask_context", quietNode("ask_context_call"), "author-placed-context-resolution-for-madeUpSlot");
        routeThrough(doc, "ask_context");
      }],
    ["a step whose flow holds a pause of any kind is run on the way back", 'passes the step "review", which asks the person again on every retry',
      (doc) => {
        addFlowStep(doc, "review", pauseNode("review_pause"));
        routeThrough(doc, "review");
      }],
    ["a pause with no renderer is run on the way back", 'passes the step "wait_here", which asks the person again on every retry',
      (doc) => {
        doc.nodes.push(ref("wait_here"));
        doc.$referenced_components.wait_here = pauseNode("wait_here");
        routeThrough(doc, "wait_here");
      }],
    ["a flow that holds a pause beside others is run on the way back", 'passes the step "parallel", which asks the person again on every retry',
      (doc) => {
        doc.nodes.push(ref("parallel"));
        doc.$referenced_components.parallel = {
          component_type: "ParallelFlowNode", id: "parallel", name: "parallel",
          subflows: [ref("parallel_quiet"), ref("parallel_asking")],
        };
        doc.$referenced_components.parallel_quiet = flowOf("parallel_quiet", quietNode("parallel_call"));
        doc.$referenced_components.parallel_asking = flowOf("parallel_asking", pauseNode("parallel_pause"));
        routeThrough(doc, "parallel");
      }],
  ])("%s", async (_name, reason, change) => {
    const error = await refusal(change);
    expect(error).toContain(code);
    expect(error).toContain(reason);
  });
});

describe("cinatra#6050: a retry value that could be read as another answer is refused", () => {
  const schemaRefusal = (retryValue: unknown) => {
    const read = choiceDeclarationSchema.safeParse({ ...choiceOf(structuredClone(fixtureFlow)), retryValue });
    return read.success ? "accepted" : read.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ");
  };

  it.each<[string, unknown, string]>([
    ["an empty text", "", "retryValue is blank"],
    ["a blank text", "  ", "retryValue is blank"],
    ["a text with a space at its end", "again ", "retryValue is blank or starts or ends with a space"],
    ["the approval marker", "[Approved by operator]", "retryValue is the text an approval without an answer sends"],
    ["the text of a pick", '{"selected":[]}', "retryValue reads as a JSON object"],
    ["the text of a list", "[]", "retryValue reads as a JSON object or list"],
    ["a text above the bound", "x".repeat(201), "retryValue "],
    ["a value that is no text", true, "retryValue "],
  ])("%s", (_name, value, reason) => {
    expect(schemaRefusal(value)).toContain(reason);
  });

  it("takes a plain word, also one that reads as a JSON scalar", () => {
    for (const value of ["again", RETRY, "1", "null", "{again}"]) expect(schemaRefusal(value), value).toBe("accepted");
  });

  it("the refusal names the gate and the key at compile time", async () => {
    expect(await refusal((doc) => { choiceOf(doc).retryValue = '{"selected":[]}'; }))
      .toContain(`INVALID_CHOICE_DECLARATION: InputMessageNode "pick_quill" in ${PACKAGE} metadata.cinatra.choice.retryValue reads as a JSON object`);
  });
});

describe("cinatra#6050: a recorded Try again takes no step's place", () => {
  beforeEach(() => {
    ports.session.mockResolvedValue({ user: { id: "reader" } });
    ports.run.mockResolvedValue({ id: "run", orgId: "org" });
  });
  const row = (stepKey: string, submittedValues: Record<string, unknown> | null) => ({ stepKey, submittedValues, schemaSnapshot: null });
  const policy = [{ stepNumber: 1, xRenderer: "r" }, { stepNumber: 2, xRenderer: "r" }];
  const places = [{ index: 1, stepNumber: 1 }, { index: 2, stepNumber: 2 }];
  const shown = async () =>
    (await buildSubmissionMapByStepIndex("run", "agent", policy, places)).map(([index, entry]) => [index, entry.stepKey]);
  // What the two roads record of an answer, made by the code that records it.
  const record = (schema: unknown, payload: Record<string, unknown>) =>
    readGateAnswer({ gate: { schema, xRenderer: "" }, ...splitGateAnswer(payload) }).submittedValues;
  const retryRecord = () => record({ type: "object", properties: { selectionJson: { type: "string" } } }, choiceRetryPayload(RETRY));
  const formRecord = (field: string, value: string) => {
    const schema = { type: "object", properties: { [field]: { type: "string" } }, required: [field] };
    return record(schema, buildSchemaFieldGatePayload({ schema, next: { [field]: value } }));
  };

  it("the step shows the answer given after it, and the next step its own", async () => {
    const pick = row("task-3", { selected: [{ id: "q-2", title: "Swan" }] });
    const next = row("task-4", { note: "ink it" });
    ports.prompts.mockResolvedValue([row("task-1", retryRecord()), row("task-2", retryRecord()), pick, next]);
    expect(await shown()).toEqual([[1, "task-3"], [2, "task-4"]]);
  });

  it("the answer of a form whose one field has the retry's key is that step's answer", async () => {
    // The generic form records a one-field text answer under the field's name, which is also the retry's key.
    expect(formRecord("choiceRetry", "blue")).toEqual({ choiceRetry: "blue" });
    ports.prompts.mockResolvedValue([row("task-1", formRecord("choiceRetry", "blue")), row("task-2", { note: "ink it" })]);
    expect(await shown()).toEqual([[1, "task-1"], [2, "task-2"]]);
  });

  it("a Try again is recorded under its own key alone, and carries the key the server's check reads", () => {
    const payload = choiceRetryPayload(RETRY);
    expect(retryRecord()).toEqual({ [CHOICE_RETRY_RECORD_KEY]: RETRY });
    expect(payload).toMatchObject({ userResponse: RETRY, [CHOICE_RETRY_ANSWER_KEY]: RETRY });
    expect(CHOICE_RETRY_RECORD_KEY).not.toBe(CHOICE_RETRY_ANSWER_KEY);
  });

  it("a form never draws a field of the reserved key, so none of its answers is recorded in the shape of a Try again", () => {
    const schema = { type: "object", properties: { [CHOICE_RETRY_RECORD_KEY]: { type: "string" }, note: { type: "string" } } };
    const reading = readSchemaFieldGate(schema);
    expect(reading.kind === "fields" ? reading.fields : reading.kind).toEqual(["note"]);
    const payload = buildSchemaFieldGatePayload({ schema, next: { [CHOICE_RETRY_RECORD_KEY]: RETRY, note: "ink it" } });
    expect(isChoiceRetryRecord(record(schema, payload))).toBe(false);
    const alone = { type: "object", properties: { [CHOICE_RETRY_RECORD_KEY]: { type: "string" } } };
    const only = buildSchemaFieldGatePayload({ schema: alone, next: { [CHOICE_RETRY_RECORD_KEY]: RETRY } });
    expect(isChoiceRetryRecord(record(alone, only))).toBe(false);
    // Nor does an answer that only names the reserved key, without the press that carries the retry's own.
    expect(isChoiceRetryRecord(readGateAnswer({ gate: { schema, xRenderer: "" }, values: { userResponse: RETRY }, answeredFields: { [CHOICE_RETRY_RECORD_KEY]: RETRY } }).submittedValues)).toBe(false);
  });

  it("a Try again is told from the answer of any form by its record, not by a field name", () => {
    expect(isChoiceRetryRecord(retryRecord())).toBe(true);
    for (const field of ["choiceRetry", "retry", "note"]) expect(isChoiceRetryRecord(formRecord(field, RETRY)), field).toBe(false);
    for (const record of [null, {}, { selected: [] }, { note: RETRY }]) expect(isChoiceRetryRecord(record)).toBe(false);
  });
});
