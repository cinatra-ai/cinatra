// @vitest-environment jsdom
import React, { useEffect } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A2UI_FRAME_MAX_BYTES } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceGateToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { readA2UiSurface } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import { useAgUiRunStream, type AgUiRunStreamResult } from "../use-ag-ui-run-stream";

// cinatra#5680: the run stream hook measures an `a2ui` event's data before it
// parses it; data above the frame byte bound is dropped, and the live surface
// then reads as "cannot be shown".

type Handler = (event: MessageEvent<string>) => void;

class EventSourceStub {
  static sources: EventSourceStub[] = [];
  onmessage: Handler | null = null;
  onerror: (() => void) | null = null;
  named = new Map<string, Handler[]>();
  close = vi.fn();

  constructor(readonly url: string) {
    EventSourceStub.sources.push(this);
  }

  addEventListener(type: string, handler: Handler) {
    this.named.set(type, [...(this.named.get(type) ?? []), handler]);
  }

  emitNamed(type: string, data: string) {
    act(() => {
      for (const handler of this.named.get(type) ?? []) handler(new MessageEvent(type, { data }));
    });
  }
}

const RUN = "run-example-org-1";
const SURFACE = `${RUN}:hitl:task-1`;

const seen: { latest: AgUiRunStreamResult | null } = { latest: null };
function Probe() {
  const result = useAgUiRunStream(RUN, { enabled: true, initialStatus: "running" });
  useEffect(() => {
    seen.latest = result;
  });
  return null;
}

beforeEach(() => {
  seen.latest = null;
  EventSourceStub.sources = [];
  vi.stubGlobal("EventSource", EventSourceStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A choice surface the reader accepts, sent as the route sends it. */
function sendChoiceSurface(source: EventSourceStub) {
  const messages = translateChoiceGateToA2Ui({
    surfaceId: SURFACE,
    question: "Pick a plinth?",
    rows: [{ id: "p-1", title: "Plinth" }],
    selection: "one",
    minSelected: 1,
    emptyText: "No plinth here.",
    read: "ok",
    submitAction: { name: "submit", label: "Use it" },
  });
  for (const m of messages) source.emitNamed("a2ui", JSON.stringify(m));
}

/** Event data of exactly `bytes` UTF-8 bytes; `twoByteChars` characters of the padding take two bytes each. */
function dataOfBytes(bytes: number, twoByteChars = 0): { data: string; message: unknown } {
  const make = (pad: string) => ({ version: "v0.9", updateDataModel: { surfaceId: SURFACE, path: "/", value: { pad } } });
  const base = JSON.stringify(make("")).length;
  const message = make("é".repeat(twoByteChars) + "x".repeat(bytes - base - 2 * twoByteChars));
  return { data: JSON.stringify(message), message };
}

describe("useAgUiRunStream — the A2UI frame byte bound (cinatra#5680)", () => {
  it("keeps an a2ui event whose data is exactly the bound", () => {
    render(<Probe />);
    const source = EventSourceStub.sources[0];
    sendChoiceSurface(source);
    const { data, message } = dataOfBytes(A2UI_FRAME_MAX_BYTES);
    expect(new TextEncoder().encode(data).length).toBe(A2UI_FRAME_MAX_BYTES);
    source.emitNamed("a2ui", data);
    const frames = seen.latest?.a2uiSurfaces[SURFACE] ?? [];
    expect(frames).toHaveLength(4);
    expect(frames[3]).toEqual({ kind: "updateDataModel", surfaceId: SURFACE, message });
  });

  it("drops an a2ui event one byte above the bound unparsed; the live surface reads as cannot be shown", () => {
    render(<Probe />);
    const source = EventSourceStub.sources[0];
    sendChoiceSurface(source);
    expect(readA2UiSurface(seen.latest?.a2uiSurfaces[SURFACE]).ok).toBe(true);
    // Fewer UTF-16 code units than the bound, more UTF-8 bytes: the bound is on bytes.
    const { data } = dataOfBytes(A2UI_FRAME_MAX_BYTES + 1, 1000);
    expect(new TextEncoder().encode(data).length).toBe(A2UI_FRAME_MAX_BYTES + 1);
    expect(data.length).toBeLessThan(A2UI_FRAME_MAX_BYTES);
    const parse = vi.spyOn(JSON, "parse");
    source.emitNamed("a2ui", data);
    expect(parse).not.toHaveBeenCalledWith(data);
    parse.mockRestore();
    const frames = seen.latest?.a2uiSurfaces[SURFACE] ?? [];
    expect(frames).toHaveLength(4);
    expect(frames[3]).toEqual({ kind: "updateDataModel", surfaceId: SURFACE, message: null });
    expect(readA2UiSurface(frames).ok).toBe(false);
  });
});
