/**
 * cinatra#6472 — a flow files a model step's answer only behind the paused step that asks the person.
 * The flow reader is real. The database and the server-only marker are doubles.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../db", () => ({ db: {} }));

const ref = (key: string) => ({ $component_ref: key });
type Edges = Array<[string, string]>;
const KINDS: Record<string, string> = { start: "StartNode", write: "ApiNode", ask: "InputMessageNode", branch: "BranchingNode",
  file: "ApiNode", end: "EndNode", other: "ApiNode" };
function flow(edges: Edges, change: (refs: Record<string, unknown>, document: Record<string, unknown>) => void = () => undefined): string {
  const refs: Record<string, unknown> = Object.fromEntries(Object.entries(KINDS).map(([id, component_type]) => [id, { id, component_type }]));
  const document: Record<string, unknown> = { component_type: "Flow", start_node: ref("start"), nodes: Object.keys(refs).map(ref),
    control_flow_connections: edges.map(([from, to]) => ({ component_type: "ControlFlowEdge", from_node: ref(from), to_node: ref(to) })),
    $referenced_components: refs };
  change(refs, document);
  return JSON.stringify(document);
}
const ROAD: Edges = [["start", "write"], ["write", "ask"], ["ask", "branch"], ["branch", "file"], ["branch", "end"], ["file", "end"]];

describe("the person is asked between the model step and the filing step", () => {
  // red-first-expect: person-sent-answer
  it.each<[string, string, boolean]>([
    ["asked on the only way", flow(ROAD), true],
    ["the person may send it back to the model step", flow([...ROAD, ["branch", "write"]]), true],
    ["a way from the start past the person", flow([...ROAD, ["start", "file"]]), false],
    ["a way from the model step past the person", flow([...ROAD, ["write", "other"], ["other", "file"]]), false],
    ["the model step stands behind the person", flow([["start", "ask"], ["ask", "write"], ["write", "file"]]), false],
    ["the step that asks is of another kind", flow(ROAD, (refs) => { refs.ask = { id: "ask", component_type: "ApiNode" }; }), false],
    ["the filing step stands in a nested flow", flow(ROAD, (refs) => {
      refs.file = { id: "nested", component_type: "FlowNode", subflow: { component_type: "Flow", $referenced_components: { file: { id: "file", component_type: "ApiNode" } } } };
    }), false],
    ["two steps have the id of the filing step", flow(ROAD, (refs) => { refs.other = { id: "file", component_type: "ApiNode" }; }), false],
    ["a way that names no step", flow([...ROAD, ["write", "missing"]]), false],
    ["a way that cannot be read", flow(ROAD, (_refs, document) => { (document.control_flow_connections as unknown[]).push("write_to_file"); }), false],
    ["no start", flow(ROAD, (_refs, document) => { delete document.start_node; }), false],
    ["no written ways", flow(ROAD, (_refs, document) => { delete document.control_flow_connections; }), false],
    ["no flow", "{broken", false],
  ])("%s", async (_name, source, expected) => {
    const { flowAsksBeforeFiling } = await import("../person-sent-answer");
    expect(flowAsksBeforeFiling(source, "ask", new Set(["write"]), "file")).toBe(expected);
  });
});

type Wires = Array<[string, string, string, string]>;
const FORM = { title: { type: "string", readOnly: true }, summary: { type: "string", readOnly: true }, decision: { type: "string" } };
const input = (...titles: string[]) => titles.map((title) => ({ title, type: "string" }));
const WIRES: Wires = [["write", "title", "wrap", "title"], ["write", "summary", "wrap", "summary"], ["wrap", "output", "read", "text"],
  ["read", "title", "ask", "title"], ["read", "summary", "ask", "summary"], ["write", "draft", "file", "draft"]];
/** The question shows two texts of the model step's answer, after two steps that only rewrite text. */
function question(change: (refs: Record<string, Record<string, unknown>>, document: Record<string, unknown>) => void = () => undefined, wires: Wires = WIRES): string {
  return flow(ROAD, (refs, document) => {
    const steps = refs as Record<string, Record<string, unknown>>;
    steps.wrap = { id: "wrap", component_type: "PluginTemplateNode", inputs: input("title", "summary") };
    steps.read = { id: "read", component_type: "PluginExtractNode", inputs: input("text") };
    steps.other = { id: "other", component_type: "ApiNode", inputs: input("title") };
    steps.ask = { id: "ask", component_type: "InputMessageNode", inputs: input("title", "summary"),
      metadata: { cinatra: { surfaceGateInputs: true, inputMessageSchema: { type: "object", properties: structuredClone(FORM) } } } };
    document.nodes = Object.keys(steps).map(ref);
    document.data_flow_connections = wires.map(([from, output, to, name]) => ({ component_type: "DataFlowEdge", source_node: ref(from),
      source_output: output, destination_node: ref(to), destination_input: name }));
    change(steps, document);
  });
}
type Declared = { cinatra: { surfaceGateInputs?: unknown; inputMessageSchema: { properties: Record<string, unknown> } } };
const declared = (refs: Record<string, Record<string, unknown>>) => (refs.ask!.metadata as Declared).cinatra;
const without = (...ends: string[]) => WIRES.filter(([from, , to, name]) => !ends.includes(`${from}>${to}.${name}`));

describe("the person is asked about the answer it files, and about nothing else", () => {
  it.each<[string, string, boolean]>([
    ["shows texts of the answer", question(), true],
    ["takes them from the model step directly", question(undefined, [...without("read>ask.title", "read>ask.summary"),
      ["write", "title", "ask", "title"], ["write", "summary", "ask", "summary"]]), true],
    ["shows a text of another step", question(undefined, [...without("read>ask.title"), ["other", "title", "ask", "title"]]), false],
    ["shows a text that another step rewrote", question(undefined, [...without("write>wrap.title"), ["other", "title", "wrap", "title"]]), false],
    ["shows a text of the start", question(undefined, [...without("read>ask.title"), ["start", "title", "ask", "title"]]), false],
    ["shows a text that two steps write", question(undefined, [...WIRES, ["other", "title", "ask", "title"]]), false],
    ["shows a text that comes from nowhere", question(undefined, without("read>ask.title")), false],
    ["shows a text that goes round in a circle", question(undefined, [...without("write>wrap.title"), ["read", "title", "wrap", "title"]]), false],
    ["shows nothing", question((refs) => { refs.ask!.inputs = []; declared(refs).inputMessageSchema.properties = { decision: {} }; }), false],
    ["does not hand its texts to the form", question((refs) => { delete declared(refs).surfaceGateInputs; }), false],
    ["leaves a text out of the form", question((refs) => { delete declared(refs).inputMessageSchema.properties.title; }), false],
    ["asks for a second field", question((refs) => { declared(refs).inputMessageSchema.properties.note = { type: "string" }; }), false],
    ["lets the person change a text", question((refs) => { declared(refs).inputMessageSchema.properties.title = { type: "string" }; }), false],
    ["does not ask for the decision", question((refs) => { delete declared(refs).inputMessageSchema.properties.decision; }), false],
    ["has a connection that cannot be read", question((_refs, document) => { (document.data_flow_connections as unknown[]).push("x"); }), false],
  ])("the question %s", async (_name, source, expected) => {
    const { readQuestionAboutAnswer } = await import("../person-sent-answer");
    expect(readQuestionAboutAnswer(source, "ask", new Set(["write"]))).toEqual(expected ? ["title", "summary"] : null);
  });

  it("the question about one of two answers is not the question about both", async () => {
    const { readQuestionAboutAnswer } = await import("../person-sent-answer");
    expect(readQuestionAboutAnswer(question(), "ask", new Set(["write", "other"]))).toBeNull();
  });
});
