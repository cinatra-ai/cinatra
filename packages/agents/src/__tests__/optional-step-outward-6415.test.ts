/**
 * cinatra#6415 stage 4 — the publish road's own reader of an optional step.
 *
 * The compile (checkOptionalSteps) refuses an agent that declares a step optional when the step publishes, names a
 * tool that acts outward, writes, or asks a person. The checks of the publish road read a flow on their own: the
 * outward tool publishing step check over every pinned agent (scripts/audit/outward-tool-publishing-step-gate.mjs)
 * and the decision consumption at a run's outward call (run-action-decision-consumption.ts). Both ask this reader
 * whether the step declares `metadata.cinatra.optional`, or sits inside a node that does, and refuse the step.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/optional-step-outward-6415.test.ts
 */
import { describe, it, expect } from "vitest";

import { findOptionalDeclarationOnPath, findPublishingAncestor } from "../validate-oas-runtime-invariants";

type Node = Record<string, unknown>;

const BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const DECL = { tolerates: ["could_not_run"], defaults: {} };
const ref = (id: string) => ({ $component_ref: id });

/** A model step; `cinatra` is added to its metadata. */
const step = (id: string, cinatra: Record<string, unknown> = {}): Node => ({
  component_type: "ApiNode",
  id,
  name: id,
  url: BRIDGE,
  http_method: "POST",
  data: {},
  outputs: [],
  metadata: { cinatra: { tools: ["objects_get"], ...cinatra } },
});

const flowNode = (id: string, subflow: string, cinatra?: Record<string, unknown>): Node => ({
  component_type: "FlowNode",
  id,
  name: id,
  subflow: ref(subflow),
  ...(cinatra ? { metadata: { cinatra } } : {}),
});

const startNode = (): Node => ({ component_type: "StartNode", id: "start", name: "start" });
const endNode = (): Node => ({ component_type: "EndNode", id: "end", name: "end" });

/** A flow whose `nodes` list `listed` and whose own references hold `refs`. */
const flowOf = (id: string, listed: string[], refs: Record<string, Node>): Node => ({
  component_type: "Flow",
  id,
  name: id,
  start_node: ref(listed[0]!),
  nodes: listed.map(ref),
  $referenced_components: refs,
});

/**
 * The shape of a nested agent: the top-level node `top` (a publishing node) runs `mid_flow`, which lists a nested
 * FlowNode `mid` (it runs `inner_flow`, where the step `send` is) and a step `side` beside it.
 */
function graph(over: { top?: Record<string, unknown>; mid?: Record<string, unknown>; send?: Record<string, unknown>; side?: Record<string, unknown> } = {}): Node {
  return flowOf("root", ["start", "top", "end"], {
    start: startNode(),
    end: endNode(),
    top: flowNode("top", "mid_flow", { publishes: true, ...over.top }),
    mid_flow: flowOf("mid_flow", ["mid", "side"], {
      mid: flowNode("mid", "inner_flow", over.mid),
      side: step("side", over.side),
      inner_flow: flowOf("inner_flow", ["send"], { send: step("send", over.send) }),
    }),
  });
}

describe("cinatra#6415 — the reader of an optional step on a step's path", () => {
  it("a flow with no declaration reads none, and the same flow is a plain publishing shape", () => {
    expect(findOptionalDeclarationOnPath(graph(), "send")).toEqual({ kind: "none" });
    expect(findPublishingAncestor(graph(), "send")).toEqual({ kind: "resolved", nodeId: "top" });
  });

  it("the step's own declaration is read, and says it is the step's own", () => {
    expect(findOptionalDeclarationOnPath(graph({ send: { optional: DECL } }), "send")).toEqual({ kind: "declared", nodeId: "send", own: true });
  });

  it("a node that holds the step is read: a nested node, and the top-level node", () => {
    expect(findOptionalDeclarationOnPath(graph({ mid: { optional: DECL } }), "send")).toEqual({ kind: "declared", nodeId: "mid", own: false });
    expect(findOptionalDeclarationOnPath(graph({ top: { optional: DECL } }), "send")).toEqual({ kind: "declared", nodeId: "top", own: false });
  });

  it("the outermost declaring node on the path is the one named", () => {
    const doc = graph({ top: { optional: DECL }, mid: { optional: DECL }, send: { optional: DECL } });
    expect(findOptionalDeclarationOnPath(doc, "send")).toEqual({ kind: "declared", nodeId: "top", own: false });
  });

  it("a declaration beside the step, not on its path, is not read for the step", () => {
    const doc = graph({ side: { optional: DECL } });
    expect(findOptionalDeclarationOnPath(doc, "send")).toEqual({ kind: "none" });
    expect(findOptionalDeclarationOnPath(doc, "side")).toEqual({ kind: "declared", nodeId: "side", own: true });
  });

  it("only the key is read: a declaration of any value, or of none, is one", () => {
    for (const optional of [true, null, {}, "yes", { tolerates: [] }]) {
      expect(findOptionalDeclarationOnPath(graph({ send: { optional } }), "send").kind, JSON.stringify(optional)).toBe("declared");
    }
  });

  it("a step the walk does not reach, an empty id and a document that is no flow read none", () => {
    expect(findOptionalDeclarationOnPath(graph({ top: { optional: DECL } }), "no-such-step")).toEqual({ kind: "none" });
    expect(findOptionalDeclarationOnPath(graph({ top: { optional: DECL } }), "")).toEqual({ kind: "none" });
    expect(findOptionalDeclarationOnPath(null, "send")).toEqual({ kind: "none" });
    expect(findOptionalDeclarationOnPath([graph()], "send")).toEqual({ kind: "none" });
  });

  it("the step inside the loader's catch node (the form a run's source holds) keeps its own declaration", () => {
    const wrap = "cinatra_optional__send";
    const inner = flowOf("send_flow", ["send"], { send: step("send", { optional: DECL }) });
    const doc = flowOf("root", ["start", wrap, "end"], {
      start: startNode(),
      end: endNode(),
      [wrap]: { component_type: "PluginCatchExceptionNode", id: wrap, name: wrap, flow: inner, except_on: {}, branches: ["next"] },
    });
    expect(findOptionalDeclarationOnPath(doc, "send")).toEqual({ kind: "declared", nodeId: "send", own: true });
    // Not declared inside, not declared: the wrapper alone says nothing.
    const plain = flowOf("root", ["start", wrap, "end"], {
      start: startNode(),
      end: endNode(),
      [wrap]: { component_type: "PluginCatchExceptionNode", id: wrap, name: wrap, flow: flowOf("send_flow", ["send"], { send: step("send") }), except_on: {} },
    });
    expect(findOptionalDeclarationOnPath(plain, "send")).toEqual({ kind: "none" });
  });

  it("two nodes that share the step's id: one declared is enough (the run reads steps by id)", () => {
    const doc = flowOf("root", ["start", "a", "b", "end"], {
      start: startNode(),
      end: endNode(),
      a: flowNode("a", "a_flow"),
      b: flowNode("b", "b_flow"),
      a_flow: flowOf("a_flow", ["dup_a"], { dup_a: step("dup") }),
      b_flow: flowOf("b_flow", ["dup_b"], { dup_b: step("dup", { optional: DECL }) }),
    });
    expect(findOptionalDeclarationOnPath(doc, "dup")).toEqual({ kind: "declared", nodeId: "dup", own: true });
  });

  it("one flow that two top-level nodes run, and only one of them is optional: declared, whichever is read first", () => {
    const build = (order: string[]) => flowOf("root", ["start", ...order, "end"], {
      start: startNode(),
      end: endNode(),
      plain: flowNode("plain", "shared"),
      declared: flowNode("declared", "shared", { optional: DECL }),
      shared: flowOf("shared", ["send"], { send: step("send") }),
    });
    for (const order of [["plain", "declared"], ["declared", "plain"]]) {
      expect(findOptionalDeclarationOnPath(build(order), "send"), order.join(",")).toEqual({ kind: "declared", nodeId: "declared", own: false });
    }
  });

  it("a flow that runs itself ends the walk", () => {
    const doc = flowOf("root", ["start", "loop", "end"], {
      start: startNode(),
      end: endNode(),
      loop: flowNode("loop", "again"),
      again: flowOf("again", ["loop_again", "send"], { loop_again: flowNode("loop_again", "again"), send: step("send") }),
    });
    expect(findOptionalDeclarationOnPath(doc, "send")).toEqual({ kind: "none" });
  });
});

describe("cinatra#6415 — the reader follows the references as the compile and the loader follow them", () => {
  it("a subflow and a nodes list written as bare ids are followed", () => {
    const build = (optional: boolean) => flowOf("root", ["start", "top", "end"], {
      start: startNode(),
      end: endNode(),
      top: { ...flowNode("top", "mid_flow", { publishes: true }), subflow: "mid_flow" },
      mid_flow: { ...flowOf("mid_flow", ["mid"], {
        mid: { ...flowNode("mid", "inner_flow", optional ? { optional: DECL } : undefined), subflow: "inner_flow" },
        inner_flow: { ...flowOf("inner_flow", ["send"], { send: step("send") }), nodes: ["send"], start_node: "send" },
      }), nodes: ["mid"], start_node: "mid" },
    });
    expect(findOptionalDeclarationOnPath(build(true), "send")).toEqual({ kind: "declared", nodeId: "mid", own: false });
    expect(findOptionalDeclarationOnPath(build(false), "send")).toEqual({ kind: "none" });
  });

  it("a flow of an outer registry resolves its own references in the scopes of the node that runs it", () => {
    // `shared_flow` sits in the root registry and lists `send`, which only the registry of the flow that holds the
    // optional node has: the loader reads the shared flow in those scopes, and so does the compile.
    const doc = flowOf("root", ["start", "top", "end"], {
      start: startNode(),
      end: endNode(),
      top: flowNode("top", "mid_flow", { publishes: true }),
      shared_flow: flowOf("shared_flow", ["send"], {}),
      mid_flow: flowOf("mid_flow", ["mid"], {
        mid: flowNode("mid", "shared_flow", { optional: DECL }),
        send: step("send"),
      }),
    });
    expect(findOptionalDeclarationOnPath(doc, "send")).toEqual({ kind: "declared", nodeId: "mid", own: false });
    // The same flow, with nothing optional above the step, reads none.
    ((doc.$referenced_components as Record<string, Node>).mid_flow!.$referenced_components as Record<string, Node>).mid = flowNode("mid", "shared_flow");
    expect(findOptionalDeclarationOnPath(doc, "send")).toEqual({ kind: "none" });
  });

  it("a registry entry that refers to itself, or two that refer to each other, end the walk", () => {
    // Each reference object counts its reads: a walk that follows the cycle without end throws after many reads.
    let reads = 0;
    const reference = (to: string): Node => {
      const entry: Node = {};
      Object.defineProperty(entry, "$component_ref", {
        enumerable: true,
        get: () => {
          if (++reads > 10_000) throw new Error("the walk does not end on a reference cycle");
          return to;
        },
      });
      return entry;
    };
    const doc = flowOf("root", ["start", "top", "end"], {
      start: startNode(),
      end: endNode(),
      top: flowNode("top", "mid_flow", { publishes: true }),
      mid_flow: flowOf("mid_flow", ["loop_a", "self", "send"], {
        loop_a: reference("loop_b"),
        loop_b: reference("loop_a"),
        self: reference("self"),
        send: step("send"),
      }),
    });
    // Nothing is optional here, so the walk has to read every reference before it can answer none.
    let reading: unknown = "the walk did not end";
    try {
      reading = findOptionalDeclarationOnPath(doc, "send");
    } catch {
      // the reading stays as it was
    }
    expect(reading).toEqual({ kind: "none" });
    expect(reads).toBeLessThan(1000);
  });
});
