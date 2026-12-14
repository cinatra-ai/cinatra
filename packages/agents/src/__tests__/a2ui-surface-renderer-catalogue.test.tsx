// @vitest-environment jsdom
//
// The renderer draws exactly the components of the surface catalogue that the
// reader accepts, its default and its custom part (cinatra#5649): its one map from a component
// name to its drawing has those names, so the reader and the renderer cannot
// drift apart, and the map cannot be changed at run time.
//
// red-first-expect: the renderer draws the catalogue's components
// red-first-pin: a surface with a component other than a choice surface's is no choice surface
import { describe, expect, it } from "vitest";
import { A2UI_SURFACE_CATALOGUE } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Renderer from "../a2ui-surface-renderer";

async function load(): Promise<Partial<typeof Renderer>> {
  const modulePath = "../a2ui-surface-renderer";
  return (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Renderer>;
}

describe("the renderer and the catalogue", () => {
  it("the renderer's map of drawings has exactly the names of the catalogue: its default part, then its custom part", async () => {
    const { A2UI_SURFACE_DRAWERS } = await load();
    expect(A2UI_SURFACE_DRAWERS, "the renderer draws the catalogue's components").toBeDefined();
    const defaults = Object.keys(A2UI_SURFACE_CATALOGUE?.default ?? {});
    expect(defaults, "the renderer draws the catalogue's components").toEqual(["Column", "Text", "ChoicePicker", "Button", "CheckBox", "TextField", "DateTimeInput"]);
    const names = [...defaults, ...Object.keys(A2UI_SURFACE_CATALOGUE?.custom ?? {})];
    expect(names, "the renderer draws the catalogue's components").toContain("LinkSuggestionText");
    expect(names, "the renderer draws the catalogue's components").toContain("LabelledValuePick");
    expect(Object.keys(A2UI_SURFACE_DRAWERS!).sort(), "the renderer draws the catalogue's components").toEqual([...names].sort());
    for (const name of names) expect(typeof (A2UI_SURFACE_DRAWERS as Record<string, unknown>)[name], name).toBe("function");
  });

  it("the map of drawings is frozen: a drawing cannot be added or replaced at run time", async () => {
    const { A2UI_SURFACE_DRAWERS } = await load();
    expect(A2UI_SURFACE_DRAWERS, "the renderer draws the catalogue's components").toBeDefined();
    expect(Object.isFrozen(A2UI_SURFACE_DRAWERS)).toBe(true);
    const map = A2UI_SURFACE_DRAWERS as unknown as Record<string, unknown>;
    const column = map.Column;
    const replacement: unknown = Symbol("replacement drawing");
    expect(() => {
      map.Evil = replacement;
    }).toThrow(TypeError);
    expect(() => {
      map.Column = replacement;
    }).toThrow(TypeError);
    expect(Object.hasOwn(map, "Evil")).toBe(false);
    expect(map.Column).toBe(column);
  });

  it("a surface with a component other than a choice surface's is no choice surface", async () => {
    const { isA2UiChoiceSurface } = await load();
    const frames = (component: string) => [
      { kind: "createSurface", surfaceId: "s", message: { version: "v0.9", createSurface: { surfaceId: "s", catalogId: "cinatra-default" } } },
      { kind: "updateComponents", surfaceId: "s", message: { version: "v0.9", updateComponents: { surfaceId: "s", components: [{ id: "root", component }] } } },
      { kind: "updateDataModel", surfaceId: "s", message: { version: "v0.9", updateDataModel: { surfaceId: "s", path: "/", value: { read: "ok", rows: [] } } } },
    ];
    expect(isA2UiChoiceSurface!(frames("Column"))).toBe(true);
    // The catalogue's inputs make no choice surface either: a gate keeps its own screen for a form.
    for (const other of ["TextField", "CheckBox", "DateTimeInput", "Slider", "__proto__", "constructor"]) expect(isA2UiChoiceSurface!(frames(other)), other).toBe(false);
  });
});
