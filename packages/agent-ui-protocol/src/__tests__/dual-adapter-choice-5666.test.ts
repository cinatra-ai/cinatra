import { afterAll, describe, expect, it } from "vitest";
import { A2UiAdapter, __disconnectSharedA2UiPublisher } from "../a2ui-adapter";
import { DualAdapterDispatch } from "../dual-adapter";
import type { AgentUIAdapter } from "../adapter";
import type { A2UiMessage } from "../a2ui-messages";
import type { StepSurfaceRuling } from "../a2ui-choice-translator";

// cinatra#5941: agent input steps, as the run records them: the A2UI adapter is
// built with a ruling that admits them (core's is in the agents package, which
// depends on this one), and the pause's schema it reads carries the run's facts
// of an agent input. Core's ruling and the run's facts are tested in the agents package.
class AgentInputAdapter extends A2UiAdapter {
  constructor(runId: string, threadId: string, publish: (m: A2UiMessage) => Promise<void>) {
    super(runId, threadId, publish, undefined, undefined, Object.assign(() => true, { runFrame: true }) as unknown as StepSurfaceRuling);
  }
  override onInterrupt(...[schema, ...rest]: Parameters<A2UiAdapter["onInterrupt"]>): void {
    super.onInterrupt({ ...schema, "x-gate-pause-facts": { asksForContext: false, reviewsArtifact: false, publishGate: false } }, ...rest);
  }
}

// cinatra#5666: the run's dual adapter hands a paused step's choice
// declaration to the A2UI adapter, which publishes the choice surface on the
// run's log; the AG-UI side is called exactly as before.

afterAll(async () => { await __disconnectSharedA2UiPublisher(); });

const choice = {
  rowsFrom: "rowsIn",
  selection: "one",
  minSelected: 1,
  question: "Pick a plinth?",
  submitLabel: "Use it",
  emptyText: "No plinth here.",
  errorText: "Plinths unreadable.",
};

function setup() {
  const messages: A2UiMessage[] = [];
  const agUiCalls: unknown[][] = [];
  const agUi = {
    onRunStarted() {}, onRunFinished() {}, onTextDelta() {}, onToolCallStart() {}, onToolCallEnd() {},
    onStateSnapshot() {}, onResume() {},
    onInterrupt: (...args: unknown[]) => { agUiCalls.push(args); },
  } as unknown as AgentUIAdapter;
  const a2ui = new AgentInputAdapter("run-p", "tpl-p", async (m) => { messages.push(m); });
  const dual = new DualAdapterDispatch(agUi, a2ui);
  const interrupt = dual.onInterrupt.bind(dual) as (...args: unknown[]) => void;
  return { messages, agUiCalls, interrupt };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("cinatra#5666 — a paused choice step publishes its surface through the dual adapter", () => {
  it("publishes createSurface, components and data in order, on the gate's surface id", async () => {
    const { messages, agUiCalls, interrupt } = setup();
    interrupt({}, "@example-org/plinth-agent:pick", { rowsIn: [{ id: "p-1", title: "Plinth" }] }, "wayflow-t9", undefined, { declaration: choice, rows: [{ id: "p-1", title: "Plinth" }] });
    await flush();
    expect(messages.map((m) => Object.keys(m).find((k) => k !== "version"))).toEqual([
      "createSurface", "updateComponents", "updateDataModel",
    ]);
    expect((messages[0] as { createSurface: { surfaceId: string } }).createSurface.surfaceId).toBe("run-p:hitl:wayflow-t9");
    const components = (messages[1] as { updateComponents: { components: Array<{ component: string; variant?: string }> } }).updateComponents.components;
    expect(components.find((c) => c.component === "ChoicePicker")?.variant).toBe("mutuallyExclusive");
    expect(agUiCalls).toEqual([[{}, "@example-org/plinth-agent:pick", { rowsIn: [{ id: "p-1", title: "Plinth" }] }, "wayflow-t9", undefined]]);
  });

  it("no rows gives the empty state; a failed read gives the error state", async () => {
    const empty = setup();
    empty.interrupt({}, "x", { rowsIn: [] }, "t1", undefined, { declaration: choice, rows: [] });
    await flush();
    expect(empty.messages).toHaveLength(3);
    expect((empty.messages[2] as { updateDataModel: { value: unknown } }).updateDataModel.value).toEqual({ selection: "one", read: "ok", rows: [] });

    const failed = setup();
    failed.interrupt({}, "x", { rowsIn: { not: "a list" } }, "t2", undefined, { declaration: choice, rows: { not: "a list" } });
    await flush();
    expect(failed.messages).toHaveLength(3);
    expect((failed.messages[2] as { updateDataModel: { value: unknown } }).updateDataModel.value).toEqual({ selection: "one", read: "failed", rows: [] });
    const texts = (failed.messages[1] as { updateComponents: { components: Array<{ text?: string }> } }).updateComponents.components.map((c) => c.text);
    expect(texts).toContain("Plinths unreadable.");
  });

  it("a minimum above the rows delivered gives the error state, never nothing", async () => {
    const { messages, interrupt } = setup();
    const rows = [{ id: "p-1", title: "Plinth" }];
    interrupt({}, "x", { rowsIn: rows }, "t3", undefined, { declaration: { ...choice, selection: "several", minSelected: 2 }, rows });
    await flush();
    expect(messages).toHaveLength(3);
    expect((messages[2] as { updateDataModel: { value: unknown } }).updateDataModel.value).toEqual({ selection: "several", read: "failed", rows: [] });
  });
});
