// @vitest-environment jsdom
//
// SegmentedToggleGroup: the arrow keys follow the layout (cinatra#2436).
//
// Radix reads the orientation of its roving-focus group from a prop. With no
// orientation, the arrow keys of BOTH axes move the focus, whatever the layout
// of the group. The stock shadcn `ToggleGroup` writes the orientation as an
// attribute and does not hand it to Radix (cinatra#5902 made the file stock),
// so the segmented control of the application stops the keys of the cross axis
// itself. These tests render the REAL component (real radix-ui under jsdom) and
// hold, per orientation, that only the pair of arrow keys of that axis moves
// the focus and the pair of the cross axis does nothing.
//
//   pnpm exec vitest run src/components/segmented-toggle-group.test.tsx

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { SegmentedToggleGroup } from "@/components/segmented-toggle-group";
import { ToggleGroupItem } from "@/components/ui/toggle-group";

afterEach(() => cleanup());

// Radix's roving-focus arrow-key handler moves focus inside a `setTimeout`
// (see @radix-ui/react-roving-focus's RovingFocusGroupItem), so a keydown
// assertion must yield a macrotask before reading `document.activeElement`.
const flushRovingFocus = () => new Promise((resolve) => setTimeout(resolve, 0));

function renderThreeItemGroup(orientation?: "horizontal" | "vertical") {
  render(
    <SegmentedToggleGroup
      type="single"
      defaultValue="a"
      {...(orientation ? { orientation } : {})}
    >
      <ToggleGroupItem value="a">A</ToggleGroupItem>
      <ToggleGroupItem value="b">B</ToggleGroupItem>
      <ToggleGroupItem value="c">C</ToggleGroupItem>
    </SegmentedToggleGroup>,
  );
  return screen.getAllByRole("radio");
}

describe("SegmentedToggleGroup: a vertical group", () => {
  it("ArrowDown/ArrowUp move roving focus; ArrowLeft/ArrowRight are a no-op", async () => {
    const items = renderThreeItemGroup("vertical");
    // The stock file writes the orientation on the root. The items take no
    // orientation from Radix, which never learns it.
    expect(items[0].closest('[data-slot="toggle-group"]')?.getAttribute("data-orientation")).toBe("vertical");

    items[0].focus();
    expect(document.activeElement).toBe(items[0]);

    // Cross-axis keys never move focus in a vertical group.
    fireEvent.keyDown(items[0], { key: "ArrowRight" });
    await flushRovingFocus();
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(items[0], { key: "ArrowLeft" });
    await flushRovingFocus();
    expect(document.activeElement).toBe(items[0]);

    // The orientation's own axis drives roving focus.
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    await flushRovingFocus();
    expect(document.activeElement).toBe(items[1]);

    fireEvent.keyDown(items[1], { key: "ArrowDown" });
    await flushRovingFocus();
    expect(document.activeElement).toBe(items[2]);

    fireEvent.keyDown(items[2], { key: "ArrowUp" });
    await flushRovingFocus();
    expect(document.activeElement).toBe(items[1]);
  });
});

describe("SegmentedToggleGroup: the horizontal default (the form each call site uses)", () => {
  it("defaults to horizontal without an explicit orientation prop (unchanged default)", () => {
    const items = renderThreeItemGroup();
    // The stock file writes the orientation on the root. The items take no
    // orientation from Radix, which never learns it.
    expect(items[0].closest('[data-slot="toggle-group"]')?.getAttribute("data-orientation")).toBe("horizontal");
  });

  it("ArrowLeft/ArrowRight move roving focus; ArrowUp/ArrowDown are a no-op", async () => {
    // No `orientation` prop — the default consumers (/connectors,
    // /notifications) never pass one. Before cinatra#2436, this pair of
    // assertions did NOT hold: with orientation never forwarded to the Radix
    // root, Radix left BOTH axes live, so ArrowUp/ArrowDown also moved focus
    // here. Rendered/visual output is unaffected by the fix — this test pins
    // the roving-focus AXIS, which is the thing that changes.
    const items = renderThreeItemGroup();

    items[0].focus();
    expect(document.activeElement).toBe(items[0]);

    // Cross-axis keys never move focus in a horizontal group.
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    await flushRovingFocus();
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(items[0], { key: "ArrowUp" });
    await flushRovingFocus();
    expect(document.activeElement).toBe(items[0]);

    // The orientation's own axis drives roving focus.
    fireEvent.keyDown(items[0], { key: "ArrowRight" });
    await flushRovingFocus();
    expect(document.activeElement).toBe(items[1]);

    fireEvent.keyDown(items[1], { key: "ArrowRight" });
    await flushRovingFocus();
    expect(document.activeElement).toBe(items[2]);

    fireEvent.keyDown(items[2], { key: "ArrowLeft" });
    await flushRovingFocus();
    expect(document.activeElement).toBe(items[1]);
  });

  it('explicit orientation="horizontal" renders the same markup as the implicit default', () => {
    const withDefault = renderThreeItemGroup();
    const defaultRoot = withDefault[0].closest('[data-slot="toggle-group"]');
    expect(defaultRoot).not.toBeNull();
    const defaultHtml = defaultRoot!.outerHTML;
    cleanup();

    const withExplicit = renderThreeItemGroup("horizontal");
    const explicitRoot = withExplicit[0].closest('[data-slot="toggle-group"]');
    expect(explicitRoot).not.toBeNull();
    const explicitHtml = explicitRoot!.outerHTML;

    expect(explicitHtml).toBe(defaultHtml);
  });
});
