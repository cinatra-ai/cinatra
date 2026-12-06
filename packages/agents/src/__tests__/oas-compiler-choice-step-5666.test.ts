import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compileOasAgentJson, __resetRegistryCacheForTests, type CompiledAgentOasStep } from "../oas-compiler";
import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";
import type { A2UiMessage } from "@cinatra-ai/agent-ui-protocol";

// cinatra#5666: a flow step (an InputMessageNode gate) declares a choice in
// `metadata.cinatra.choice`; the compiler checks it and carries it on the
// compiled step; a pause of that step publishes the A2UI choice surface over
// the rows of the step input the declaration names. A made-up agent and step.

vi.mock("@cinatra-ai/a2a", () => ({ xaddRunEvent: vi.fn(async () => {}) }));

const PACKAGE = "@example-org/zorbel-agent";

const declaration = {
  rowsFrom: "candidates",
  selection: "several",
  minSelected: 1,
  question: "Which zorbels go on?",
  submitLabel: "Go on",
  emptyText: "No zorbel was found.",
  errorText: "The zorbels could not be read.",
};

function gate(cinatra: Record<string, unknown>): Record<string, unknown> {
  return {
    component_type: "InputMessageNode",
    id: "pick_gate",
    name: "pick_gate",
    inputs: [{ title: "candidates", type: "array" }],
    metadata: { cinatra: { surfaceGateInputs: true, ...cinatra } },
    outputs: [{ title: "picked", type: "string" }],
  };
}

function agentJson(gateNode: Record<string, unknown>): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "zorbel-flow",
    name: "Zorbel Flow",
    metadata: { cinatra: { type: "flow" } },
    inputs: [{ title: "candidates", type: "array" }],
    outputs: [],
    start_node: { $component_ref: "startNode" },
    nodes: [{ $component_ref: "startNode" }, { $component_ref: "pick_gate" }, { $component_ref: "endNode" }],
    control_flow_connections: [
      { component_type: "ControlFlowEdge", name: "e1", from_node: { $component_ref: "startNode" }, to_node: { $component_ref: "pick_gate" } },
      { component_type: "ControlFlowEdge", name: "e2", from_node: { $component_ref: "pick_gate" }, to_node: { $component_ref: "endNode" } },
    ],
    data_flow_connections: [
      {
        component_type: "DataFlowEdge",
        name: "d1",
        source_node: { $component_ref: "startNode" },
        source_output: "candidates",
        destination_node: { $component_ref: "pick_gate" },
        destination_input: "candidates",
      },
    ],
    $referenced_components: {
      startNode: {
        component_type: "StartNode",
        id: "startNode",
        name: "Setup",
        inputs: [{ title: "candidates", type: "array" }],
        metadata: { cinatra: { required: [], hidden: ["candidates"] } },
      },
      pick_gate: gateNode,
      endNode: { component_type: "EndNode", id: "endNode", name: "End", outputs: [] },
    },
  };
}

let tempDir: string;
beforeEach(() => {
  __resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "oas5666-"));
});
afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

async function compile(gateNode: Record<string, unknown>) {
  const p = path.join(tempDir, "agent.json");
  writeFileSync(p, JSON.stringify(agentJson(gateNode), null, 2));
  return compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(tempDir, "components.json") });
}

async function gateStepOf(gateNode: Record<string, unknown>): Promise<{ steps: CompiledAgentOasStep[]; step: CompiledAgentOasStep }> {
  const res = await compile(gateNode);
  expect(res.ok, res.ok ? "" : res.error).toBe(true);
  if (!res.ok) throw new Error("unreachable");
  const steps = res.value.approvalPolicy.steps;
  const step = steps.find((s) => s.nodeType === "input_message");
  expect(step).toBeTruthy();
  return { steps, step: step! };
}

// The pause's own lookup (execution.ts reads the paused step's choice with
// it), loaded inside the tests so this file still loads where it is missing.
type ReadChoice = (steps: unknown, at: { stepNumber: number | null } | { node: string }) => { declaration: Record<string, unknown>; gateNode: string } | undefined;
async function loadReadChoice(): Promise<ReadChoice> {
  const modulePath = "../orchestrator-gate-predicate";
  const mod = (await import(/* @vite-ignore */ modulePath)) as { readPausedStepChoice?: ReadChoice };
  expect(typeof mod.readPausedStepChoice).toBe("function");
  return mod.readPausedStepChoice!;
}

/** Pause the step: the real A2UI adapter with the choice the pause resolves. */
async function pause(steps: unknown, step: CompiledAgentOasStep, values: Record<string, unknown>): Promise<A2UiMessage[]> {
  const readChoice = await loadReadChoice();
  const choice = readChoice(steps, { stepNumber: step.stepNumber });
  const messages: A2UiMessage[] = [];
  const adapter = new A2UiAdapter("run-z", "tpl-z", async (m) => { messages.push(m); });
  (adapter.onInterrupt as (...args: unknown[]) => void)(
    step.inputMessageSchema ?? {}, step.xRenderer ?? "", values, "wayflow-t1", undefined,
    choice ? { declaration: choice.declaration, rows: values[choice.declaration.rowsFrom as string] } : undefined,
  );
  await new Promise((r) => setTimeout(r, 0));
  return messages;
}

type Component = { id: string; component: string; text?: string; options?: Array<{ value: string }> };
function surface(messages: A2UiMessage[]) {
  const all = messages as Array<{
    createSurface?: { surfaceId: string };
    updateComponents?: { components: Component[] };
    updateDataModel?: { value: Record<string, unknown> };
  }>;
  return {
    created: all.find((m) => m.createSurface)?.createSurface,
    components: all.find((m) => m.updateComponents)?.updateComponents?.components ?? [],
    data: all.find((m) => m.updateDataModel)?.updateDataModel?.value,
  };
}

describe("cinatra#5666 — a flow step declares a choice", () => {
  it("the compiled step carries the declaration, and pausing it publishes a choice surface with the step's rows", async () => {
    const { steps, step } = await gateStepOf(gate({ choice: declaration }));
    expect(step.choice).toEqual(declaration);
    expect(step.choiceGateNode).toBe("pick_gate");

    const rows = [
      { id: "z-1", title: "First zorbel", detail: "Plinth" },
      { id: "z-2", title: "Second zorbel" },
    ];
    const s = surface(await pause(steps, step, { candidates: rows }));
    expect(s.created?.surfaceId).toBe("run-z:hitl:wayflow-t1");
    const picker = s.components.find((c) => c.component === "ChoicePicker");
    expect(picker?.options?.map((o) => o.value)).toEqual(["z-1", "z-2"]);
    expect(s.components.find((c) => c.id === "question")?.text).toBe(declaration.question);
    expect(s.data).toEqual({ selection: "several", minSelected: 1, read: "ok", selected: [], rows });
  });

  it("no rows: the surface shows the empty text and nothing to pick", async () => {
    const { steps, step } = await gateStepOf(gate({ choice: declaration }));
    const s = surface(await pause(steps, step, { candidates: [] }));
    expect(s.components.find((c) => c.id === "empty")?.text).toBe(declaration.emptyText);
    expect(s.components.some((c) => c.component === "ChoicePicker")).toBe(false);
    expect(s.data).toEqual({ read: "ok", rows: [] });
  });

  it("a failed read (the input holds no list of rows): the surface shows the error text and nothing to pick", async () => {
    const { steps, step } = await gateStepOf(gate({ choice: declaration }));
    const dup = { id: "z-1", title: "x" };
    for (const values of [{}, { candidates: "not rows" }, { candidates: [{ id: 1, title: "x" }] }, { candidates: [dup, dup] }]) {
      const s = surface(await pause(steps, step, values));
      expect(s.components.find((c) => c.id === "error")?.text, JSON.stringify(values)).toBe(declaration.errorText);
      expect(s.components.some((c) => c.component === "ChoicePicker")).toBe(false);
      expect(s.data).toEqual({ read: "failed", rows: [] });
    }
  });

  it("a minimum above the rows delivered: the surface shows the error text, never nothing", async () => {
    const { steps, step } = await gateStepOf(gate({ choice: { ...declaration, minSelected: 3 } }));
    const s = surface(await pause(steps, step, { candidates: [{ id: "z-1", title: "x" }, { id: "z-2", title: "y" }] }));
    expect(s.components.find((c) => c.id === "error")?.text).toBe(declaration.errorText);
    expect(s.data).toEqual({ read: "failed", rows: [] });
  });

  it("an invalid declaration is a compile error naming the step and the key", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...declaration, rowsFrom: "missing" }, 'InputMessageNode "pick_gate" metadata.cinatra.choice.rowsFrom'],
      [{ ...declaration, selection: "many" }, 'InputMessageNode "pick_gate" metadata.cinatra.choice.selection'],
      [{ ...declaration, selection: "one", minSelected: 2 }, 'InputMessageNode "pick_gate" metadata.cinatra.choice.minSelected'],
      [{ ...declaration, minSelected: -1 }, 'InputMessageNode "pick_gate" metadata.cinatra.choice.minSelected'],
      [{ ...declaration, question: "" }, 'InputMessageNode "pick_gate" metadata.cinatra.choice.question'],
      [{ ...declaration, extra: true }, 'InputMessageNode "pick_gate" metadata.cinatra.choice.extra'],
    ];
    const withoutEmptyText: Record<string, unknown> = { ...declaration };
    delete withoutEmptyText.emptyText;
    cases.push([withoutEmptyText, 'InputMessageNode "pick_gate" metadata.cinatra.choice.emptyText']);
    const noSurfacing = await compile(gate({ choice: declaration, surfaceGateInputs: false }));
    expect(noSurfacing.ok).toBe(false);
    if (!noSurfacing.ok) expect(noSurfacing.error).toContain('InputMessageNode "pick_gate" metadata.cinatra.choice needs metadata.cinatra.surfaceGateInputs to be true');
    for (const [choice, expected] of cases) {
      const res = await compile(gate({ choice }));
      expect(res.ok, JSON.stringify(choice)).toBe(false);
      if (res.ok) continue;
      expect(res.error.startsWith("INVALID_CHOICE_DECLARATION: ")).toBe(true);
      expect(res.error).toContain(expected);
    }
  });

  it("a step without the declaration compiles and pauses as before", async () => {
    const { steps, step } = await gateStepOf(gate({ renderer: `${PACKAGE}:pick` }));
    expect("choice" in step).toBe(false);
    const readChoice = await loadReadChoice();
    expect(readChoice(steps, { stepNumber: step.stepNumber })).toBeUndefined();
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-z", "tpl-z", async (m) => { messages.push(m); });
    adapter.onInterrupt(step.inputMessageSchema ?? {}, step.xRenderer ?? "", { candidates: [{ id: "z-1", title: "x" }] }, "wayflow-t1");
    await new Promise((r) => setTimeout(r, 0));
    expect(messages).toEqual([]);
  });
});
