import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { A2UiMessage } from "../a2ui-messages";
import { A2UI_FRAME_MAX_BYTES } from "../a2ui-messages";
import { readA2UiFrame } from "../a2ui-messages";
import { readA2UiSurface } from "../a2ui-surface-reader";
import { A2UiAdapter, __disconnectSharedA2UiPublisher, publishA2UiEvent } from "../a2ui-adapter";
import { translateChoiceStepToA2Ui, type ChoiceStepDeclaration } from "../a2ui-choice-translator";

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
// The run log entry as the publisher writes it, in UTF-8 bytes.
const entryBytes = (m: A2UiMessage) => Buffer.byteLength(JSON.stringify({ ...(m as object), channel: "a2ui" }));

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

/**
 * Rows within the surface reader's bounds whose data model frame has a run log entry of exactly `n` UTF-8 bytes: rows
 * of 2000 three-byte characters, then ASCII rows up to the exact size.
 */
function shownRowsOfEntryBytes(n: number) {
  const rows: Array<{ id: string; title: string }> = [];
  const bytes = () => entryBytes(translateChoiceStepToA2Ui(SURFACE, { declaration, rows })[2]);
  while (bytes() < n - 8000) rows.push({ id: `p-${rows.length}`, title: "\u20ac".repeat(2000) });
  for (;;) {
    const row = { id: `p-${rows.length}`, title: "" };
    rows.push(row);
    const left = n - bytes();
    row.title = "x".repeat(left <= 2000 ? left : Math.min(2000, left - 500));
    if (left <= 2000) return rows;
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function choiceAdapter() {
  const messages: A2UiMessage[] = [];
  const adapter = new A2UiAdapter(RUN, "tpl-b", async (m) => { messages.push(m); });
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
    const rows = shownRowsOfEntryBytes(A2UI_FRAME_MAX_BYTES);
    const { messages, adapter } = choiceAdapter();
    adapter.onInterrupt({}, "x", { rowsIn: rows }, "t1", undefined, { declaration, rows });
    await flush();
    expect(messages).toHaveLength(3);
    expect(entryBytes(messages[2])).toBe(A2UI_FRAME_MAX_BYTES);
    expect((messages[2] as { updateDataModel: { value: { read: string } } }).updateDataModel.value.read).toBe("ok");
  });

  it("a choice step whose surface has a frame one byte above the bound publishes its error surface", async () => {
    const rows = shownRowsOfEntryBytes(A2UI_FRAME_MAX_BYTES + 1);
    const { messages, adapter } = choiceAdapter();
    adapter.onInterrupt({}, "x", { rowsIn: rows }, "t1", undefined, { declaration, rows });
    await flush();
    expect(messages).toEqual(translateChoiceStepToA2Ui(SURFACE, { declaration, rows: null }));
    expect((messages[2] as { updateDataModel: { value: unknown } }).updateDataModel.value).toEqual({ selection: declaration.selection, read: "failed", rows: [] });
    const texts = (messages[1] as { updateComponents: { components: Array<{ text?: string }> } }).updateComponents.components.map((c) => c.text);
    expect(texts).toContain("This list could not be read.");
  });
});

describe("cinatra#7457 — the publisher gives no picker for a list the surface reader refuses", () => {
  type Row = { id: string; title: string; detail?: string };
  const long = (n: number) => "x".repeat(n);
  const rowsOf = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `p-${i}`, title: `Plinth ${i}` }));

  async function published(rows: Row[], step: Partial<ChoiceStepDeclaration> = {}) {
    const { messages, adapter } = choiceAdapter();
    adapter.onInterrupt({}, "x", { rowsIn: rows }, "t1", undefined, { declaration: { ...declaration, ...step }, rows });
    await flush();
    return {
      read: (messages[2] as { updateDataModel: { value: { read: string } } }).updateDataModel.value.read,
      shown: readA2UiSurface(messages.map((m) => readA2UiFrame(m, RUN))).ok,
    };
  }

  it.each<{ what: string; rows: Row[]; step?: Partial<ChoiceStepDeclaration> }>([
    { what: "200 rows", rows: rowsOf(200) },
    { what: "a row id of 128 characters", rows: [{ id: long(128), title: "Plinth" }] },
    { what: "a title of 2000 characters", rows: [{ id: "p-1", title: long(2000) }] },
    { what: "a detail of 2000 characters", rows: [{ id: "p-1", title: "Plinth", detail: long(2000) }] },
    { what: "a question of 2000 characters", rows: rowsOf(1), step: { question: long(2000) } },
    { what: "a button label of 2000 characters", rows: rowsOf(1), step: { submitLabel: long(2000) } },
  ])("$what: the picker is published and the reader shows it", async ({ rows, step }) => {
    expect(await published(rows, step)).toEqual({ read: "ok", shown: true });
  });

  it.each<{ what: string; rows: Row[]; step?: Partial<ChoiceStepDeclaration> }>([
    { what: "201 rows", rows: rowsOf(201) },
    { what: "a row id of 129 characters", rows: [{ id: long(129), title: "Plinth" }] },
    { what: "a title of 2001 characters", rows: [{ id: "p-1", title: long(2001) }] },
    { what: "a detail of 2001 characters", rows: [{ id: "p-1", title: "Plinth", detail: long(2001) }] },
  ])("$what: the failed read is published and the reader shows it", async ({ rows, step }) => {
    expect(await published(rows, step)).toEqual({ read: "failed", shown: true });
  });

  // The failed-read surface holds the question too, so the reader refuses it; no picker goes out.
  it.each<{ what: string; step: Partial<ChoiceStepDeclaration> }>([
    { what: "a question of 2001 characters", step: { question: long(2001) } },
    { what: "a button label of 2001 characters", step: { submitLabel: long(2001) } },
  ])("$what: no picker is published", async ({ step }) => {
    expect((await published(rowsOf(1), step)).read).toBe("failed");
  });
});
