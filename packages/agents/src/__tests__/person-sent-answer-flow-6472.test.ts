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
const AFTER: Edges = [["ask", "branch"], ["branch", "file"], ["branch", "end"], ["file", "end"]];
const ROAD: Edges = [["start", "write"], ["write", "ask"], ...AFTER];
/** The steps that make the shown texts run between the model step and the question. */
const TEXT_ROAD: Edges = [["start", "write"], ["write", "wrap"], ["wrap", "read"], ["read", "ask"], ...AFTER];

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
    ["the steps stand in a nested flow that refers to them", flow([["start", "nested"], ["nested", "end"]], (refs, document) => {
      const inner = ["write", "ask", "branch", "file"];
      refs.nested = { id: "nested", component_type: "FlowNode", subflow: { component_type: "Flow", start_node: ref("write"), nodes: inner.map(ref),
        control_flow_connections: [["write", "file"]].map(([from, to]) => ({ component_type: "ControlFlowEdge", from_node: ref(from!), to_node: ref(to!) })) } };
      document.nodes = ["start", "nested", "end"].map(ref);
    }), false],
    ["the steps are on the list and a nested flow holds them too", flow(ROAD, (refs, document) => {
      refs.nested = { id: "nested", component_type: "FlowNode", subflow: { component_type: "Flow", start_node: ref("write"), nodes: [ref("write"), ref("file")],
        control_flow_connections: [{ component_type: "ControlFlowEdge", from_node: ref("write"), to_node: ref("file") }] } };
      document.nodes = Object.keys(refs).map(ref);
    }), false],
    ["a step is not on the flow's list", flow(ROAD, (refs, document) => { document.nodes = Object.keys(refs).filter((key) => key !== "file").map(ref); }), false],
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
const FORM = { title: { type: "string", readOnly: true }, summary: { type: "string", readOnly: true }, decision: { type: "string", title: "Decision",
  oneOf: [{ const: "send", title: "Send" }, { const: "do_not_send", title: "Do not send" }], "x-required": true } };
const input = (...titles: string[]) => titles.map((title) => ({ title, type: "string" }));
const WIRES: Wires = [["write", "title", "wrap", "title"], ["write", "summary", "wrap", "summary"], ["wrap", "output", "read", "text"],
  ["read", "title", "ask", "title"], ["read", "summary", "ask", "summary"], ["write", "draft", "file", "draft"]];
/** The question shows two texts of the model step's answer, after two steps that only rewrite text. */
function question(change: (refs: Record<string, Record<string, unknown>>, document: Record<string, unknown>) => void = () => undefined, wires: Wires = WIRES,
  ways: Edges = TEXT_ROAD): string {
  return flow(ways, (refs, document) => {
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
type Declared = { cinatra: { [key: string]: unknown; surfaceGateInputs?: unknown; inputMessageSchema: { properties: Record<string, Record<string, unknown>>; [key: string]: unknown } } };
const declared = (refs: Record<string, Record<string, unknown>>) => (refs.ask!.metadata as Declared).cinatra;
/** One shown text under another name, in the edge, the step's inputs and the form. */
const renamed = (name: string) => question((refs) => {
  refs.ask!.inputs = input(name, "summary");
  const { title, ...rest } = structuredClone(FORM);
  declared(refs).inputMessageSchema.properties = { [name]: title, ...rest };
}, WIRES.map(([from, output, to, at]) => [from, output, to, to === "ask" && at === "title" ? name : at]));
const without = (...ends: string[]) => WIRES.filter(([from, , to, name]) => !ends.includes(`${from}>${to}.${name}`));

describe("the person is asked about the answer it files, and about nothing else", () => {
  it.each<[string, string, boolean]>([
    ["shows texts of the answer", question(), true],
    ["takes them from the model step directly", question(undefined, [...without("read>ask.title", "read>ask.summary"),
      ["write", "title", "ask", "title"], ["write", "summary", "ask", "summary"]], ROAD), true],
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
    ["hides a text", question((refs) => { declared(refs).inputMessageSchema.properties.title!["x-hidden"] = true; }), false],
    ["hides the decision", question((refs) => { declared(refs).inputMessageSchema.properties.decision!["x-hidden"] = true; }), false],
    ["draws a text another way", question((refs) => { declared(refs).inputMessageSchema.properties.title!["x-renderer"] = "custom"; }), false],
    ["draws the form another way", question((refs) => { declared(refs).inputMessageSchema["x-renderer"] = "custom"; }), false],
    ["is drawn by another screen", question((refs) => { declared(refs).renderer = "custom"; }), false],
    ["has its answer drawn by another screen", question((refs) => { declared(refs).inputRenderers = { answer: "custom" }; }), false],
    ["is drawn as the review of an artifact", question((refs) => { declared(refs).artifactReview = { targetsInput: "title" }; }), false],
    ["shows a message of its own instead of its texts", question((refs) => { refs.ask!.message_template = "{}"; }), false],
    ["answers the decision in advance", question((refs) => { declared(refs).inputMessageSchema.properties.decision!.default = "send"; }), false],
    ["shows a value that is no text", question((refs) => { declared(refs).inputMessageSchema.properties.title!.type = "object"; }), false],
    ["comes before the steps that make its texts", question(undefined, WIRES, [...ROAD, ["ask", "wrap"], ["wrap", "read"]]), false],
    ["has a way past a step that makes its texts", question(undefined, WIRES, [...TEXT_ROAD, ["wrap", "ask"]]), false],
    ["has the steps that make its texts in the wrong order", question(undefined, WIRES,
      [["start", "write"], ["write", "read"], ["read", "wrap"], ["wrap", "ask"], ...AFTER]), false],
    ["comes back after a new answer, with the steps that make its texts", question(undefined, WIRES, [...TEXT_ROAD, ["branch", "write"]]), true],
    ["comes back after a new answer, past the steps that make its texts", question(undefined, WIRES,
      [...TEXT_ROAD, ["branch", "other"], ["other", "ask"], ["write", "other"]]), false],
    ["asks for the decision without the titles of its answers", question((refs) => {
      declared(refs).inputMessageSchema.properties.decision = { type: "string", enum: ["send", "do_not_send"], "x-required": true };
    }), false],
    ["asks for the decision as free text", question((refs) => { declared(refs).inputMessageSchema.properties.decision = { type: "string" }; }), false],
    ["says nothing about the decision", question((refs) => { declared(refs).inputMessageSchema.properties.decision = {}; }), false],
    ["does not need the decision", question((refs) => { delete declared(refs).inputMessageSchema.properties.decision!["x-required"]; }), false],
    ["has no answer that sends", question((refs) => {
      declared(refs).inputMessageSchema.properties.decision!.oneOf = [{ const: "do_not_send", title: "Do not send" }];
    }), false],
    ["shows a text under a name of the approval's own", renamed("approved"), false],
    ["shows a text under a name the host sets itself", renamed("output"), false],
    ["shows a text under another name the host sets itself", renamed("stepNumber"), false],
    ["is given a value that is no text", question((refs) => { refs.ask!.inputs = [{ title: "title", type: "array" }, ...input("summary")]; }), false],
    ["has an id that stands a second time in the document", question((refs) => { refs.write!.metadata = { notes: [{ id: "ask" }] }; }), false],
    ["is referred to from another place in the document", question((refs) => { refs.write!.metadata = { notes: [ref("ask")] }; }), false],
    ["does not ask for the decision", question((refs) => { delete declared(refs).inputMessageSchema.properties.decision; }), false],
    ["has a connection that cannot be read", question((_refs, document) => { (document.data_flow_connections as unknown[]).push("x"); }), false],
  ])("the question %s", async (_name, source, expected) => {
    const { readQuestionAboutAnswer } = await import("../person-sent-answer");
    expect(readQuestionAboutAnswer(source, "ask", new Set(["write"]))?.shown ?? null).toEqual(expected ? ["title", "summary"] : null);
  });

  it("is read in a moment when many steps rewrite the same texts one after the other", { timeout: 2_000 }, async () => {
    const { readQuestionAboutAnswer } = await import("../person-sent-answer");
    const steps = Array.from({ length: 22 }, (_, at) => `step${at}`);
    const chain: Edges = ["start", "write", ...steps].map((from, at) => [from, ["write", ...steps, "ask"][at]!]);
    const wires: Wires = ["write", ...steps].flatMap((from, at) =>
      ["title", "summary"].map((name) => [from, name, [...steps, "ask"][at]!, name] as Wires[number]));
    const source = question((refs, document) => {
      delete refs.wrap;
      delete refs.read;
      for (const id of steps) refs[id] = { id, component_type: "PluginTemplateNode", inputs: input("title", "summary") };
      document.nodes = Object.keys(refs).map(ref);
    }, wires, [...chain, ...AFTER]);
    expect(readQuestionAboutAnswer(source, "ask", new Set(["write"]))?.shown).toEqual(["title", "summary"]);
  });

  it("the question about one of two answers is not the question about both", async () => {
    const { readQuestionAboutAnswer } = await import("../person-sent-answer");
    expect(readQuestionAboutAnswer(question(), "ask", new Set(["write", "other"]))).toBeNull();
  });
});
