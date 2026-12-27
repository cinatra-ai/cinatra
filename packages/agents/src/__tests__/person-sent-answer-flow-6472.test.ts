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
