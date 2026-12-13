// @vitest-environment jsdom
//
// The drawing of the host's custom component SearchableRowPick (cinatra#5649,
// step 7): it is in the renderer's map of custom drawings; it draws the rows
// it is given as cards, narrows them by the search in the browser, and the
// person's pick (the row's id) goes back in the pressed action's fields; it
// has the look of the older list pick renderer; and its module imports no
// module that fetches data, reads host context or calls a server action.
//
// red-first-expect: the renderer draws SearchableRowPick
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { COMPONENT_STEP_VALUE_PATH } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { translateComponentStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Renderer from "../a2ui-surface-renderer";

type Summary = { id: string; name: string; memberCount: number | null; lastUpdated: string | null; memberType: "account" | "contact" | "mixed" };
const lists = vi.hoisted(() => ({ rows: [] as Summary[] }));
vi.mock("../list-picker-actions", () => ({ fetchAvailableLists: vi.fn(async () => lists.rows) }));
vi.mock("@/lib/cinatra-toast", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

afterEach(() => {
  cleanup();
  lists.rows = [];
});

async function load(): Promise<typeof Renderer> {
  const rendererPath = "../a2ui-surface-renderer";
  const renderer = (await import(/* @vite-ignore */ rendererPath).catch(() => ({}))) as Partial<typeof Renderer>;
  expect(typeof (renderer.A2UI_SURFACE_CUSTOM_DRAWERS as Record<string, unknown> | undefined)?.SearchableRowPick, "the renderer draws SearchableRowPick").toBe("function");
  return renderer as typeof Renderer;
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-5649-r:gate";
const ROWS = [
  { id: "a", title: "Spring", badge: "kind one", facts: ["3 items", "Updated today"] },
  { id: "b", title: "Autumn" },
];
const PROPS = { label: "Which one?", description: "Pick one.", required: true, searchPlaceholder: "Search by title", emptyText: "None yet.", noMatchText: "No match.", rows: ROWS };
const ONE_TEXT = { type: "object", properties: { picked: { type: "string", title: "Picked" } }, required: ["picked"] };
const framesOf = (messages: unknown[]) => (messages as Any[]).map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message }));

async function drawStep(props: Any) {
  const renderer = await load();
  const messages = translateComponentStepToA2Ui(SID, { name: "SearchableRowPick", props }, ONE_TEXT);
  expect(messages).not.toBeNull();
  const onAction = vi.fn();
  const Component: ComponentType<Renderer.A2UiSurfaceRendererProps> = renderer.A2UiSurfaceRenderer;
  const view = render(createElement(Component, { frames: framesOf(messages!), onAction, disabled: false }));
  return { onAction, container: view.container };
}

describe("the product's drawing of SearchableRowPick", () => {
  it("is a custom drawing of the product, and every declared component has a drawing", async () => {
    const renderer = await load();
    expect(Object.keys(renderer.A2UI_SURFACE_CUSTOM_DRAWERS)).toContain("SearchableRowPick");
    expect(renderer.a2uiCustomDrawingGaps()).toEqual({ undrawn: [], undeclared: [] });
  });

  it("draws the rows it is given as cards, and sends the picked row's id", async () => {
    const { container, onAction } = await drawStep(PROPS);
    expect(container.querySelector("[data-a2ui-surface]")?.getAttribute("data-a2ui-surface")).toBe("drawn");
    expect(container.textContent).toContain("Which one? *");
    expect(container.textContent).toContain("Pick one.");
    expect(container.textContent).toContain("kind one");
    expect(container.textContent).toContain("3 items·Updated today");
    const autumn = screen.getByRole("button", { name: /Autumn/ });
    expect(autumn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(autumn);
    expect(screen.getByRole("button", { name: /Autumn/ }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0]![0]).toEqual({ name: "submit", context: {}, fields: { [COMPONENT_STEP_VALUE_PATH]: "b" } });
  });

  it("narrows the given rows by the search, and draws the step's texts when none is left or none is given", async () => {
    await drawStep(PROPS);
    const search = screen.getByRole("searchbox", { name: "Search by title" });
    fireEvent.change(search, { target: { value: "  SPR " } });
    expect(screen.queryByRole("button", { name: /Autumn/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Spring/ })).toBeTruthy();
    fireEvent.change(search, { target: { value: "winter" } });
    expect(screen.getByText("No match.")).toBeTruthy();
    cleanup();
    await drawStep({ label: "Which one?", rows: [] });
    expect(screen.getByText("Nothing to pick from yet.")).toBeTruthy();
    expect(screen.getByRole("searchbox", { name: "Search by name" })).toBeTruthy();
  });
});

/** The markup with the ids Radix makes per mount set to one value and the old renderer's test ids left out. */
const markup = (el: Element) => el.innerHTML.replace(/radix-[^"\s]*/g, "radix-id").replace(/ data-testid="[^"]*"/g, "");

describe("the drawing has the look of the older list pick renderer", () => {
  const OLD_TEXTS = { searchPlaceholder: "Search lists by name", emptyText: "No lists yet. Create one to get started.", noMatchText: "No lists match your search." };
  const SUMMARIES: Summary[] = [
    { id: "a", name: "Spring", memberCount: 3, lastUpdated: null, memberType: "contact" },
    { id: "b", name: "Autumn", memberCount: 1, lastUpdated: null, memberType: "mixed" },
  ];
  // The same data as rows: the badge and the two facts the older renderer draws from a summary.
  const asRows = (s: Summary[]) => s.map((l) => ({ id: l.id, title: l.name, badge: l.memberType, facts: [`${l.memberCount} contact${l.memberCount === 1 ? "" : "s"}`, "Updated —"] }));

  async function both(summaries: Summary[], picked: string, search?: string) {
    const renderer = await load();
    const { ListPickerRenderer } = await import("../list-picker-renderer");
    lists.rows = summaries;
    const old = render(
      createElement(ListPickerRenderer as ComponentType<Any>, {
        fieldName: "f",
        schema: {},
        value: picked === "" ? undefined : { scope: "list", listId: picked, listName: "", memberCount: 0 },
        onChange: () => {},
        disabled: false,
        required: true,
        label: "Which one?",
        description: "Pick one.",
        context: { runId: "run-5649-r" },
        mode: "view",
      }),
    );
    await waitFor(() => expect(old.container.textContent).not.toContain("Loading"));
    const Drawing = renderer.A2UI_SURFACE_CUSTOM_DRAWERS.SearchableRowPick;
    const drawn = render(
      createElement(Drawing, {
        props: { label: "Which one?", description: "Pick one.", required: true, ...OLD_TEXTS, rows: asRows(summaries) },
        value: picked,
        onValueChange: () => {},
        disabled: false,
        elementId: "f",
      }),
    );
    if (search !== undefined) {
      fireEvent.change(within(old.container).getByRole("searchbox"), { target: { value: search } });
      fireEvent.change(within(drawn.container).getByRole("searchbox"), { target: { value: search } });
    }
    return { old: markup(old.container), drawn: markup(drawn.container) };
  }

  it("the same markup with rows and none picked", async () => {
    const { old, drawn } = await both(SUMMARIES, "");
    expect(drawn).toBe(old);
  });

  it("the same markup with a row picked", async () => {
    const { old, drawn } = await both(SUMMARIES, "b");
    expect(drawn).toBe(old);
  });

  it("the same markup when the search narrows the rows, and when none matches", async () => {
    const narrowed = await both(SUMMARIES, "", "aut");
    expect(narrowed.drawn).toBe(narrowed.old);
    cleanup();
    const none = await both(SUMMARIES, "", "winter");
    expect(none.drawn).toBe(none.old);
  });

  it("the same markup with no row", async () => {
    const { old, drawn } = await both([], "");
    expect(drawn).toBe(old);
  });
});

describe("the drawing's module draws only from its props", () => {
  it("imports only the surface protocol, the product's ui components, react and its icons, and fetches nothing", async () => {
    await load();
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "a2ui-surface-renderer.tsx"), "utf8");
    const specifiers = [...source.matchAll(/\bfrom\s+"([^"]+)"/g), ...source.matchAll(/\bimport\(\s*"([^"]+)"/g)].map((m) => m[1]!);
    expect(specifiers.length).toBeGreaterThan(0);
    const allowed = (s: string) => s === "react" || s === "lucide-react" || s.startsWith("@cinatra-ai/agent-ui-protocol/") || s.startsWith("@/components/ui/");
    expect(specifiers.filter((s) => !allowed(s))).toEqual([]);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\buseEffect\s*\(/);
    expect(source).not.toMatch(/["']use server["']/);
  });
});
