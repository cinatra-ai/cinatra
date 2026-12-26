// @vitest-environment jsdom
//
// InputGroup — the graded checklist for the components drawing's
// "Input / Textarea" section (cinatra#3189, shared-primitives wave, leg 1).
//
//   pnpm exec vitest run src/components/ui/__tests__/input-group-drawing-conformance.test.tsx
//
// The clause that names this primitive, quoted verbatim:
//
//   "Use InputGroup for compound inputs with addons."
//
// and the chrome clauses it inherits by being the compound form of the same
// control:
//
//   "surface-strong"
//   "line-strong border"
//   "7px radius"
//   "focus = ring indigo"
//
// NO DEPARTURE FOUND. The drawing gives InputGroup no chrome of its own — it
// names it only as the compound form of Input — so the graded rule is that the
// group presents the SAME chrome the section states for the control, with the
// focus ring moved to the group (the addon and the control sit inside one
// bordered box, so a ring on the inner input would draw a box inside a box).
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Input } from "@/components/ui/input";

import { retroRemap, retroRemapOn } from "./retro-stylesheet-rules";

afterEach(cleanup);

function renderGroup() {
  const { container } = render(
    <InputGroup>
      <InputGroupAddon align="inline-start">
        <InputGroupText>https://</InputGroupText>
      </InputGroupAddon>
      <InputGroupInput aria-label="Domain" />
    </InputGroup>,
  );
  return {
    group: container.querySelector('[data-slot="input-group"]') as HTMLElement,
    control: container.querySelector(
      '[data-slot="input-group-control"]',
    ) as HTMLElement,
    addon: container.querySelector(
      '[data-slot="input-group-addon"]',
    ) as HTMLElement,
  };
}

/** The three stock classes of the chrome, each with its retro value. */
const GROUP_CHROME: [string, string][] = [
  ["bg-input/50", "background-color: var(--surface-strong);"],
  ["border-transparent", "border-color: var(--input);"],
  ["rounded-2xl", "border-radius: 7px;"],
];

/** The stock variant of a group whose control has the focus, outside a popover. */
const FOCUS =
  "has-[[data-slot=input-group-control]:focus-visible]:[&:not(:has([popover]_[data-slot=input-group-control]:focus-visible))]";

describe('clause: "surface-strong" / "line-strong border" / "7px radius"', () => {
  it("presents the section's chrome on the GROUP, so the compound control reads as one field", () => {
    const { group } = renderGroup();
    // The group is the stock shadcn file (cinatra#5902). The retro stylesheet
    // gives each of its three stock classes the value of the section.
    for (const [stock, value] of GROUP_CHROME) {
      expect(group.className.split(/\s+/), `group is missing ${stock}`).toContain(stock);
      expect(retroRemap("input-group", stock), `the retro rule of ${stock}`).toBe(value);
    }
  });

  it("carries the same three chrome tokens the plain Input carries", () => {
    // The drawing states ONE chrome for the control; the compound form is not
    // licensed to invent a second.
    const { group } = renderGroup();
    const { container } = render(<Input aria-label="Plain" />);
    const plain = container.querySelector('[data-slot="input"]') as HTMLElement;
    // The plain input and the group are the stock shadcn files
    // (cinatra#5902). Each holds the same three stock classes, and the retro
    // stylesheet gives each class the same value on the two.
    for (const [stock, value] of GROUP_CHROME) {
      expect(group.className.split(/\s+/), `group is missing ${stock}`).toContain(stock);
      expect(plain.className.split(/\s+/), `input is missing ${stock}`).toContain(stock);
      expect(retroRemap("input", stock), `the retro rule of ${stock} on the input`).toBe(value);
      expect(retroRemap("input-group", stock), `the retro rule of ${stock} on the group`).toBe(value);
    }
  });

  it("neutralises the inner control's chrome so the box is drawn exactly once", () => {
    // The inner control is the shared Input, so it still CARRIES the section's
    // chrome classes; what matters is the effective form. `border-0` zeroes the
    // border width (making the inherited `border-input` colour inert),
    // `rounded-none` drops the 7px corner, and `bg-transparent` lets the
    // group's own surface-strong ground show through. Grading the neutralisers
    // is grading the rendered box; grading the absence of `border-input` would
    // only pin how the neutralisation happens to be spelled.
    const { control } = renderGroup();
    expect(control.className).toContain("border-0");
    expect(control.className).toContain("rounded-none");
    expect(control.className).toContain("bg-transparent");
    expect(control.className).toContain("focus-visible:ring-0");
  });
});

describe("a button in the group: the sizes sm and icon-sm are the default button", () => {
  it("gives them the corner, the text and the icon of the default size, not those of the small button", () => {
    // The group passes its own size name to the button as `data-size`. The
    // retro rules of the small button read that attribute, so the group
    // states the values of the default button after them.
    const key = '[data-slot="input-group"] .group\\/button';
    expect(retroRemapOn(`${key}:is([data-size="sm"], [data-size="icon-sm"])`, "rounded-2xl")).toBe(
      "border-radius: var(--radius-lg);",
    );
    expect(retroRemapOn(`${key}:is([data-size="sm"])`, "text-sm")).toContain("font-size: var(--text-sm);");
  });
});

describe('clause: "focus = ring indigo"', () => {
  it("raises the indigo ring on the GROUP when the inner control takes focus", () => {
    const { group } = renderGroup();
    // The stock ring is at 30 %. The retro stylesheet gives that class the
    // half strength of the section (cinatra#5902).
    const classes = group.className.split(/\s+/);
    expect(classes).toContain(`${FOCUS}:ring-ring/30`);
    expect(classes).toContain(`${FOCUS}:border-ring`);
    expect(
      retroRemap("input-group", `${FOCUS}:ring-ring/30`, ':has([data-slot="input-group-control"]:focus-visible):not(:has([popover] [data-slot="input-group-control"]:focus-visible))'),
    ).toBe("--tw-ring-color: color-mix(in oklab, var(--ring) 50%, transparent);");
  });

  it("moves the invalid stroke to the group as well, for the same reason", () => {
    const { group } = renderGroup();
    expect(group.className.split(/\s+/)).toContain(
      "has-[[data-slot][aria-invalid=true]]:[&:not(:has([popover]_[data-slot][aria-invalid=true]))]:border-destructive",
    );
  });
});

describe('clause: "Use InputGroup for compound inputs with addons"', () => {
  it("places an inline-start addon before the control in the reading order", () => {
    const { group, addon, control } = renderGroup();
    expect(addon.getAttribute("data-align")).toBe("inline-start");
    const nodes = Array.from(group.querySelectorAll("[data-slot]"));
    expect(nodes.indexOf(addon)).toBeLessThan(nodes.indexOf(control));
  });

  it("keeps the addon non-interactive-looking — it is chrome, not a control", () => {
    const { addon } = renderGroup();
    expect(addon.className).toContain("text-muted-foreground");
    expect(addon.className).toContain("select-none");
  });
});
