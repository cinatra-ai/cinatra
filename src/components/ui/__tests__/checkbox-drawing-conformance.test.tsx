// @vitest-environment jsdom
//
// Checkbox — the graded checklist for the components drawing's
// "Checkbox / Radio / Switch" section, on the clauses that reach this
// primitive (cinatra#3189, shared-primitives wave, leg 1).
//
//   pnpm exec vitest run src/components/ui/__tests__/checkbox-drawing-conformance.test.tsx
//
// The section's clauses, quoted verbatim:
//
//   "control 16–18px"
//   "indigo when on"
//   "surface-muted when off"
//   "Single-select (radio), multi-select (checkbox), and instant-binary
//    (switch). Indigo for active state. Switches are reserved for
//    immediate-effect settings; checkboxes for confirmable form choices."
//
// NO DEPARTURE FOUND in the light palette; the committed checklist is the
// record. One reading is written down rather than acted on: in the dark
// palette the resting ground comes from `--input-fill` at 30% rather than
// `--surface-muted`, so the off state answers the clause through a different
// token there. Both readings are taken on the boot.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, fireEvent } from "@testing-library/react";

import { Checkbox } from "@/components/ui/checkbox";

import { RETRO_DARK, retroRemap } from "./retro-stylesheet-rules";

afterEach(cleanup);

function renderCheckbox(props: Record<string, unknown> = {}) {
  const { container } = render(<Checkbox aria-label="Email me" {...props} />);
  return container.querySelector('[data-slot="checkbox"]') as HTMLElement;
}

describe('clause: "control 16–18px"', () => {
  it("draws the control at the 16px step, the floor of the stated band", () => {
    // `size-4` = 16px. The laid-out box is measured on the boot
    // ("checkbox control", primitive-wave-leg1.spec.ts).
    expect(renderCheckbox().className).toContain("size-4");
  });

  it("keeps the check mark inside the control rather than overflowing it", () => {
    const box = renderCheckbox({ checked: true });
    const indicator = box.querySelector(
      '[data-slot="checkbox-indicator"]',
    ) as HTMLElement;
    expect(indicator).not.toBeNull();
    // 14px glyph inside the 16px box. The stock indicator sizes its glyph
    // (cinatra#5902).
    expect(indicator.querySelector("svg")).not.toBeNull();
    expect(indicator.className.split(/\s+/)).toContain("[&>svg]:size-3.5");
  });

  it("refuses to shrink when a tight row squeezes it", () => {
    expect(renderCheckbox().className).toContain("shrink-0");
  });
});

describe('clause: "indigo when on" / "Indigo for active state."', () => {
  it("fills the control from the action colour once it is checked", () => {
    const box = renderCheckbox({ checked: true });
    // `bg-primary` resolves through `--primary` to `--accent`, the canonical
    // desaturated indigo. The computed rgb is read on the boot.
    // The stock classes read the checked state through the variant
    // `data-checked`, which the design package defines for
    // `data-state="checked"` (cinatra#5902).
    expect(box.className.split(/\s+/)).toContain("data-checked:bg-primary");
    expect(box.className.split(/\s+/)).toContain("data-checked:border-primary");
    const theme = readFileSync(resolve(process.cwd(), "packages/design/src/theme.css"), "utf8");
    expect(theme).toMatch(/@custom-variant data-checked \{\s*&:where\(\[data-state="checked"\]\)/);
    // The retro ground and border hold only while the box is not checked.
    const unchecked = ':where(:not([data-state="checked"]))';
    expect(retroRemap("checkbox", "bg-input/90", unchecked)).toBe("background-color: var(--surface-muted);");
    expect(retroRemap("checkbox", "border-transparent", unchecked)).toBe("border-color: var(--input);");
    expect(box.getAttribute("data-state")).toBe("checked");
  });

  it("carries the on state into the DOM, so the fill and the value cannot disagree", () => {
    const box = renderCheckbox({ defaultChecked: false });
    expect(box.getAttribute("data-state")).toBe("unchecked");
    fireEvent.click(box);
    expect(box.getAttribute("data-state")).toBe("checked");
  });
});

describe('clause: "surface-muted when off"', () => {
  it("rests on the muted ground with the input hairline", () => {
    const box = renderCheckbox();
    // The stock box holds `bg-input/90` and `border-transparent`. The retro
    // stylesheet gives the two classes the retro values (cinatra#5902).
    const unchecked = ':where(:not([data-state="checked"]))';
    expect(box.className.split(/\s+/)).toContain("bg-input/90");
    expect(box.className.split(/\s+/)).toContain("border-transparent");
    expect(retroRemap("checkbox", "bg-input/90", unchecked)).toBe("background-color: var(--surface-muted);");
    expect(retroRemap("checkbox", "bg-input/90", `${unchecked}${RETRO_DARK}`)).toBe(
      "background-color: color-mix(in oklab, var(--input-fill) 30%, transparent);",
    );
    expect(retroRemap("checkbox", "border-transparent", unchecked)).toBe("border-color: var(--input);");
    expect(retroRemap("checkbox", "rounded-[5px]")).toBe("border-radius: 4px;");
  });

  // Recorded reading, not a departure: the dark palette overrides the resting
  // ground to `--input-fill` at 30% rather than `--surface-muted`. The clause
  // names one token and the app answers it with two, one per palette; both
  // computed grounds are taken on the boot and written into the record, so a
  // later reading of the drawing can settle whether the dark override is the
  // intended treatment.
  it.skip(
    "recorded reading: the dark palette rests on --input-fill/30 rather than --surface-muted; both grounds are read on the boot",
    () => {},
  );
});

describe('clause: "checkboxes for confirmable form choices."', () => {
  it("presents as a checkbox to assistive technology", () => {
    const box = renderCheckbox();
    expect(box.getAttribute("role")).toBe("checkbox");
  });

  it("holds still when it is disabled, instead of half-answering a click", () => {
    const box = renderCheckbox({ disabled: true });
    expect(box.className).toContain("disabled:cursor-not-allowed");
    expect(box.hasAttribute("disabled")).toBe(true);
    fireEvent.click(box);
    expect(box.getAttribute("data-state")).toBe("unchecked");
  });

  it("shows a focus ring when it is reached from the keyboard", () => {
    const box = renderCheckbox();
    // The stock ring is 3px at 30% of the ring colour. The retro ring is at
    // 50%, and an invalid box keeps the destructive ring colour.
    expect(box.className.split(/\s+/)).toContain("focus-visible:ring-3");
    expect(box.className.split(/\s+/)).toContain("focus-visible:ring-ring/30");
    expect(retroRemap("checkbox", "focus-visible:ring-ring/30", ':focus-visible:not([aria-invalid="true"])')).toBe(
      "--tw-ring-color: color-mix(in oklab, var(--ring) 50%, transparent);",
    );
  });
});
