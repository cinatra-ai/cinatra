// @vitest-environment jsdom
//
// The renderer draws exactly the components of the surface catalogue
// (cinatra#5649): its one map from a component name to its drawing has the
// catalogue's names, so the reader and the renderer cannot drift apart.
//
// red-first-expect: the renderer draws the catalogue's components
// red-first-pin: a surface with a component that is not in the catalogue is no choice surface
import { describe, expect, it } from "vitest";
import { A2UI_SURFACE_CATALOGUE_COMPONENTS } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Renderer from "../a2ui-surface-renderer";

async function load(): Promise<Partial<typeof Renderer>> {
  const modulePath = "../a2ui-surface-renderer";
  return (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Renderer>;
}

describe("the renderer and the catalogue", () => {
  it("the renderer's map of drawings has exactly the catalogue's names", async () => {
    const { A2UI_SURFACE_DRAWERS } = await load();
    expect(A2UI_SURFACE_DRAWERS, "the renderer draws the catalogue's components").toBeDefined();
    expect(A2UI_SURFACE_CATALOGUE_COMPONENTS).toEqual(["Column", "Text", "ChoicePicker", "Button"]);
    expect(Object.keys(A2UI_SURFACE_DRAWERS!).sort(), "the renderer draws the catalogue's components").toEqual([...A2UI_SURFACE_CATALOGUE_COMPONENTS].sort());
    for (const name of A2UI_SURFACE_CATALOGUE_COMPONENTS) expect(typeof A2UI_SURFACE_DRAWERS![name], name).toBe("function");
  });

  it("a surface with a component that is not in the catalogue is no choice surface", async () => {
    const { isA2UiChoiceSurface } = await load();
    const frames = (component: string) => [
      { kind: "createSurface", surfaceId: "s", message: { version: "v0.9", createSurface: { surfaceId: "s", catalogId: "cinatra-default" } } },
      { kind: "updateComponents", surfaceId: "s", message: { version: "v0.9", updateComponents: { surfaceId: "s", components: [{ id: "root", component }] } } },
      { kind: "updateDataModel", surfaceId: "s", message: { version: "v0.9", updateDataModel: { surfaceId: "s", path: "/", value: { read: "ok", rows: [] } } } },
    ];
    expect(isA2UiChoiceSurface!(frames("Column"))).toBe(true);
    for (const other of ["TextField", "__proto__", "constructor"]) expect(isA2UiChoiceSurface!(frames(other)), other).toBe(false);
  });
});
