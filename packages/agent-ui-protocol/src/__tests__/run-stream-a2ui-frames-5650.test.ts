import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

// cinatra#5650: the run's A2UI frames (channel "a2ui" in the unified per-run
// log) reach the run stream's subscriber when the caller asks for them, in log
// order beside the AG-UI events and on the same resume cursor.

type LogEntry = { id: string; event: Record<string, unknown> };
const logs = new Map<string, LogEntry[]>();

vi.mock("@cinatra-ai/a2a", () => ({
  readRecentRunEventsReverse: async () => [],
  // Reads the run's own log only, after `fromId` when given (XRANGE-exclusive).
  readRunEvents: async function* (runId: string, opts?: { fromId?: string }) {
    const entries = logs.get(runId) ?? [];
    const start = opts?.fromId
      ? entries.findIndex((entry) => entry.id === opts.fromId) + 1
      : 0;
    for (const entry of entries.slice(start)) yield entry;
  },
}));

import {
  subscribeToAgUiEvents,
  subscribeToAgUiEventsWithId,
  type AgUiSubscribeOptions,
  type RunUiStreamItem,
} from "../ag-ui-subscriber";
import { AgUiAdapter } from "../ag-ui-adapter";
import { A2UiAdapter } from "../a2ui-adapter";
import { DualAdapterDispatch } from "../dual-adapter";

const RUN = "run-example-org-1";
const OTHER = "run-example-org-2";

const create = (surfaceId: string) => ({
  version: "v0.9",
  createSurface: { surfaceId, catalogId: "cinatra-default", sendDataModel: true },
});
const data = (surfaceId: string) => ({
  version: "v0.9",
  updateDataModel: { surfaceId, path: "/", value: { title: "Example" } },
});

function seed(): void {
  logs.set(RUN, [
    { id: "1-0", event: { channel: "ag-ui", type: "RUN_STARTED", threadId: "t", runId: RUN } },
    { id: "2-0", event: { ...create(`${RUN}:hitl:task-1`), channel: "a2ui" } },
    { id: "3-0", event: { channel: "ag-ui", type: "INTERRUPT", reviewTaskId: "task-1" } },
    { id: "4-0", event: { ...data(`${RUN}:hitl:task-1`), channel: "a2ui" } },
    { id: "5-0", event: { channel: "a2a", kind: "status-update" } },
    { id: "6-0", event: { channel: "ag-ui", type: "RUN_FINISHED", threadId: "t", runId: RUN } },
  ]);
  logs.set(OTHER, [
    { id: "1-0", event: { ...create(`${OTHER}:hitl:task-9`), channel: "a2ui" } },
  ]);
}

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

describe("run stream subscriber: A2UI frames (cinatra#5650)", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    seed();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    logs.clear();
    warn.mockRestore();
  });

  it("yields the run's A2UI frames interleaved with its AG-UI events, in log order", async () => {
    const items = await collect(subscribeToAgUiEventsWithId(RUN, { includeA2Ui: true }));
    expect(items).toEqual([
      { id: "1-0", event: { type: "RUN_STARTED", threadId: "t", runId: RUN } },
      { id: "2-0", a2ui: create(`${RUN}:hitl:task-1`) },
      { id: "3-0", event: { type: "INTERRUPT", reviewTaskId: "task-1" } },
      { id: "4-0", a2ui: data(`${RUN}:hitl:task-1`) },
      { id: "6-0", event: { type: "RUN_FINISHED", threadId: "t", runId: RUN } },
    ]);
  });

  it("a caller that does not ask gets exactly the AG-UI events it always got", async () => {
    const withId = await collect(subscribeToAgUiEventsWithId(RUN));
    expect(withId).toEqual([
      { id: "1-0", event: { type: "RUN_STARTED", threadId: "t", runId: RUN } },
      { id: "3-0", event: { type: "INTERRUPT", reviewTaskId: "task-1" } },
      { id: "6-0", event: { type: "RUN_FINISHED", threadId: "t", runId: RUN } },
    ]);
    const bare = await collect(
      subscribeToAgUiEvents(RUN, { includeA2Ui: true } as never),
    );
    expect(bare.map((event) => event.type)).toEqual([
      "RUN_STARTED",
      "INTERRUPT",
      "RUN_FINISHED",
    ]);
  });

  it("resumes by event id: the A2UI frames after that id come again", async () => {
    const items = await collect(
      subscribeToAgUiEventsWithId(RUN, { includeA2Ui: true, fromId: "3-0" }),
    );
    expect(items.map((item) => item.id)).toEqual(["4-0", "6-0"]);
    expect(items[0]).toEqual({ id: "4-0", a2ui: data(`${RUN}:hitl:task-1`) });
  });

  it("never yields a frame of another run, even one written into this run's log", async () => {
    logs.set(RUN, [
      { id: "1-0", event: { ...create(`${OTHER}:hitl:task-9`), channel: "a2ui" } },
      { id: "2-0", event: { ...create(`${RUN}x:hitl:task-9`), channel: "a2ui" } },
      { id: "3-0", event: { ...create(RUN), channel: "a2ui" } },
    ]);
    const items = await collect(subscribeToAgUiEventsWithId(RUN, { includeA2Ui: true }));
    expect(items).toEqual([{ id: "3-0", a2ui: create(RUN) }]);
  });

  it("drops a malformed frame, logs it, and the stream goes on", async () => {
    logs.set(RUN, [
      { id: "1-0", event: { channel: "a2ui", version: "v0.9" } },
      { id: "2-0", event: { channel: "a2ui", ...create(RUN), version: "v0.1" } },
      { id: "3-0", event: { channel: "a2ui", ...create(RUN), ...data(RUN) } },
      { id: "4-0", event: { channel: "a2ui", version: "v0.9", updateDataModel: { surfaceId: RUN } } },
      { id: "5-0", event: { channel: "a2ui", version: "v0.9", unknownMessage: { surfaceId: RUN } } },
      { id: "6-0", event: { ...data(RUN), channel: "a2ui" } },
      { id: "7-0", event: { channel: "ag-ui", type: "RUN_FINISHED", threadId: "t", runId: RUN } },
    ]);
    const items = await collect(subscribeToAgUiEventsWithId(RUN, { includeA2Ui: true }));
    expect(items.map((item) => item.id)).toEqual(["6-0", "7-0"]);
    expect(warn).toHaveBeenCalledTimes(5);
  });
});

describe("run stream subscriber: the dual adapter's real terminal order (cinatra#5650)", () => {
  afterEach(() => logs.clear());

  // Drive the real adapters into an in-memory log, stamped with the channel
  // each publisher writes, in the order the dual adapter emits.
  function runThrough(status: "completed" | "failed" | "stopped"): LogEntry[] {
    const log: LogEntry[] = [];
    const append = (channel: string) => async (message: object) => {
      log.push({ id: `${log.length + 1}-0`, event: { ...message, channel } });
    };
    const dual = new DualAdapterDispatch(
      new AgUiAdapter(RUN, "t", append("ag-ui")),
      new A2UiAdapter(RUN, "t", append("a2ui")),
    );
    dual.onRunStarted();
    dual.onRunFinished(status, status === "failed" ? "example failure" : undefined);
    return log;
  }

  it.each(["completed", "failed", "stopped"] as const)(
    "%s: the AG-UI terminal comes before the A2UI deleteSurface, and the stream ends at the terminal",
    async (status) => {
      const log = runThrough(status);
      expect(log.map((entry) => entry.event.channel)).toEqual(["ag-ui", "a2ui", "ag-ui", "a2ui"]);
      expect(log[3].event).toMatchObject({ deleteSurface: { surfaceId: RUN } });
      logs.set(RUN, log);
      const items = await collect(subscribeToAgUiEventsWithId(RUN, { includeA2Ui: true }));
      expect(items.map((item) => (item.a2ui ? "a2ui" : item.event?.type))).toEqual([
        "RUN_STARTED",
        "a2ui",
        status === "failed" ? "RUN_ERROR" : "RUN_FINISHED",
      ]);
    },
  );
});

describe("subscribeToAgUiEventsWithId overloads (cinatra#5650)", () => {
  afterEach(() => logs.clear());

  it("tells the truth for every options type", async () => {
    logs.set(RUN, [
      { id: "1-0", event: { channel: "ag-ui", type: "RUN_STARTED", threadId: "t", runId: RUN } },
      { id: "2-0", event: { ...create(RUN), channel: "a2ui" } },
    ]);
    // A variable typed as the general options, true at run time: one item
    // with `event`, one with `a2ui` and no `event` — what the union type says.
    const asked: AgUiSubscribeOptions = { includeA2Ui: true };
    const both = await collect(subscribeToAgUiEventsWithId(RUN, asked));
    expect(both).toEqual([
      { id: "1-0", event: { type: "RUN_STARTED", threadId: "t", runId: RUN } },
      { id: "2-0", a2ui: create(RUN) },
    ]);
    expect(both[1]).not.toHaveProperty("event");
    // The option absent: only the AG-UI item, as the AG-UI-only type says.
    const plain = await collect(subscribeToAgUiEventsWithId(RUN));
    expect(plain).toEqual([
      { id: "1-0", event: { type: "RUN_STARTED", threadId: "t", runId: RUN } },
    ]);

    const general: AgUiSubscribeOptions = {};
    expectTypeOf(subscribeToAgUiEventsWithId(RUN, general)).toEqualTypeOf<
      AsyncGenerator<RunUiStreamItem>
    >();
    expectTypeOf(subscribeToAgUiEventsWithId(RUN, { includeA2Ui: true })).toEqualTypeOf<
      AsyncGenerator<RunUiStreamItem>
    >();
    expectTypeOf(subscribeToAgUiEventsWithId(RUN)).toEqualTypeOf<
      AsyncGenerator<{ id: string; event: import("../events").AgUiEvent }>
    >();
    expectTypeOf(subscribeToAgUiEventsWithId(RUN, { includeA2Ui: false })).toEqualTypeOf<
      AsyncGenerator<{ id: string; event: import("../events").AgUiEvent }>
    >();
    const read = async () => {
      for await (const item of subscribeToAgUiEventsWithId(RUN, general)) {
        // @ts-expect-error a general options value may yield an A2UI item without `event`
        void item.event.type;
      }
    };
    void read;
  });
});

