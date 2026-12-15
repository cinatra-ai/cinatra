// @vitest-environment jsdom
//
// RadioGroup — the graded checklist for the components drawing's
// "Checkbox / Radio / Switch" section (cinatra#3189, shared-primitives wave,
// leg 1).
//
//   pnpm exec vitest run src/components/ui/__tests__/radio-group-drawing-conformance.test.tsx
//
// The section's clauses, quoted verbatim:
//
//   "control 16-18px"
//   "indigo when on"
//   "surface-muted when off"
//   "Single-select (radio), multi-select (checkbox), and instant-binary
//    (switch). Indigo for active state."
//
// NO DEPARTURE FOUND.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

import { retroAdditiveOn, retroRemap, retroRemapOn } from "./retro-stylesheet-rules";

/** The dot of a radio button: the one child of the indicator. */
const DOT = '[data-slot="radio-group-indicator"] > span';

afterEach(cleanup);

function renderRadios(value = "daily") {
  const { container } = render(
    <RadioGroup value={value} onValueChange={() => {}}>
      <RadioGroupItem value="daily" aria-label="Daily" />
      <RadioGroupItem value="weekly" aria-label="Weekly" />
    </RadioGroup>,
  );
  const items = Array.from(
    container.querySelectorAll('[data-slot="radio-group-item"]'),
  ) as HTMLElement[];
  return { container, items };
}

describe('clause: "control 16-18px"', () => {
  it("draws the control inside the stated band", () => {
    // `size-4` = 16px, the band's floor. The laid-out box is re-read on the
    // boot ("radio box", primitive-wave-leg1.spec.ts) in both palettes.
    const { items } = renderRadios();
    expect(items[0].className).toContain("size-4");
  });

  it("keeps the control a circle, which is what separates it from a checkbox", () => {
    const { items } = renderRadios();
    // The stock corner (`rounded-2xl`) is larger than half of the 16px box,
    // so the box is a circle (cinatra#5902).
    expect(items[0].className.split(/\s+/)).toContain("rounded-2xl");
    expect(items[0].className).toContain("aspect-square");
  });
});

describe('clause: "indigo when on" / "Indigo for active state"', () => {
  it("fills the selected radio's dot with the primary indigo", () => {
    const { container, items } = renderRadios("daily");
    expect(items[0].getAttribute("data-state")).toBe("checked");
    // The stock dot is a span in the colour of the text on primary, on a
    // primary ground. The retro stylesheet keeps the retro ground and draws
    // the dot in the primary colour (cinatra#5902).
    const dot = container.querySelector('[data-slot="radio-group-indicator"] > span');
    expect(dot).not.toBeNull();
    expect(dot!.className.split(/\s+/)).toContain("bg-primary-foreground");
    expect(items[0].className.split(/\s+/)).toContain("data-checked:bg-primary");
    expect(retroRemapOn(DOT, "bg-primary-foreground")).toBe("background-color: transparent;");
    expect(retroAdditiveOn(`${DOT}::before`)).toContain("background-color: var(--primary);");
    expect(retroAdditiveOn(`${DOT}::after`)).toContain("background-color: var(--primary);");
  });

  it("shows no dot at all on the unselected radio", () => {
    const { items } = renderRadios("daily");
    expect(items[1].getAttribute("data-state")).toBe("unchecked");
    expect(items[1].querySelector('[data-slot="radio-group-indicator"]')).toBeNull();
  });
});

describe('clause: "surface-muted when off"', () => {
  it("grounds the control on the muted surface", () => {
    const { items } = renderRadios();
    // The stock ground is `bg-input/90`. The retro stylesheet gives that
    // class the muted surface in each state (cinatra#5902).
    expect(items[0].className.split(/\s+/)).toContain("bg-input/90");
    expect(retroRemap("radio-group-item", "bg-input/90")).toBe("background-color: var(--surface-muted);");
  });
});

describe('clause: "Single-select (radio)"', () => {
  it("lets exactly one item be selected at a time", () => {
    const { items } = renderRadios("weekly");
    const checked = items.filter(
      (i) => i.getAttribute("data-state") === "checked",
    );
    expect(checked).toHaveLength(1);
    expect(checked[0].getAttribute("value")).toBe("weekly");
  });

  it("exposes the group and its items with radio semantics", () => {
    const { container, items } = renderRadios();
    expect(
      container.querySelector('[data-slot="radio-group"]')!.getAttribute("role"),
    ).toBe("radiogroup");
    expect(items[0].getAttribute("role")).toBe("radio");
  });
});
