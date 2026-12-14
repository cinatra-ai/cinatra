import { afterEach, describe, expect, it, vi } from "vitest";

// cinatra#5649: the paused step's published surface, read as a snapshot from
// the run's log (`readRunGateSurfaceFrames`), is the surface the run stream
// hands a screen that holds the stream: the same frames, from the same log
// entries, through the same frame reading. Made-up runs and steps only.

type LogEntry = { id: string; event: Record<string, unknown> };
const logs = new Map<string, LogEntry[]>();

vi.mock("@cinatra-ai/a2a", () => ({
  readRecentRunEventsReverse: async (runId: string, count: number) =>
    [...(logs.get(runId) ?? [])].reverse().slice(0, count),
  readRunEvents: async function* (runId: string) {
    for (const entry of logs.get(runId) ?? []) yield entry;
  },
}));

import * as subscriber from "../ag-ui-subscriber";

const RUN = "run-made-up-5649";
const STEP = `${RUN}:hitl:quill-step`;
const OTHER_STEP = `${RUN}:hitl:other-step`;

const create = (surfaceId: string) => ({
  version: "v0.9",
  createSurface: { surfaceId, catalogId: "cinatra-default", sendDataModel: true },
});
const components = (surfaceId: string, label: string) => ({
  version: "v0.9",
  updateComponents: { surfaceId, components: [{ id: "root", component: "Text", text: label }] },
});
const remove = (surfaceId: string) => ({ version: "v0.9", deleteSurface: { surfaceId } });
const a2ui = (id: string, message: Record<string, unknown>): LogEntry => ({
  id,
  event: { ...message, channel: "a2ui" },
});
const agui = (id: string, type: string): LogEntry => ({
  id,
  event: { channel: "ag-ui", type, threadId: "t", runId: RUN },
});

// The read under test; asserts the function exists first.
function readSurface(runId: string, reviewTaskId: string) {
  const read = (subscriber as Record<string, unknown>).readRunGateSurfaceFrames;
  expect(typeof read).toBe("function");
  return (read as typeof subscriber.readRunGateSurfaceFrames)(runId, reviewTaskId);
}

async function streamedSurface(runId: string, surfaceId: string): Promise<unknown[]> {
  const frames: unknown[] = [];
  for await (const item of subscriber.subscribeToRunStreamWithId(runId)) {
    if ("a2ui" in item && item.a2ui.surfaceId === surfaceId) {
      if (item.a2ui.kind === "createSurface") frames.length = 0;
      frames.push(item.a2ui);
    }
  }
  return frames;
}

afterEach(() => logs.clear());

describe("the paused step's published surface, read as a snapshot (cinatra#5649)", () => {
  // red-first-expect: expected 'undefined' to be 'function'
  it("returns the step's frames from its newest createSurface on, the frames the run stream carries", async () => {
    logs.set(RUN, [
      agui("1-0", "RUN_STARTED"),
      a2ui("2-0", create(STEP)),
      a2ui("3-0", components(STEP, "first asking")),
      a2ui("4-0", create(STEP)),
      a2ui("5-0", create(OTHER_STEP)),
      a2ui("6-0", components(STEP, "second asking")),
      agui("7-0", "INTERRUPT"),
    ]);
    const read = await readSurface(RUN, "quill-step");
    // The creation is the log entry of the newest createSurface: a surface
    // created again with the same frames is told apart from the first.
    expect(read?.creation).toBe("4-0");
    expect(read?.frames).toEqual([
      { kind: "createSurface", surfaceId: STEP, message: create(STEP) },
      { kind: "updateComponents", surfaceId: STEP, message: components(STEP, "second asking") },
    ]);
    expect(read?.frames).toEqual(await streamedSurface(RUN, STEP));
  });

  // red-first-expect: expected 'undefined' to be 'function'
  it("is null for a step with no published surface, a deleted surface, or a run that ended after it", async () => {
    logs.set(RUN, [a2ui("1-0", create(OTHER_STEP)), agui("2-0", "INTERRUPT")]);
    expect(await readSurface(RUN, "quill-step")).toBeNull();

    logs.set(RUN, [a2ui("1-0", create(STEP)), a2ui("2-0", remove(STEP))]);
    expect(await readSurface(RUN, "quill-step")).toBeNull();

    logs.set(RUN, [a2ui("1-0", create(STEP)), agui("2-0", "RUN_FINISHED")]);
    expect(await readSurface(RUN, "quill-step")).toBeNull();
  });

  // red-first-expect: expected 'undefined' to be 'function'
  it("drops a frame that names a surface of another run, as the run stream does", async () => {
    logs.set(RUN, [
      a2ui("1-0", create(STEP)),
      a2ui("2-0", components("run-elsewhere:hitl:quill-step", "not this run")),
    ]);
    expect(await readSurface(RUN, "quill-step")).toEqual({
      creation: "1-0",
      frames: [{ kind: "createSurface", surfaceId: STEP, message: create(STEP) }],
    });
  });
});
