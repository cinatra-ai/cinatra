import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { A2UiMessage } from "../a2ui-messages";
import { A2UI_FRAME_MAX_BYTES } from "../a2ui-messages";
import { A2UiAdapter, __disconnectSharedA2UiPublisher, publishA2UiEvent } from "../a2ui-adapter";
import { translateChoiceStepToA2Ui, type ChoiceStepDeclaration, type StepSurfaceRuling } from "../a2ui-choice-translator";

// cinatra#5941: an agent input step, as the run records it: the adapter is
// built with a ruling that admits it (core's is in the agents package, which
// depends on this one), and the pause's schema carries the run's facts of an
// agent input. Core's ruling and the run's facts are tested in the agents package.
class AgentInputAdapter extends A2UiAdapter {
  constructor(runId: string, threadId: string, publish: (m: A2UiMessage) => Promise<void>) {
    super(runId, threadId, publish, undefined, undefined, Object.assign(() => true, { runFrame: true }) as unknown as StepSurfaceRuling);
  }
  override onInterrupt(...[schema, ...rest]: Parameters<A2UiAdapter["onInterrupt"]>): void {
    super.onInterrupt({ ...schema, "x-gate-pause-facts": { asksForContext: false, reviewsArtifact: false, publishGate: false } }, ...rest);
  }
}

// cinatra#5680: the publisher refuses to write an A2UI frame whose run log
// entry is above the byte bound, and a choice step whose surface is refused
// publishes its error surface instead.

const h = vi.hoisted(() => ({
  xadd: vi.fn<(runId: string, entry: Record<string, unknown>) => Promise<string>>(async () => "1-0"),
  publish: vi.fn<(channel: string, data: string) => Promise<number>>(async () => 1),
}));

vi.mock("@cinatra-ai/a2a", () => ({ xaddRunEvent: h.xadd }));
vi.mock("ioredis", () => ({
  Redis: class {
    publish = h.publish;
    async quit() {}
  },
}));

afterAll(async () => { await __disconnectSharedA2UiPublisher(); });
beforeEach(() => { h.xadd.mockClear(); h.publish.mockClear(); });

const RUN = "run-b";
const SURFACE = `${RUN}:hitl:t1`;
// The run log entry as the publisher writes it; every text here is ASCII, so its length is its bytes.
const entryBytes = (m: A2UiMessage) => JSON.stringify({ ...(m as object), channel: "a2ui" }).length;

function dataFrameOfEntryBytes(n: number): A2UiMessage {
  const make = (pad: string) =>
    ({ version: "v0.9", updateDataModel: { surfaceId: SURFACE, path: "/", value: { pad } } }) as unknown as A2UiMessage;
  return make("x".repeat(n - entryBytes(make(""))));
}

const declaration: ChoiceStepDeclaration = {
  rowsFrom: "rowsIn",
  selection: "one",
  minSelected: 1,
  question: "Pick a plinth?",
  submitLabel: "Use it",
  emptyText: "No plinth here.",
  errorText: "Plinths unreadable.",
};

/** Rows whose data model frame has a run log entry of exactly `n` bytes. */
function rowsOfEntryBytes(n: number) {
  const rowsWith = (title: string) => [{ id: "p-1", title }];
  const base = entryBytes(translateChoiceStepToA2Ui(SURFACE, { declaration, rows: rowsWith("") })[2]);
  return rowsWith("x".repeat(n - base));
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function choiceAdapter() {
  const messages: A2UiMessage[] = [];
  const adapter = new AgentInputAdapter(RUN, "tpl-b", async (m) => { messages.push(m); });
  return { messages, adapter };
}

describe("cinatra#5680 — the A2UI publisher bounds a frame's bytes", () => {
  it("writes a frame whose run log entry is exactly the bound, on the log and the live channel", async () => {
    const frame = dataFrameOfEntryBytes(A2UI_FRAME_MAX_BYTES);
    expect(entryBytes(frame)).toBe(A2UI_FRAME_MAX_BYTES);
    await publishA2UiEvent(RUN, frame);
    expect(h.xadd).toHaveBeenCalledTimes(1);
    expect(h.xadd.mock.calls[0][1]).toEqual({ ...(frame as object), channel: "a2ui" });
    expect(h.publish).toHaveBeenCalledTimes(1);
  });

  it("refuses a frame one byte above the bound and writes nothing", async () => {
    const frame = dataFrameOfEntryBytes(A2UI_FRAME_MAX_BYTES + 1);
    expect(entryBytes(frame)).toBe(A2UI_FRAME_MAX_BYTES + 1);
    await expect(publishA2UiEvent(RUN, frame)).rejects.toThrow(/above/);
    expect(h.xadd).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it("a choice step whose frames are within the bound publishes its picker surface", async () => {
    const rows = rowsOfEntryBytes(A2UI_FRAME_MAX_BYTES);
    const { messages, adapter } = choiceAdapter();
    adapter.onInterrupt({}, "x", { rowsIn: rows }, "t1", undefined, { declaration, rows });
    await flush();
    expect(messages).toHaveLength(3);
    expect(entryBytes(messages[2])).toBe(A2UI_FRAME_MAX_BYTES);
    expect((messages[2] as { updateDataModel: { value: { read: string } } }).updateDataModel.value.read).toBe("ok");
  });

  it("a choice step whose surface has a frame one byte above the bound publishes its error surface", async () => {
    const rows = rowsOfEntryBytes(A2UI_FRAME_MAX_BYTES + 1);
    const { messages, adapter } = choiceAdapter();
    adapter.onInterrupt({}, "x", { rowsIn: rows }, "t1", undefined, { declaration, rows });
    await flush();
    expect(messages).toEqual(translateChoiceStepToA2Ui(SURFACE, { declaration, rows: null }));
    expect((messages[2] as { updateDataModel: { value: unknown } }).updateDataModel.value).toEqual({ selection: declaration.selection, read: "failed", rows: [] });
    const texts = (messages[1] as { updateComponents: { components: Array<{ text?: string }> } }).updateComponents.components.map((c) => c.text);
    expect(texts).toContain("Plinths unreadable.");
  });
});
