// @vitest-environment jsdom
//
// StatusPill: Scheduled and Queued in the families the roster draws them in
// (cinatra#3189, G4 status pills).
//
//   pnpm exec vitest run src/components/ui/__tests__/status-pill-roster-tones-3189.test.tsx
//
// The components drawing (Badge / Pill) says: "Anything that stands for a run,
// approval or lifecycle state takes the status pill and its fixed roster (V),
// so one state is never drawn two ways on two screens." The roster
// (specs/app.html, `data-conformance-id="status-pills"`) draws:
//
//   Scheduled  `pill approved` (sea-green) on a 6% ground, a calendar of three
//              strokes: rect 3,6 18x15, M16 2v4, M8 2v4
//   Queued     `pill running` (indigo) on an 8% ground
//
//   Declined   a trash can (M3 6h18, M8 6V4..., M19 6v14...), apart from
//              Failed's cross
//
// The SDK's ABI copy is read (packages/sdk-ui), which the SDK exports to
// extensions.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { StatusPill as SdkPill } from "../../../../packages/sdk-ui/src/status-pill";

afterEach(cleanup);

// The application's StatusPill is a composite of the stock badge now
// (cinatra#5902): its retro recipe is a set of rules of the retro stylesheet,
// and `status-pill-stock-and-retro.test.tsx` holds it. This file holds the
// SDK's copy, which draws the roster with its own classes.
type Pill = typeof SdkPill;
const COPIES: Array<[string, Pill]> = [
  ["the SDK's StatusPill", SdkPill],
];

function pill(Component: Pill, status: string): HTMLElement {
  const { container } = render(
    <Component status={status as never}>Label</Component>,
  );
  const el = container.querySelector(`[data-status="${status}"]`) as HTMLElement | null;
  if (!el) throw new Error(`no [data-status="${status}"] pill rendered`);
  return el;
}

const PRIMARY_TINT = "bg-[color-mix(in_oklab,var(--primary)_var(--status-tint-alpha),transparent)]";
const SUCCESS_TINT = "bg-[color-mix(in_oklab,var(--success)_var(--status-tint-alpha),transparent)]";

function tokens(el: HTMLElement): string[] {
  return el.className.split(/\s+/).filter(Boolean);
}

describe.each(COPIES)("%s: the roster's families for Scheduled and Queued", (_name, Component) => {
  // The stock badge tint replaces the 6% and 8% grounds of the roster: each
  // soft ground is the tone at --status-tint-alpha, with no border.
  it("draws Scheduled in the success family on the stock tint", () => {
    const t = tokens(pill(Component, "scheduled"));
    expect(t).toEqual(expect.arrayContaining(["text-success", SUCCESS_TINT, "border-transparent"]));
    expect(t.filter((x) => /^(text|bg|border)-(primary|muted)/.test(x))).toEqual([]);
  });

  it("draws Queued in the action-colour family on the stock tint", () => {
    const t = tokens(pill(Component, "queued"));
    expect(t).toEqual(expect.arrayContaining(["text-primary", PRIMARY_TINT, "border-transparent"]));
    expect(t.filter((x) => /^(text|bg|border)-(muted|success)/.test(x))).toEqual([]);
  });

  it("leads Scheduled with the roster's calendar of exactly three strokes", () => {
    const svg = pill(Component, "scheduled").querySelector("svg");
    expect(svg).not.toBeNull();
    const parts = Array.from(svg!.children).map((c) =>
      c.tagName.toLowerCase() === "rect"
        ? `rect ${c.getAttribute("x")},${c.getAttribute("y")} ${c.getAttribute("width")}x${c.getAttribute("height")}`
        : `${c.tagName.toLowerCase()} ${c.getAttribute("d")}`,
    );
    expect(parts).toEqual(["rect 3,6 18x15", "path M16 2v4", "path M8 2v4"]);
  });

  it("keeps the Queued clock glyph", () => {
    const d = Array.from(pill(Component, "queued").querySelectorAll("svg path")).map((p) => p.getAttribute("d"));
    expect(d).toContain("M12 7v5l3 2");
  });
});

// The roster draws Declined with a trash can and Failed with the cross. The
// application's copy draws them apart only when the open cinatra#4364 lands; the
// SDK's copy is read here.
describe("the SDK's StatusPill: Declined and Failed are drawn apart", () => {
  const paths = (status: string) =>
    Array.from(pill(SdkPill, status).querySelectorAll("svg path")).map((p) => p.getAttribute("d"));

  it("leads Declined with the roster's trash can", () => {
    expect(paths("declined")).toEqual([
      "M3 6h18",
      "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2",
      "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6",
    ]);
  });

  it("keeps Failed on the cross", () => {
    expect(paths("failed")).toEqual(["M18 6 6 18", "m6 6 12 12"]);
  });
});

// These eight states of the SDK copy keep their colour families, drawn in the
// stock badge tint. (The application copy's other states are graded by
// status-pill-drawing-conformance.test.tsx.)
describe("the SDK's StatusPill: eight other states keep their colour families", () => {
  const KEPT: Array<[string, string[]]> = [
    // The stock badge tint: the tone at --status-tint-alpha, no border.
    ["running", ["text-primary", PRIMARY_TINT, "border-transparent"]],
    ["approved", ["text-success", SUCCESS_TINT, "border-transparent"]],
    // The warning ink on the muted ground.
    ["hold", ["text-warning", "bg-muted", "border-transparent"]],
    ["needs-review", ["text-warning", "bg-muted", "border-transparent"]],
    ["idle", ["text-muted-foreground", "bg-transparent", "border-line"]],
    ["archived", ["text-muted-foreground", "bg-transparent", "border-line", "opacity-70"]],
    // Failed and Declined: the stock tint, and the solid chip in the retro
    // pack (--status-chip-*, retro.css).
    ["failed", ["text-destructive-tint-foreground", "bg-destructive-tint", "border-transparent"]],
    ["declined", ["text-destructive-tint-foreground", "bg-destructive-tint", "border-transparent"]],
  ];
  it.each(KEPT)("keeps '%s' in its family", (status, expected) => {
    expect(tokens(pill(SdkPill, status))).toEqual(expect.arrayContaining(expected));
  });
});
