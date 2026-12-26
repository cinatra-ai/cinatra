// @vitest-environment jsdom
//
// ToggleGroup — the graded checklist for the components drawing's
// "Toggle / Toggle group" section (cinatra#3189, shared-primitives wave, leg 1).
//
//   pnpm exec vitest run src/components/ui/__tests__/toggle-group-drawing-conformance.test.tsx
//
// The clauses this primitive is answerable for, quoted verbatim:
//
//   "grouped = hairline divides"
//   "single- or multi-select"
//   "As a single-select group it becomes a segmented control — the canonical
//    way to choose one of two or more options ...; as a multi-select group it
//    toggles several at once."
//   "Either way the buttons share one outer border with hairlines between
//    segments — no gaps, exactly one or any number pressed."
//
// NO DEPARTURE FOUND AT THIS SEAM. The section's "7px radius" clause is carried
// by the shared Toggle base and is recorded as a departure there, in
// toggle-drawing-conformance.test.tsx; this file pins the segment geometry that
// the fix must move together with.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import { TOGGLE_KEY, retroAdditive, retroRemap, retroRemapOn } from "./retro-stylesheet-rules";

afterEach(cleanup);

/** The selector part for an item of a horizontal group, as the retro stylesheet writes it. */
const HORIZONTAL = ':is(:where(.group\\/toggle-group[data-orientation="horizontal"]) *)';

function renderGroup(
  opts: {
    type?: "single" | "multiple";
    spacing?: 0;
    variant?: "default" | "outline";
  } = {},
) {
  const { type = "single", spacing, variant } = opts;
  const common = {
    ...(spacing !== undefined ? { spacing } : {}),
    ...(variant ? { variant } : {}),
  };
  const { container } = render(
    type === "single" ? (
      <ToggleGroup type="single" defaultValue="board" {...common}>
        <ToggleGroupItem value="list">List</ToggleGroupItem>
        <ToggleGroupItem value="board">Board</ToggleGroupItem>
        <ToggleGroupItem value="timeline">Timeline</ToggleGroupItem>
      </ToggleGroup>
    ) : (
      <ToggleGroup type="multiple" defaultValue={["list", "board"]} {...common}>
        <ToggleGroupItem value="list">List</ToggleGroupItem>
        <ToggleGroupItem value="board">Board</ToggleGroupItem>
        <ToggleGroupItem value="timeline">Timeline</ToggleGroupItem>
      </ToggleGroup>
    ),
  );
  return {
    root: container.querySelector('[data-slot="toggle-group"]') as HTMLElement,
    items: Array.from(
      container.querySelectorAll('[data-slot="toggle-group-item"]'),
    ) as HTMLElement[],
  };
}

describe('clause: "single- or multi-select" / "exactly one or any number pressed"', () => {
  it("keeps exactly one segment pressed in the single-select form", () => {
    const { items } = renderGroup({ type: "single" });
    const on = items.filter((i) => i.getAttribute("data-state") === "on");
    expect(on).toHaveLength(1);
  });

  it("allows any number pressed in the multi-select form", () => {
    const { items } = renderGroup({ type: "multiple" });
    const on = items.filter((i) => i.getAttribute("data-state") === "on");
    expect(on).toHaveLength(2);
  });
});

describe('clause: "the buttons share one outer border with hairlines between segments — no gaps"', () => {
  it("closes the gaps between segments when the group is a segmented control", () => {
    // `spacing={0}` is the segmented form; the items lose their individual
    // corners so the group reads as one control.
    const { items } = renderGroup({ spacing: 0 });
    expect(items[1].className).toContain(
      "group-data-[spacing=0]/toggle-group:rounded-none",
    );
  });

  it("re-rounds only the OUTER edges, so one border wraps the whole group", () => {
    const { items } = renderGroup({ spacing: 0 });
    const cls = items[0].className;
    // The toggle group is the stock shadcn file (cinatra#5902): the stock
    // corner classes, and the retro stylesheet gives them the 7px of the
    // section, on the outer edge only.
    const first = "group-data-horizontal/toggle-group:data-[spacing=0]:first:rounded-l-2xl";
    const last = "group-data-horizontal/toggle-group:data-[spacing=0]:last:rounded-r-2xl";
    expect(cls).toContain(first);
    expect(cls).toContain(last);
    expect(retroRemap("toggle-group-item", first, `${HORIZONTAL}[data-spacing="0"]:first-child`)).toBe(
      "border-top-left-radius: 7px; border-bottom-left-radius: 7px;",
    );
    expect(retroRemap("toggle-group-item", last, `${HORIZONTAL}[data-spacing="0"]:last-child`)).toBe(
      "border-top-right-radius: 7px; border-bottom-right-radius: 7px;",
    );
  });

  it("collapses the doubled strokes between segments to a single hairline", () => {
    // Without this, two adjacent outline segments would draw two 1px borders
    // back to back and the divider would read 2px thick.
    const { items } = renderGroup({ spacing: 0, variant: "outline" });
    const cls = items[1].className;
    expect(cls).toContain(
      "group-data-horizontal/toggle-group:data-[spacing=0]:data-[variant=outline]:border-l-0",
    );
    expect(cls).toContain(
      "group-data-horizontal/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-l",
    );
  });

  it("marks the group's spacing on the root so the segment rules can key off it", () => {
    expect(renderGroup({ spacing: 0 }).root.getAttribute("data-spacing")).toBe("0");
  });
});

describe('clause: "hairline divides" — the segment corners the 7px fix must move with', () => {
  it("keeps every segment's corner on ONE radius decision, not two", () => {
    // Recorded for the leg-2 follow-up on the "7px radius" clause (see
    // toggle-drawing-conformance.test.tsx): the group re-states the corner in
    // its own `rounded-l-lg` / `rounded-r-lg` classes, so a fix applied only to
    // the Toggle base would leave the group's ends at 10px while its middle
    // moved to 7px. This assertion is the pin that makes that visible.
    const { items } = renderGroup({ spacing: 0 });
    const outer = items[0].className;
    // The stock file states the corner of the ends in its own classes. The
    // retro stylesheet has a 7px rule for each of them and for the group, so
    // the ends and the middle hold one value.
    expect(outer).toMatch(/first:rounded-l-2xl/);
    expect(outer).toMatch(/last:rounded-r-2xl/);
    expect(retroAdditive("toggle-group")).toBe("border-radius: 7px;");
    expect(
      retroRemap(
        "toggle-group",
        "data-[spacing=0]:data-[variant=outline]:rounded-2xl",
        '[data-spacing="0"][data-variant="outline"]',
      ),
    ).toBe("border-radius: 7px;");
  });
});

describe("the group is announced as one control", () => {
  it("exposes a group role with its orientation", () => {
    const { root } = renderGroup();
    expect(root.getAttribute("data-orientation")).toBe("horizontal");
  });

  it("gives a small segment the 32px of the segmented control, in the retro stylesheet", () => {
    // Both drawings of the control state a 34px group: a 32px segment inside a
    // 1px hairline (cinatra#2432). The stock small toggle is 28px (`h-7`), so
    // the retro stylesheet gives the small item of a group the 32px. A height
    // class of a call site takes the place of `h-7`, so the rule leaves it.
    render(
      <ToggleGroup type="single" size="sm" spacing={0} defaultValue="a">
        <ToggleGroupItem value="a">A</ToggleGroupItem>
        <ToggleGroupItem value="b" className="h-10">B</ToggleGroupItem>
      </ToggleGroup>,
    );
    const [plain, own] = Array.from(document.querySelectorAll('[data-slot="toggle-group-item"]'));
    expect(plain.className.split(/\s+/)).toContain("h-7");
    expect(own.className.split(/\s+/)).not.toContain("h-7");
    expect(retroRemapOn(`${TOGGLE_KEY}:is([data-slot="toggle-group-item"])`, "h-7")).toBe(
      "height: calc(var(--spacing) * 8);",
    );
  });

  it("lets the text colour that a call site gives the pressed segment hold on hover", () => {
    // A pressed toggle keeps the primary text on hover in the retro pack. A
    // call site that states its own colour for the pressed state (the filter
    // segments: `data-[state=on]:text-background`) keeps that colour: the
    // retro rule leaves such an element.
    expect(
      retroRemapOn(
        `${TOGGLE_KEY}:is([aria-pressed="true"], [data-state="on"]):not([class*="data-[state=on]:text-"])`,
        "hover:text-foreground",
        ":hover",
      ),
    ).toBe("color: var(--primary);");
  });
});
