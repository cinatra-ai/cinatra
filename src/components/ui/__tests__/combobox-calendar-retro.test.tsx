// @vitest-environment jsdom
//
// Combobox and calendar: the registry components under the retro pack
// (cinatra#5902).
//
//   pnpm exec vitest run src/components/ui/__tests__/combobox-calendar-retro.test.tsx
//
// The two component files are the registry files. The retro drawing is a set
// of rules of the retro stylesheet. This file holds two things: the retro
// value of each rule, and that the calendar draws the elements and the stock
// classes that the rules name. The pictures of `/design-fixtures` hold the
// result in the browser.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { Calendar } from "@/components/ui/calendar";
import { RETRO_RULES, retroAdditive, retroAdditiveOn, retroRemap, retroRemapOn } from "./retro-stylesheet-rules";

afterEach(cleanup);

const CHOSEN = new Date(2026, 2, 12);
const TODAY = new Date(2026, 2, 9);
const DAY_KEY = '[data-slot="calendar"] .group\\/button:is([data-day])';

function calendar() {
  const { container } = render(<Calendar mode="single" weekStartsOn={1} selected={CHOSEN} defaultMonth={CHOSEN} today={TODAY} />);
  return container.querySelector('[data-slot="calendar"]') as HTMLElement;
}
const classes = (el: Element) => el.getAttribute("class")!.split(/\s+/);

describe("combobox under the retro pack", () => {
  it("draws the panel of a retro select: a border, the medium corner, the medium shadow, no ring", () => {
    expect(retroAdditive("combobox-content")).toBe("border: 1px solid var(--border);");
    expect(retroRemap("combobox-content", "rounded-2xl")).toBe("border-radius: var(--radius-md);");
    expect(retroRemap("combobox-content", "shadow-lg")).toBe("--tw-shadow: var(--shadow-md);");
    expect(retroRemap("combobox-content", "ring-1")).toBe("--tw-ring-shadow: 0 0 0 0 transparent;");
  });

  it("draws the compact row of a retro select", () => {
    expect(retroRemap("combobox-item", "rounded-xl")).toBe("border-radius: var(--radius-sm);");
    expect(retroRemap("combobox-item", "min-h-7")).toBe("min-height: auto;");
  });

  it("tints the highlighted row as the active row of a command list", () => {
    const tint = retroRemap("combobox-item", "data-highlighted:bg-accent", ":is([data-highlighted])");
    expect(tint).toBe("background-color: color-mix(in oklab, var(--primary) 8%, transparent);");
    expect(tint).toBe(retroRemap("command-item", "data-selected:bg-muted", ':is([data-selected]:not([data-selected="false"]))'));
  });

  it("gives the check of the chosen row the action colour, also in the highlighted row", () => {
    expect(retroAdditiveOn('[data-slot="combobox-item"] > span:is([class*="absolute right-2"])')).toBe("color: var(--primary);");
    const lit = RETRO_RULES.find((rule) => rule.selector.startsWith(':where([data-theme="retro"] [data-slot="combobox-item"]).not-data-'));
    expect(lit?.selector).toContain(':is([data-highlighted]) :is(svg:not([class*="text-"]), svg:not([class*="text-"]) *)');
    expect(lit?.declarations).toBe("color: var(--primary);");
  });
});

describe("calendar under the retro pack", () => {
  it("draws a small round day", () => {
    const root = calendar();
    expect(classes(root)).toEqual(expect.arrayContaining(["[--cell-radius:var(--radius-2xl)]", "[--cell-size:--spacing(8)]"]));
    expect(retroRemap("calendar", "[--cell-radius:var(--radius-2xl)]")).toBe("--cell-radius: calc(infinity * 1px);");
    expect(retroRemap("calendar", "[--cell-size:--spacing(8)]")).toBe("--cell-size: calc(var(--spacing) * 7);");
    const day = root.querySelector("button[data-day]") as HTMLElement;
    expect(classes(day)).toEqual(expect.arrayContaining(["group/button", "rounded-2xl", "text-sm", "font-normal"]));
    expect(retroRemapOn(DAY_KEY, "rounded-2xl")).toBe("border-radius: var(--cell-radius);");
    expect(retroRemapOn(DAY_KEY, "text-sm")).toContain("font-size: var(--text-xs);");
  });

  it("sets a day in the body face, not in the display face of a button", () => {
    expect(retroAdditiveOn('[data-slot="calendar"] .group\\/button')).toBe("font-family: var(--font-sans);");
    expect(retroAdditiveOn('[data-slot="date-picker-trigger"]:is(button)')).toBe("font-family: var(--font-sans);");
  });

  it("draws the head of a weekday as a mono kicker", () => {
    const heads = [...calendar().querySelectorAll("thead th")];
    expect(heads).toHaveLength(7);
    for (const head of heads) expect(classes(head)).toContain("text-[0.8rem]");
    expect(retroRemapOn('[data-slot="calendar"] th', "text-[0.8rem]")).toBe("font-size: 10px;");
    expect(retroAdditiveOn('[data-slot="calendar"] th')).toBe("font-family: var(--font-mono); text-transform: uppercase;");
  });

  it("marks today with a ring of the action colour and no ground", () => {
    const today = calendar().querySelector('td[data-today="true"]') as HTMLElement;
    expect(today.getAttribute("data-day")).toBe("2026-03-09");
    expect(classes(today)).toContain("bg-muted");
    expect(today.getAttribute("data-selected")).not.toBe("true");
    expect(retroRemapOn('[data-slot="calendar"] td:is([data-today="true"])', "bg-muted")).toBe("background-color: transparent;");
    expect(retroAdditiveOn('[data-slot="calendar"] td:is([data-today="true"]):not([data-selected="true"])')).toBe(
      "box-shadow: inset 0 0 0 1px var(--primary);",
    );
  });

  it("draws the chosen day semibold, and a chosen day has no ring of today", () => {
    const chosen = calendar().querySelector('td[data-day="2026-03-12"]') as HTMLElement;
    expect(chosen.getAttribute("data-selected")).toBe("true");
    expect(chosen.querySelector("button")!.getAttribute("data-selected-single")).toBe("true");
    expect(retroRemapOn(DAY_KEY, "font-normal", ':is([data-selected-single="true"])')).toContain("font-weight: var(--font-weight-semibold);");
  });
});
