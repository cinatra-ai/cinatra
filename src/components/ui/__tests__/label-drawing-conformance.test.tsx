// @vitest-environment jsdom
//
// Label — the graded checklist for the components drawing's
// "Form / Field / Label" section (cinatra#3189, shared-primitives wave, leg 1).
//
//   pnpm exec vitest run src/components/ui/__tests__/label-drawing-conformance.test.tsx
//
// The clauses this primitive is answerable for, quoted verbatim:
//
//   "Label · 12px · 600"
//   "labels above inputs"
//
// NO DEPARTURE FOUND. The two remaining clauses of the section ("Helper · 11px
// · muted", "gap 4-8px", "error swaps helper red") are carried by Form and
// Field, and are graded in form-drawing-conformance.test.tsx and
// field-drawing-conformance.test.tsx respectively.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { Label } from "@/components/ui/label";

import { retroRemap, retroRemapOn, retroRemapOnRun } from "./retro-stylesheet-rules";

// The field label rules name the label element: a field title is a `div`.
const FIELD_LABEL_KEY = '[data-slot="field-label"]:is(label)';

afterEach(cleanup);

function renderLabel() {
  const { container } = render(<Label htmlFor="campaign">Campaign name</Label>);
  return container.querySelector('[data-slot="label"]') as HTMLElement;
}

describe('clause: "Label · 12px · 600"', () => {
  // The component is the stock shadcn file (cinatra#5902): it holds `text-sm`
  // and `font-medium`. The retro stylesheet gives the two stock classes the
  // retro values. Each rule matches a stock run of classes, so a call site
  // that sets a size or a weight itself keeps its own value.
  it("sets the label at the 12px step", () => {
    // `--text-xs` is 0.75rem = 12px. The computed font-size is re-read on the
    // boot ("label type", primitive-wave-leg1.spec.ts).
    const label = renderLabel();
    expect(label.className.split(/\s+/)).toContain("text-sm");
    const size = retroRemapOnRun("label", "text-sm");
    expect(size.declarations).toContain("font-size: var(--text-xs);");
    expect(size.runs.some((run) => label.className.includes(run))).toBe(true);
  });

  it("sets the label at weight 600", () => {
    // Semibold is the 600 step; medium (500) and bold (700) are the two
    // neighbours a refactor would most likely land on.
    const label = renderLabel();
    expect(label.className.split(/\s+/)).toContain("font-medium");
    const weight = retroRemapOnRun("label", "font-medium");
    expect(weight.declarations).toBe(
      "--tw-font-weight: var(--font-weight-semibold); font-weight: var(--font-weight-semibold);",
    );
    expect(weight.runs.some((run) => label.className.includes(run))).toBe(true);
  });

  it("leaves a size or a weight that a call site sets", () => {
    // tailwind-merge moves a class that the call site sets to the end of the
    // list, so no stock run holds it and no retro rule matches.
    const { container } = render(
      <Label htmlFor="campaign" className="text-sm font-medium">
        Campaign name
      </Label>,
    );
    const label = container.querySelector('[data-slot="label"]') as HTMLElement;
    for (const stockClass of ["text-sm", "font-medium"]) {
      const { runs } = retroRemapOnRun("label", stockClass);
      expect(runs.some((run) => label.className.includes(run))).toBe(false);
    }
  });

  it("gives a form label and a field label the same two values", () => {
    for (const stockClass of ["text-sm", "font-medium"]) {
      const label = retroRemapOnRun("label", stockClass);
      expect(retroRemapOnRun("form-label", stockClass)).toEqual(label);
      expect(retroRemapOn(FIELD_LABEL_KEY, stockClass)).toBe(label.declarations);
    }
  });

  it("leaves a field title alone: it has the slot name of the field label, but it is no label element", () => {
    // The stock file gives `FieldTitle` the slot name `field-label`. A rule
    // on the slot name alone made each field title 12px and semibold.
    for (const stockClass of ["text-sm", "font-medium"]) {
      expect(() => retroRemap("field-label", stockClass)).toThrow();
    }
  });
});

describe('clause: "labels above inputs"', () => {
  it("binds the label to its control so the pairing is real, not just visual", () => {
    // "Above" is a layout the CONTAINER owns (graded on Field / FormItem), but
    // the binding that makes the pairing meaningful is the label's own job.
    expect(renderLabel().getAttribute("for")).toBe("campaign");
  });

  // NOT APPLICABLE at this primitive, with the reason: the vertical ORDER of
  // label and input is set by the container that stacks them (FieldContent /
  // FormItem), never by the label. It is graded there.
  it.skip(
    "not applicable at this primitive: the label/input stacking order belongs to the container, graded on Field and Form",
    () => {},
  );
});

describe("the label carries its control's disabled state", () => {
  it("dims with the control rather than staying at full strength beside it", () => {
    // Not a sentence of the section, but the form the section's "labels above
    // inputs" pairing makes: a label that stays sharp beside a dimmed control
    // reads as still-actionable. Recorded here as the pairing's own assertion.
    const cls = renderLabel().className;
    expect(cls).toContain("peer-disabled:opacity-50");
    expect(cls).toContain("group-data-[disabled=true]:opacity-50");
  });
});
