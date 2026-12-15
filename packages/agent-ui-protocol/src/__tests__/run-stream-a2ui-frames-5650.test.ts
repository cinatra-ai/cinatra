import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#5650: the run's A2UI frames (channel "a2ui" in the unified per-run
// log) come out of `subscribeToRunStreamWithId` in log order beside the AG-UI
// events and on the same resume cursor; the AG-UI-only functions are unchanged.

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

import * as subscriber from "../ag-ui-subscriber";
import * as messages from "../a2ui-messages";
import type { A2UiMessage } from "../a2ui-messages";
import { subscribeToAgUiEvents, subscribeToAgUiEventsWithId } from "../ag-ui-subscriber";
import { AgUiAdapter } from "../ag-ui-adapter";
import { A2UiAdapter } from "../a2ui-adapter";
import type { StepSurfaceRuling } from "../a2ui-choice-translator";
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

// The untrusted frames the transport yields for those published messages.
const createFrame = (surfaceId: string) => ({
  kind: "createSurface",
  surfaceId,
  message: create(surfaceId),
});
const dataFrame = (surfaceId: string) => ({
  kind: "updateDataModel",
  surfaceId,
  message: data(surfaceId),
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

// The run stream with its A2UI frames; asserts the function exists first.
function runStream(runId: string, options?: subscriber.RunStreamSubscribeOptions) {
  expect(typeof subscriber.subscribeToRunStreamWithId).toBe("function");
  return subscriber.subscribeToRunStreamWithId(runId, options);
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
    const items = await collect(runStream(RUN));
    expect(items).toEqual([
      { id: "1-0", event: { type: "RUN_STARTED", threadId: "t", runId: RUN } },
      { id: "2-0", a2ui: createFrame(`${RUN}:hitl:task-1`) },
      { id: "3-0", event: { type: "INTERRUPT", reviewTaskId: "task-1" } },
      { id: "4-0", a2ui: dataFrame(`${RUN}:hitl:task-1`) },
      { id: "6-0", event: { type: "RUN_FINISHED", threadId: "t", runId: RUN } },
    ]);
  });

  it("the AG-UI-only functions yield exactly the AG-UI events over a log that also holds A2UI frames", async () => {
    const withId = await collect(subscribeToAgUiEventsWithId(RUN));
    expect(withId).toEqual([
      { id: "1-0", event: { type: "RUN_STARTED", threadId: "t", runId: RUN } },
      { id: "3-0", event: { type: "INTERRUPT", reviewTaskId: "task-1" } },
      { id: "6-0", event: { type: "RUN_FINISHED", threadId: "t", runId: RUN } },
    ]);
    const bare = await collect(subscribeToAgUiEvents(RUN));
    expect(bare.map((event) => event.type)).toEqual([
      "RUN_STARTED",
      "INTERRUPT",
      "RUN_FINISHED",
    ]);
  });

  it("resumes by event id: the A2UI frames after that id come again", async () => {
    const items = await collect(
      runStream(RUN, { fromId: "3-0" }),
    );
    expect(items.map((item) => item.id)).toEqual(["4-0", "6-0"]);
    expect(items[0]).toEqual({ id: "4-0", a2ui: dataFrame(`${RUN}:hitl:task-1`) });
  });

  it("never yields a frame of another run, even one written into this run's log", async () => {
    logs.set(RUN, [
      { id: "1-0", event: { ...create(`${OTHER}:hitl:task-9`), channel: "a2ui" } },
      { id: "2-0", event: { ...create(`${RUN}x:hitl:task-9`), channel: "a2ui" } },
      { id: "3-0", event: { ...create(RUN), channel: "a2ui" } },
    ]);
    const items = await collect(runStream(RUN));
    expect(items).toEqual([{ id: "3-0", a2ui: createFrame(RUN) }]);
  });

  it("drops a frame with no single known kind or no string surfaceId, logs it, and the stream goes on", async () => {
    logs.set(RUN, [
      { id: "1-0", event: { channel: "a2ui", version: "v0.9" } },
      { id: "2-0", event: { channel: "a2ui", ...create(RUN), ...data(RUN) } },
      { id: "3-0", event: { channel: "a2ui", version: "v0.9", unknownMessage: { surfaceId: RUN } } },
      { id: "4-0", event: { channel: "a2ui", version: "v0.9", updateDataModel: "not an object" } },
      { id: "5-0", event: { channel: "a2ui", version: "v0.9", deleteSurface: { surfaceId: 7 } } },
      { id: "6-0", event: { ...data(RUN), channel: "a2ui" } },
      { id: "7-0", event: { channel: "ag-ui", type: "RUN_FINISHED", threadId: "t", runId: RUN } },
    ]);
    const items = await collect(runStream(RUN));
    expect(items.map((item) => item.id)).toEqual(["6-0", "7-0"]);
    expect(warn).toHaveBeenCalledTimes(5);
  });

  it("passes a frame whose message breaks the component types on unjudged, as an untrusted frame", async () => {
    const nullComponent = {
      version: "v0.9",
      updateComponents: { surfaceId: RUN, components: [null] },
    };
    const componentWithoutId = {
      version: "v0.9",
      updateComponents: { surfaceId: RUN, components: [{ component: "Text" }] },
    };
    const createWithoutCatalog = { version: "v0.9", createSurface: { surfaceId: RUN } };
    logs.set(RUN, [
      { id: "1-0", event: { ...createWithoutCatalog, channel: "a2ui" } },
      { id: "2-0", event: { ...nullComponent, channel: "a2ui" } },
      { id: "3-0", event: { ...componentWithoutId, channel: "a2ui" } },
    ]);
    const items = await collect(runStream(RUN));
    expect(items).toEqual([
      { id: "1-0", a2ui: { kind: "createSurface", surfaceId: RUN, message: createWithoutCatalog } },
      { id: "2-0", a2ui: { kind: "updateComponents", surfaceId: RUN, message: nullComponent } },
      { id: "3-0", a2ui: { kind: "updateComponents", surfaceId: RUN, message: componentWithoutId } },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("readA2UiFrame refuses a value that is not an object, and its message is not an A2UiMessage without narrowing", () => {
    expect(typeof messages.readA2UiFrame).toBe("function");
    expect(messages.readA2UiFrame("not an object", RUN)).toBeNull();
    expect(messages.readA2UiFrame(null, RUN)).toBeNull();
    expect(messages.readA2UiFrame([create(RUN)], RUN)).toBeNull();
    const frame = messages.readA2UiFrame(create(RUN), RUN);
    expect(frame?.message).toEqual(create(RUN));
    // @ts-expect-error an untrusted frame's message is `unknown`, not an A2UiMessage
    const trusted: A2UiMessage = frame!.message;
    void trusted;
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
      // cinatra#5941: the adapter is built with a ruling; this run publishes only its own frames.
      new A2UiAdapter(RUN, "t", append("a2ui"), undefined, undefined, Object.assign(() => false, { runFrame: true }) as unknown as StepSurfaceRuling),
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
      const items = await collect(runStream(RUN));
      expect(items.map((item) => ("a2ui" in item ? "a2ui" : item.event.type))).toEqual([
        "RUN_STARTED",
        "a2ui",
        status === "failed" ? "RUN_ERROR" : "RUN_FINISHED",
      ]);
    },
  );
});
