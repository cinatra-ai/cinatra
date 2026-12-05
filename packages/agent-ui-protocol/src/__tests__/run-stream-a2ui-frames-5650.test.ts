import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
} from "../ag-ui-subscriber";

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
