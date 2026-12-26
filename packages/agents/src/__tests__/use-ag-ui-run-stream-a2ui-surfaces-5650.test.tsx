// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAgUiRunStream } from "../use-ag-ui-run-stream";

// cinatra#5650: the run stream hook keeps the run's A2UI frames per surface id.
// The route sends them as the named SSE event `a2ui`; AG-UI events stay on
// `onmessage`. Nothing draws the surfaces yet.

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

  emit(event: Record<string, unknown>) {
    act(() => this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) })));
  }

  emitNamed(type: string, data: string) {
    act(() => {
      for (const handler of this.named.get(type) ?? []) {
        handler(new MessageEvent(type, { data }));
      }
    });
  }
}

const RUN = "run-example-org-1";
const OTHER = "run-example-org-2";
const surface = `${RUN}:hitl:task-1`;
const create = (surfaceId: string) => ({
  version: "v0.9",
  createSurface: { surfaceId, catalogId: "cinatra-default" },
});
const components = (surfaceId: string) => ({
  version: "v0.9",
  updateComponents: { surfaceId, components: [{ id: "root", component: "Text", text: "Example" }] },
});
// What the hook keeps: the untrusted frame (kind, surface id, message as sent).
const kept = (kind: string, surfaceId: string, message: unknown) => ({ kind, surfaceId, message });
const keptCreate = (surfaceId: string) => kept("createSurface", surfaceId, create(surfaceId));
const keptComponents = (surfaceId: string) =>
  kept("updateComponents", surfaceId, components(surfaceId));
const keptData = (surfaceId: string) => kept("updateDataModel", surfaceId, data(surfaceId));
const data = (surfaceId: string) => ({
  version: "v0.9",
  updateDataModel: { surfaceId, path: "/", value: { title: "Example" } },
});

beforeEach(() => {
  EventSourceStub.sources = [];
  vi.stubGlobal("EventSource", EventSourceStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Probe({ runId = RUN, initialStatus = "running" }: { runId?: string; initialStatus?: string }) {
  const result = useAgUiRunStream(runId, { enabled: true, initialStatus });
  return (
    <div>
      <span data-testid="status">{result.status}</span>
      <span data-testid="interrupt">{result.interruptContext?.reviewTaskId ?? ""}</span>
      <span data-testid="surfaces">{JSON.stringify(result.a2uiSurfaces ?? null)}</span>
    </div>
  );
}

const surfacesOf = (view: ReturnType<typeof render>) =>
  JSON.parse(
    view.container.querySelector('[data-testid="surfaces"]')?.textContent ?? "null",
  );

describe("useAgUiRunStream — A2UI surfaces (cinatra#5650)", () => {
  it("keeps the run's A2UI frames under their surface id, in arrival order", () => {
    const view = render(<Probe />);
    const source = EventSourceStub.sources[0];
    source.emitNamed("a2ui", JSON.stringify(create(surface)));
    source.emitNamed("a2ui", JSON.stringify(components(surface)));
    source.emitNamed("a2ui", JSON.stringify(data(surface)));
    expect(surfacesOf(view)).toEqual({
      [surface]: [keptCreate(surface), keptComponents(surface), keptData(surface)],
    });
  });

  it("AG-UI events interleaved with A2UI frames apply exactly as before", () => {
    const view = render(<Probe />);
    const source = EventSourceStub.sources[0];
    source.emit({ type: "RUN_STARTED" });
    source.emitNamed("a2ui", JSON.stringify(create(surface)));
    source.emit({
      type: "INTERRUPT",
      schema: {},
      xRenderer: "example-org:renderer",
      values: {},
      reviewTaskId: "task-1",
    });
    source.emitNamed("a2ui", JSON.stringify(data(surface)));
    expect(view.getByTestId("status").textContent).toBe("pending_approval");
    expect(view.getByTestId("interrupt").textContent).toBe("task-1");
    expect(surfacesOf(view)).toEqual({ [surface]: [keptCreate(surface), keptData(surface)] });
  });

  it("a repeated createSurface starts the surface again; deleteSurface removes it", () => {
    const view = render(<Probe />);
    const source = EventSourceStub.sources[0];
    source.emitNamed("a2ui", JSON.stringify(create(surface)));
    source.emitNamed("a2ui", JSON.stringify(data(surface)));
    source.emitNamed("a2ui", JSON.stringify(create(surface)));
    expect(surfacesOf(view)).toEqual({ [surface]: [keptCreate(surface)] });
    source.emitNamed(
      "a2ui",
      JSON.stringify({ version: "v0.9", deleteSurface: { surfaceId: surface } }),
    );
    expect(surfacesOf(view)).toEqual({});
  });

  it("drops data that is not JSON, not an object, of no known kind, of another run's surface, or an update for a surface never created, and goes on", () => {
    const view = render(<Probe />);
    const source = EventSourceStub.sources[0];
    source.emitNamed("a2ui", "not json");
    source.emitNamed("a2ui", JSON.stringify("not an object"));
    source.emitNamed("a2ui", JSON.stringify({ version: "v0.9" }));
    source.emitNamed("a2ui", JSON.stringify(create(`${OTHER}:hitl:task-9`)));
    source.emitNamed("a2ui", JSON.stringify(data(surface)));
    source.emitNamed("a2ui", JSON.stringify(create(surface)));
    expect(surfacesOf(view)).toEqual({ [surface]: [keptCreate(surface)] });
  });

  it("keeps a frame whose message breaks the component types, unjudged, under its surface", () => {
    const view = render(<Probe />);
    const source = EventSourceStub.sources[0];
    const createWithoutCatalog = { version: "v0.9", createSurface: { surfaceId: surface } };
    const nullComponent = {
      version: "v0.9",
      updateComponents: { surfaceId: surface, components: [null] },
    };
    const componentWithoutId = {
      version: "v0.9",
      updateComponents: { surfaceId: surface, components: [{ component: "Text" }] },
    };
    source.emitNamed("a2ui", JSON.stringify(createWithoutCatalog));
    source.emitNamed("a2ui", JSON.stringify(nullComponent));
    source.emitNamed("a2ui", JSON.stringify(componentWithoutId));
    expect(surfacesOf(view)).toEqual({
      [surface]: [
        kept("createSurface", surface, createWithoutCatalog),
        kept("updateComponents", surface, nullComponent),
        kept("updateComponents", surface, componentWithoutId),
      ],
    });
  });

  it("a frame on another run's stream never reaches this run's hook", () => {
    const mine = render(<Probe />);
    const theirs = render(<Probe runId={OTHER} />);
    const otherSource = EventSourceStub.sources.find((source) => source.url.includes(OTHER))!;
    otherSource.emitNamed("a2ui", JSON.stringify(create(`${OTHER}:hitl:task-9`)));
    expect(surfacesOf(mine)).toEqual({});
    expect(surfacesOf(theirs)).toEqual({
      [`${OTHER}:hitl:task-9`]: [keptCreate(`${OTHER}:hitl:task-9`)],
    });
  });

  it("a later subscriber of the shared stream gets the frames already received", () => {
    const first = render(<Probe />);
    EventSourceStub.sources[0].emitNamed("a2ui", JSON.stringify(create(surface)));
    const second = render(<Probe />);
    expect(EventSourceStub.sources).toHaveLength(1);
    expect(surfacesOf(second)).toEqual(surfacesOf(first));
  });

  it("keeps no replayed surface for a terminally-failed run (cinatra#809)", () => {
    const view = render(<Probe initialStatus="failed" />);
    EventSourceStub.sources[0].emitNamed("a2ui", JSON.stringify(create(surface)));
    expect(surfacesOf(view)).toEqual({});
  });
});

describe("useAgUiRunStream — A2UI surfaces at the run's end, in the dual adapter's real order (cinatra#5650)", () => {
  // The dual adapter publishes the AG-UI terminal BEFORE the A2UI
  // deleteSurface (dual-adapter.ts onRunFinished; asserted with the real
  // adapters in run-stream-a2ui-frames-5650.test.ts). The frames are replayed
  // here in exactly that order.
  it.each([
    ["finish", { type: "RUN_FINISHED", status: "completed" }],
    ["cancel", { type: "RUN_FINISHED", status: "stopped" }],
    ["failure", { type: "RUN_ERROR", message: "example failure" }],
  ] as const)("%s ends every surface of the run", (_label, terminal) => {
    const view = render(<Probe />);
    const source = EventSourceStub.sources[0];
    source.emit({ type: "RUN_STARTED" });
    source.emitNamed("a2ui", JSON.stringify(create(RUN)));
    source.emitNamed("a2ui", JSON.stringify(create(surface)));
    expect(surfacesOf(view)).toEqual({ [RUN]: [keptCreate(RUN)], [surface]: [keptCreate(surface)] });
    source.emit(terminal);
    source.emitNamed(
      "a2ui",
      JSON.stringify({ version: "v0.9", deleteSurface: { surfaceId: RUN } }),
    );
    expect(surfacesOf(view)).toEqual({});
  });

  it("a later subscriber replays frames and the terminal in their order, ending with no surface", () => {
    const first = render(<Probe />);
    const source = EventSourceStub.sources[0];
    source.emitNamed("a2ui", JSON.stringify(create(surface)));
    source.emit({ type: "RUN_FINISHED", status: "completed" });
    const second = render(<Probe />);
    expect(surfacesOf(first)).toEqual({});
    expect(surfacesOf(second)).toEqual({});
  });
});

