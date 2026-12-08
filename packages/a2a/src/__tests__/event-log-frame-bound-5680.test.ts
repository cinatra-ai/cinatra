import { beforeEach, describe, expect, it, vi } from "vitest";
import { A2UI_FRAME_MAX_BYTES } from "../../../agent-ui-protocol/src/a2ui-messages";
import { readRecentRunEventsReverse, readRunEvents } from "../event-log";

// cinatra#5680: the run log reader does not parse an A2UI entry above the
// frame byte bound; it skips it as it skips an entry that does not parse.

const h = vi.hoisted(() => ({ entries: [] as Array<[string, string[]]>, reads: 0 }));

vi.mock("ioredis", () => ({
  Redis: class {
    on() {}
    off() {}
    async subscribe() {}
    async unsubscribe() {}
    async quit() {}
    async xrange() {
      return h.reads++ === 0 ? h.entries : [];
    }
    async xrevrange() {
      return [...h.entries].reverse();
    }
  },
}));

/** An A2UI entry as the publisher writes it, of exactly `bytes` bytes (ASCII). */
function a2uiEntryOfBytes(bytes: number): string {
  const make = (pad: string) =>
    JSON.stringify({
      version: "v0.9",
      updateDataModel: { surfaceId: "run-l:hitl:t1", path: "/", value: { pad } },
      channel: "a2ui",
    });
  return make("x".repeat(bytes - make("").length));
}

const END = JSON.stringify({ type: "END", channel: "ag-ui" });

async function readAll(runId: string): Promise<string[]> {
  const ids: string[] = [];
  for await (const { id } of readRunEvents(runId, { inactivityMs: 50 })) {
    ids.push(id);
    if (id === "3-0") break;
  }
  return ids;
}

beforeEach(() => {
  h.reads = 0;
});

describe("cinatra#5680 — the run log reader bounds an A2UI entry before parsing it", () => {
  it("reads an A2UI entry of exactly the bound", async () => {
    const entry = a2uiEntryOfBytes(A2UI_FRAME_MAX_BYTES);
    expect(entry.length).toBe(A2UI_FRAME_MAX_BYTES);
    h.entries = [["1-0", ["data", entry]], ["3-0", ["data", END]]];
    expect(await readAll("run-l")).toEqual(["1-0", "3-0"]);
    const recent = await readRecentRunEventsReverse("run-l");
    expect(recent.map((e) => e.id)).toEqual(["3-0", "1-0"]);
    expect(recent[1].event.channel).toBe("a2ui");
  });

  it("skips an A2UI entry one byte above the bound without parsing it", async () => {
    const entry = a2uiEntryOfBytes(A2UI_FRAME_MAX_BYTES + 1);
    expect(entry.length).toBe(A2UI_FRAME_MAX_BYTES + 1);
    h.entries = [["2-0", ["data", entry]], ["3-0", ["data", END]]];
    const parse = vi.spyOn(JSON, "parse");
    expect(await readAll("run-l")).toEqual(["3-0"]);
    expect((await readRecentRunEventsReverse("run-l")).map((e) => e.id)).toEqual(["3-0"]);
    expect(parse).not.toHaveBeenCalledWith(entry);
    parse.mockRestore();
  });
});
