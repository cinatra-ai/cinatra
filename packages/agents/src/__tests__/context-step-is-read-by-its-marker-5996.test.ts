// "IS THIS STEP THE HOST'S CONTEXT STEP?" HAS ONE READING (cinatra#5996).
//
// A context step is told by the marker of the step that wraps its flow, never
// by what a gate is called. The compiler asks it to tell a review step whose
// sub-flow only pauses for context (no renderer-gate slot) from one that really
// pauses for a person. The packages and flows here are made up.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import * as artifactBinding from "../artifact-binding";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";

type Node = Record<string, unknown>;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const ref = (id: string) => ({ $component_ref: id });
const edge = (from: string, to: string) => ({ component_type: "ControlFlowEdge", name: `${from}_${to}`, from_node: ref(from), to_node: ref(to) });
const marker = (slotId: string) => ({ purpose: `author-placed-context-resolution-for-${slotId}` });

const gate = (id: string, renderer: string): Node => ({
  component_type: "InputMessageNode", id, name: id,
  metadata: { cinatra: { requiresApproval: true, renderer } },
  outputs: [{ title: `${id}_out`, type: "string" }],
});
const flow = (id: string, components: Node[]): Node => ({
  agentspec_version: "26.1.0", component_type: "Flow", id, name: id, metadata: { cinatra: { type: "leaf" } }, inputs: [], outputs: [],
  start_node: ref(components[0]!.id as string),
  nodes: components.filter((c) => c.component_type !== "Flow").map((c) => ref(c.id as string)),
  control_flow_connections: [],
  $referenced_components: Object.fromEntries(components.map((c) => [c.id as string, c])),
});
const flowNode = (id: string, subflowId: string, cinatra: Node): Node => ({
  component_type: "FlowNode", id, name: id, subflow: ref(subflowId), metadata: { cinatra },
});

/** Compiles a made-up flow with one review step over `child` (its `subflow` value `subflow`, a reference by default) and returns that step's `firesRendererGate`. */
async function reviewStepFires(child: Node, stepMarker: Node = {}, subflow: unknown = ref(child.id as string), rootHolds: Node[] = []): Promise<boolean | undefined> {
  const review = {
    ...flowNode("review", child.id as string, {
      packageName: "@example-org/made-up-child",
      gateSteps: [{ name: "Review", description: "Review", renderer: "@example-org/made-up-child:output", hitlOwnedBy: "self", gateCount: 1 }],
      ...stepMarker,
    }),
    subflow,
  };
  const doc = {
    ...flow("made-up-flow", [
      { component_type: "StartNode", id: "start", name: "Start", inputs: [] },
      review,
      { component_type: "EndNode", id: "end", name: "End", outputs: [] },
      child,
      ...rootHolds,
    ]),
    metadata: { cinatra: { type: "orchestrator" } },
    control_flow_connections: [edge("start", "review"), edge("review", "end")],
  };
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "context-marker-5996-"));
  try {
    const oasSourcePath = path.join(dir, "oas.json");
    writeFileSync(oasSourcePath, JSON.stringify(doc));
    const res = await compileOasAgentJson({ packageName: "@example-org/made-up-agent", oasSourcePath, registryPath: path.join(dir, "components.json") });
    if (!res.ok) throw new Error(res.error);
    const step = res.value.approvalPolicy.steps.find((s) => s.name === "Review");
    expect(step).toBeDefined();
    return step!.firesRendererGate;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const contextFlow = () => flow("ask-flow", [gate("ask_gate", "@example-org/made-up-picker:picker")]);

describe("the compiler tells the host's context step by its marker (cinatra#5996)", () => {
  it("a review step whose sub-flow only holds a marked context step takes no slot, whatever the gate is called", async () => {
    const child = flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), contextFlow()]);
    expect(await reviewStepFires(child)).toBe(false);
  });

  it("a review step that is itself the marked context step takes no slot", async () => {
    expect(await reviewStepFires(contextFlow(), marker("madeUpSlot"))).toBe(false);
  });

  it("a gate that is only named like a context gate is an ordinary pause and takes its slot", async () => {
    const child = flow("child-flow", [gate("ctx-madeUpSlot-context_select_gate", "@example-org/made-up-agent:context-selector")]);
    expect(await reviewStepFires(child)).toBeUndefined();
  });

  const send = (data: unknown): Node => ({ component_type: "ApiNode", id: "send", name: "Send", url: "https://api.example.test/send", http_method: "POST", data, outputs: [] });
  const reviewGate = () => gate("review_gate", "@example-org/made-up-child:output");

  it("a marker in a step's payload is data: the real gate of the flow it names takes its slot", async () => {
    const copy = flowNode("copied", "child-flow", marker("madeUpSlot"));
    for (const data of [{ step: copy }, { $referenced_components: { copied: copy } }, [copy]]) {
      expect(await reviewStepFires(flow("child-flow", [send(data), reviewGate()])), JSON.stringify(data)).toBeUndefined();
    }
    const inMetadata = { ...send({}), metadata: { cinatra: { note: copy } } };
    expect(await reviewStepFires(flow("child-flow", [inMetadata, reviewGate()]))).toBeUndefined();
  });

  it("a gate in a step's payload is data: it is no pause", async () => {
    const child = flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), contextFlow(), send({ step: reviewGate() })]);
    expect(await reviewStepFires(child)).toBe(false);
  });

  it("a flow of the same id in another part of the document is another flow", async () => {
    const inner = flow("inner-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), contextFlow()]);
    const child = flow("child-flow", [flowNode("inner", "inner-flow", {}), inner, flowNode("real", "ask-flow", {}), flow("ask-flow", [reviewGate()])]);
    expect(await reviewStepFires(child)).toBeUndefined();
  });

  it("a flow that a step without the marker wraps as well is a real pause there", async () => {
    const child = flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), flowNode("ask_again", "ask-flow", {}), contextFlow()]);
    expect(await reviewStepFires(child)).toBeUndefined();
  });

  it("a marker on something that is no flow step marks nothing", async () => {
    const child = flow("child-flow", [{ ...flowNode("ask_context", "ask-flow", marker("madeUpSlot")), component_type: "MapNode" }, contextFlow()]);
    expect(await reviewStepFires(child)).toBeUndefined();
  });

  it("a marked step whose flow is written in place takes no slot", async () => {
    const step = { ...flowNode("ask_context", "ask-flow", marker("madeUpSlot")), subflow: contextFlow() };
    expect(await reviewStepFires(flow("child-flow", [step]))).toBe(false);
  });

  // red-first-pin: a sub-flow that holds a marked context step and a review gate of its own takes its slot
  it("a sub-flow that holds a marked context step and a review gate of its own takes its slot", async () => {
    const child = flow("child-flow", [
      flowNode("ask_context", "ask-flow", marker("madeUpSlot")),
      contextFlow(),
      gate("review_gate", "@example-org/made-up-child:output"),
    ]);
    expect(await reviewStepFires(child)).toBeUndefined();
  });

  // The run leaves out only the context pause itself: every other pause of the
  // flow a marker wraps is real.
  // red-first-pin: a review gate in the marked flow beside its context pause takes its slot
  it("a review gate in the marked flow beside its context pause takes its slot", async () => {
    const askFlow = flow("ask-flow", [gate("ask_gate", "@example-org/made-up-picker:picker"), reviewGate()]);
    expect(await reviewStepFires(flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), askFlow]))).toBeUndefined();
    expect(await reviewStepFires(askFlow, marker("madeUpSlot"))).toBeUndefined();
  });

  // red-first-pin: a review gate in a flow that the marked flow holds takes its slot
  it("a review gate in a flow that the marked flow holds takes its slot", async () => {
    const inner = flow("inner-flow", [reviewGate()]);
    const askFlow = flow("ask-flow", [gate("ask_gate", "@example-org/made-up-picker:picker"), flowNode("more", "inner-flow", {}), inner]);
    expect(await reviewStepFires(flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), askFlow]))).toBeUndefined();
  });

  // A marked flow's pause is left out only when the compiler reads that flow whole: one pause, no flow inside it,
  // and every reference naming a component of its own. Every other marked flow is read as firing.
  // red-first-pin: a marked flow that holds a step naming a flow of an enclosing scope fires, whatever that flow holds
  it("a marked flow that holds a step naming a flow of an enclosing scope fires, whatever that flow holds", async () => {
    for (const outer of [flow("outer-flow", [reviewGate()]), flow("outer-flow", [gate("quiet_gate", "@example-org/made-up-picker:picker")])]) {
      const askFlow = flow("ask-flow", [gate("ask_gate", "@example-org/made-up-picker:picker"), flowNode("more", "outer-flow", {})]);
      const child = flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), askFlow, outer]);
      expect(await reviewStepFires(child), "a marked flow that names a flow of an enclosing scope fires").toBeUndefined();
    }
  });

  // red-first-pin: a marked flow whose node is a component of an enclosing scope fires
  it("a marked flow whose node is a component of an enclosing scope fires", async () => {
    const pick = gate("ask_gate", "@example-org/made-up-picker:picker");
    const askFlow = { ...flow("ask-flow", [pick]), $referenced_components: {} };
    expect(await reviewStepFires(flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), askFlow, pick]))).toBeUndefined();
  });

  // red-first-pin: a marked flow that holds a step naming its flow by the bare id, or a flow written in place, fires
  it("a marked flow that holds a step naming its flow by the bare id, or a flow written in place, fires", async () => {
    const bare = { ...flowNode("more", "inner-flow", {}), subflow: "inner-flow" };
    const inPlace = { ...flowNode("more", "inner-flow", {}), subflow: flow("inner-flow", [gate("quiet_gate", "@example-org/made-up-picker:picker")]) };
    for (const step of [bare, inPlace]) {
      const askFlow = flow("ask-flow", [gate("ask_gate", "@example-org/made-up-picker:picker"), step, flow("inner-flow", [gate("quiet_gate", "@example-org/made-up-picker:picker")])]);
      expect(await reviewStepFires(flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), askFlow]))).toBeUndefined();
    }
  });

  // The scan follows no reference out of the flow the review step holds: a flow
  // that names a component it does not hold itself is read as firing.
  it("a review step's flow whose node is held by the enclosing scope fires, in every form the flow is held", async () => {
    const real = gate("review_gate", "@example-org/made-up-child:output");
    const child = { ...flow("child-flow", [real]), $referenced_components: {} };
    for (const subflow of ["child-flow", child, ref("child-flow")]) {
      expect(await reviewStepFires(child, {}, subflow, [real]), "a review flow whose node is held by the enclosing scope fires").toBeUndefined();
    }
  });

  // A flow that any structural holder other than the marker's own `subflow` reaches is used elsewhere too, and is
  // no context step: its pause takes the slot. Every holder key of the one list is tried.
  it.each(artifactBinding.NESTING_KEYS.filter((key) => key !== "$referenced_components"))(
    "a marked flow that a component also reaches through `%s` is no context step",
    async (key) => {
      const holder = { component_type: "ExampleHolder", id: "reuse", name: "reuse", [key]: ref("ask-flow") };
      const child = flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), contextFlow(), holder]);
      expect(await reviewStepFires(child), "a marked flow reached through another holder too is no context step").toBeUndefined();
    },
  );

  // A holder may hold lists of lists (`relationships`, for one): every level is read.
  const nestedIn = (value: unknown, depth: number): unknown => (depth === 0 ? value : nestedIn([value], depth - 1));

  // red-first-pin: a marked flow whose node names a component of an enclosing scope through a list of lists fires
  it("a marked flow whose node names a component of an enclosing scope through a list of lists fires", async () => {
    for (const depth of [2, 3]) {
      for (const held of [ref("outer-agent"), "outer-agent"]) {
        const holder = { component_type: "ExampleHolder", id: "rel", name: "rel", relationships: nestedIn(held, depth) };
        const askFlow = flow("ask-flow", [gate("ask_gate", "@example-org/made-up-picker:picker"), holder]);
        // The component it names can pause, and sits in the enclosing scope.
        const outer = { ...reviewGate(), id: "outer-agent", name: "outer-agent" };
        const child = flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), askFlow]);
        expect(await reviewStepFires(child, {}, ref("child-flow"), [outer]), `${JSON.stringify(held)} ${depth} lists deep`).toBeUndefined();
      }
    }
  });

  // red-first-pin: a marked flow that holds a reference anywhere, payload included, at any depth, fires
  it("a marked flow that holds a reference anywhere, payload included, at any depth, fires", async () => {
    const ask = gate("ask_gate", "@example-org/made-up-picker:picker");
    const askFlow = flow("ask-flow", [{ ...ask, metadata: { cinatra: { requiresApproval: true, note: [[[ref("ask_gate")]]] } } }]);
    expect(await reviewStepFires(flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), askFlow]))).toBeUndefined();
  });

  // red-first-pin: a review step's flow whose node names a component of the enclosing scope through a list of lists fires
  it("a review step's flow whose node names a component of the enclosing scope through a list of lists fires", async () => {
    for (const depth of [2, 3]) {
      const holder = { component_type: "ExampleHolder", id: "rel", name: "rel", relationships: nestedIn(ref("outer-agent"), depth) };
      const outer = { ...reviewGate(), id: "outer-agent", name: "outer-agent" };
      const child = flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), contextFlow(), holder]);
      expect(await reviewStepFires(child, {}, ref("child-flow"), [outer]), `${depth} lists deep`).toBeUndefined();
    }
  });

  // red-first-pin: a marked flow that another holder reaches through a list of lists is no context step
  it("a marked flow that another holder reaches through a list of lists is no context step", async () => {
    for (const depth of [2, 3]) {
      for (const held of [ref("ask-flow"), "ask-flow"]) {
        const holder = { component_type: "ExampleHolder", id: "reuse", name: "reuse", relationships: nestedIn(held, depth) };
        const child = flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), contextFlow(), holder]);
        expect(await reviewStepFires(child), `${JSON.stringify(held)} ${depth} lists deep`).toBeUndefined();
      }
    }
  });

  // A reference is read in both forms the loader accepts: `{ "$component_ref": id }` and the bare id.
  it("a marked step that names its flow by the bare id takes no slot", async () => {
    const step = { ...flowNode("ask_context", "ask-flow", marker("madeUpSlot")), subflow: "ask-flow" };
    expect(await reviewStepFires(flow("child-flow", [step, contextFlow()]))).toBe(false);
  });

  it("a review step that names its sub-flow by the bare id is read through it", async () => {
    const child = flow("child-flow", [flowNode("ask_context", "ask-flow", marker("madeUpSlot")), contextFlow()]);
    expect(await reviewStepFires(child, {}, "child-flow")).toBe(false);
  });

  // red-first-pin: a step whose flow no reference resolves is read as a real pause
  it("a step whose flow no reference resolves is read as a real pause", async () => {
    for (const subflow of ["no-such-flow", { $component_ref: 7 }, 7]) {
      // The marker marks nothing: the pause of the flow it meant counts.
      const step = { ...flowNode("ask_context", "ask-flow", marker("madeUpSlot")), subflow };
      expect(await reviewStepFires(flow("child-flow", [step, contextFlow()])), JSON.stringify(subflow)).toBeUndefined();
      // A review step whose own flow is not found keeps its slot.
      expect(await reviewStepFires(contextFlow(), marker("madeUpSlot"), subflow), JSON.stringify(subflow)).toBeUndefined();
    }
  });
});

describe("the marker's prefixes are written once (cinatra#5996)", () => {
  /** Product sources only: no tests, no declarations, no generated or vendored code. */
  function sources(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!/^(__.*__|node_modules|tests?|dist|generated|\..*)$/.test(entry.name)) sources(full, out);
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(test|spec|d)\.[cm]?[jt]sx?$/.test(entry.name)) out.push(full);
    }
    return out;
  }

  it("one TypeScript module of core writes them", () => {
    const roots = ["src", ...readdirSync(path.join(REPO_ROOT, "packages")).map((p) => `packages/${p}/src`)];
    const writers = roots
      .flatMap((root) => {
        try {
          return sources(path.join(REPO_ROOT, root));
        } catch {
          return []; // a package without a src folder
        }
      })
      // A string that starts with a prefix; `<slotId>` after it is prose in a comment.
      .filter((file) => /["'`](?:author-placed|loader-injected)-context-resolution-for-(?!<)/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(REPO_ROOT, file));
    expect(writers).toEqual(["packages/agents/src/artifact-binding.ts"]);
  });

  it("the loader's own copy, in another language, holds the same two prefixes", () => {
    const loader = readFileSync(path.join(REPO_ROOT, "docker/wayflow/context_subflow_injection.py"), "utf8");
    const read = (name: string) => new RegExp(`^${name} = "([^"]+)"$`, "m").exec(loader)?.[1];
    expect({ "author-placed": read("AUTHOR_PLACED_PURPOSE_PREFIX"), "loader-injected": read("LOADER_INJECTED_PURPOSE_PREFIX") }).toEqual(
      artifactBinding.CONTEXT_MARKER_PREFIXES,
    );
  });
});
