// @vitest-environment jsdom
/**
 * THE RAIL'S ANATOMY, AGAINST THE RATIFIED DRAWING (cinatra#3188 items 1 & 2).
 *
 * The run-surface drawing fixes the rail's anatomy in its own stylesheet, and
 * two of its sentences were not drawn:
 *
 *   ".rail .step.upcoming .glyph, .rail .step.settled .glyph {
 *      background: rgba(92,103,121,0.4); color: var(--paper); }"
 *
 *   ".rail .sep { width: 2px; height: 8px; margin: 4px 0 4px 11px;
 *      border-radius: 1px; background: var(--line); }"
 *
 * and the drawing's own rail draws a `sep` between every pair of adjacent
 * entries.
 *
 * The first says a SETTLED entry's circle takes the SAME muted ground the
 * upcoming entry already takes — the indigo fill belongs to the entry the run
 * is on, not to the history above it. The rail drew the settled circle filled
 * instead. The second says a separator stands between entries; the rail drew
 * none at all.
 *
 * WHAT IS PINNED HERE is the reading a picture is graded on: the classes the
 * circle resolves to, and a separator element of the drawing's own measurements
 * standing between every pair of adjacent rows.
 *
 * Run:
 *   cd packages/agents && pnpm exec vitest run \
 *     src/__tests__/run-surface-rail-drawing-anatomy.test.tsx
 */
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import {
  RunSurfaceRail,
  RunSurfaceRailRow,
  runSurfaceRailIndicatorClass,
} from "../run-surface-rail";
import { RUN_PAGE_RAIL_INDICATOR_CLASS } from "../run-step-rail-extra-entry";
import { RecommendationRailStepRow } from "../recommendation-rail-step";
import type { RunSurfaceRailStep } from "../run-surface-rail-step";

afterEach(() => {
  cleanup();
});

/** The drawing's muted ground for an entry that is not the one being read. */
const MUTED_GROUND = "bg-muted-foreground/40";
/** The indigo fill, which the drawing gives the OPEN entry alone. */
const PRIMARY_FILL = "bg-primary";

const ROW_SEL = "[data-run-surface-rail-step]";
const SEP_SEL = "[data-run-surface-rail-separator]";
const COLUMN_SEL = '[data-conformance-id="run-step-rail-column"]';

function StepSurface({ name }: { name: string }) {
  return <div data-testid={`surface-${name}`}>{name}</div>;
}

/** Three entries: one settled above, the open one, one still ahead. */
function threeSteps(): RunSurfaceRailStep[] {
  return [
    {
      key: "schedule",
      row: (
        <RunSurfaceRailRow
          selectionKey="schedule"
          label="Schedule"
          displayStep={1}
          conformanceId="schedule-rail-step"
          action="open-schedule-step"
          settled
        />
      ),
      surface: <StepSurface name="schedule" />,
    },
    {
      key: "recommendation",
      row: (
        <RunSurfaceRailRow
          selectionKey="recommendation"
          label="Recommendation"
          displayStep={2}
          conformanceId="recommendation-rail-step"
          action="open-recommendation-step"
        />
      ),
      surface: <StepSurface name="recommendation" />,
    },
    {
      key: "review",
      row: (
        <RunSurfaceRailRow
          selectionKey="review"
          label="Review"
          displayStep={3}
          conformanceId="review-rail-step"
          action="open-review-step"
          reached={false}
          selectable={false}
        />
      ),
      surface: null,
    },
  ];
}

function renderRail(rail: React.ReactNode = null) {
  return render(
    <RunSurfaceRail
      steps={threeSteps()}
      rail={rail}
      detail={<StepSurface name="detail" />}
      initialSelection="recommendation"
    />,
  );
}

function rows(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>(ROW_SEL));
}

function indicatorOf(row: HTMLElement) {
  return row.querySelector<HTMLElement>("span")!;
}

describe("the settled entry's circle takes the drawing's muted ground (item 1)", () => {
  it("draws the settled circle on the muted ground, never the indigo fill", () => {
    const { container } = renderRail();
    const settled = rows(container)[0]!;

    expect(settled.getAttribute("data-run-surface-rail-settled")).toBe("true");
    const circle = indicatorOf(settled);
    expect(circle.className).toContain(MUTED_GROUND);
    expect(circle.className).not.toContain(PRIMARY_FILL);
  });

  it("gives the settled entry the SAME ground the upcoming entry already takes", () => {
    const { container } = renderRail();
    const settled = indicatorOf(rows(container)[0]!);
    const upcoming = indicatorOf(rows(container)[2]!);

    // The drawing names the two in ONE rule, so the two circles cannot part
    // company: whatever ground the upcoming entry resolves to is the settled
    // entry's ground too.
    expect(settled.className).toBe(upcoming.className);
  });

  it("keeps the indigo fill for the entry the surface is actually on", () => {
    const { container } = renderRail();
    const open = indicatorOf(rows(container)[1]!);

    expect(open.className).toContain(PRIMARY_FILL);
    expect(open.className).not.toContain(MUTED_GROUND);
  });

  it("draws the settled circle the same way on the gate step's own row", () => {
    // The recommendation gate draws its OWN row rather than the shared one, and
    // a rail whose two kinds of row disagree about the same state is two
    // vocabularies rather than one rail.
    const { container } = render(
      <RunSurfaceRail
        steps={[
          {
            key: "recommendation",
            // NO NUMERAL, ON THIS BRANCH (cinatra#3047). The Skills entry
            // draws the drawing's own glyph and consumes no numeral, so the
            // row this suite arrived with on cinatra#3188's branch — which
            // still handed it a `displayStep` — takes none here.
            row: <RecommendationRailStepRow settled />,
            surface: <StepSurface name="recommendation" />,
          },
        ]}
        detail={<StepSurface name="detail" />}
        initialSelection="recommendation"
      />,
    );
    const circle = container.querySelector<HTMLElement>(
      '[data-conformance-id="recommendation-rail-indicator"]',
    )!;
    expect(circle).not.toBeNull();
    expect(circle.className).toContain(MUTED_GROUND);
    expect(circle.className).not.toContain(PRIMARY_FILL);
  });
});

describe("a separator stands between adjacent entries (item 2)", () => {
  it("puts one separator between every pair of adjacent rows, and none at the ends", () => {
    const { container } = renderRail();
    const column = container.querySelector<HTMLElement>(COLUMN_SEL)!;
    // A row and the mark beneath it share ONE box (cinatra#3225 items 2 and 3,
    // fix leg 9) — the box the mark is centred in — so the column's own reading
    // is taken over the rows and marks it contains rather than over its direct
    // children. The order down the rail is what is pinned, and it is unchanged.
    const kinds = Array.from(column.querySelectorAll<HTMLElement>(`${SEP_SEL}, ${ROW_SEL}`)).map(
      (child) => (child.matches(SEP_SEL) ? "sep" : "row"),
    );

    expect(kinds).toEqual(["row", "sep", "row", "sep", "row"]);
  });

  it("draws the separator at the drawing's own measurements", () => {
    const { container } = renderRail();
    const sep = container.querySelector<HTMLElement>(SEP_SEL)!;

    expect(sep).not.toBeNull();
    // 2px wide, 8px tall, 1px corners, on the line token, 4px above and below
    // and indented 11px — the centre of the 24px circle beside it.
    expect(sep.className).toContain("w-0.5");
    expect(sep.className).toContain("h-2");
    expect(sep.className).toContain("rounded-[1px]");
    expect(sep.className).toContain("bg-line");
    // The 4px above and below is measured against the ROW BOXES either side, on
    // a mark that is a sibling in normal flow — the drawing's own
    // "margin: 4px 0 4px 11px" (cinatra#3225 items 2 and 3, fix leg 10). Leg 9
    // stated the same gap as a rule about the span between two circles and took
    // the mark out of the flow to hold it; on a wrapped row that put the mark
    // inside the row's own box, which the sixth proof round measured.
    expect(sep.className).toContain("!my-1");
    expect(sep.className).toContain("!ml-[11px]");
    expect(sep.className).not.toContain("absolute");
    expect(sep.className).not.toContain("!my-auto");
    // It is a mark, not a row: nothing to read out and nothing to press.
    expect(sep.getAttribute("aria-hidden")).toBe("true");
    expect(sep.textContent).toBe("");
  });

  it("separates the gate rows from the page's own rail below them", () => {
    const { container } = renderRail(<div data-testid="page-rail">steps</div>);
    const column = container.querySelector<HTMLElement>(COLUMN_SEL)!;
    const pageRail = container.querySelector<HTMLElement>('[data-testid="page-rail"]')!;
    // The mark at the join is a SIBLING of the rows either side of it (fix leg
    // 10), so it is the column's own child immediately before the page's rail.
    const before = Array.from(column.children)[
      Array.from(column.children).indexOf(pageRail) - 1
    ]!;

    expect(before.matches(SEP_SEL)).toBe(true);
  });

  it("draws no separator for a rail of one entry", () => {
    const { container } = render(
      <RunSurfaceRail
        steps={[
          {
            key: "schedule",
            row: (
              <RunSurfaceRailRow
                selectionKey="schedule"
                label="Schedule"
                displayStep={1}
                conformanceId="schedule-rail-step"
                action="open-schedule-step"
              />
            ),
            surface: <StepSurface name="schedule" />,
          },
        ]}
        detail={<StepSurface name="detail" />}
        initialSelection="schedule"
      />,
    );

    expect(container.querySelectorAll(SEP_SEL).length).toBe(0);
  });

  /**
   * ONE MARK BEFORE THE CLOSING ROW (cinatra#4114). The drawing
   * (specs/app-artifact-review.html §I, `.rail .sep`) stands exactly one mark
   * between two adjacent entries, and a row the page marks `tail` (the Review
   * forecast, the run's own record) is an entry like any other. With no page
   * rows drawn between them, the last head row and the first tail row are
   * adjacent, so one mark stands between them, never one from each side.
   */
  function closingSteps(): RunSurfaceRailStep[] {
    return threeSteps().map((step) => (step.key === "review" ? { ...step, tail: true } : step));
  }

  function railParts(container: HTMLElement, extra = "") {
    const column = container.querySelector<HTMLElement>(COLUMN_SEL)!;
    return Array.from(column.querySelectorAll<HTMLElement>(`${SEP_SEL}, ${ROW_SEL}${extra}`));
  }

  it("puts ONE separator between the last head row and the closing row when no page rows are drawn (§I)", () => {
    const { container } = render(
      <RunSurfaceRail
        steps={closingSteps()}
        rail={null}
        detail={<StepSurface name="detail" />}
        initialSelection="recommendation"
      />,
    );
    const parts = railParts(container);
    const key = (part: HTMLElement) => part.getAttribute("data-run-surface-rail-step-key");
    const lastHead = parts.findIndex((part) => key(part) === "recommendation");
    const firstTail = parts.findIndex((part) => key(part) === "review");
    const between = parts.slice(lastHead + 1, firstTail).filter((part) => part.matches(SEP_SEL));

    expect(lastHead).toBeGreaterThanOrEqual(0);
    expect(firstTail).toBeGreaterThan(lastHead);
    expect(between.length).toBe(1);
    expect(parts.map((part) => (part.matches(SEP_SEL) ? "sep" : "row"))).toEqual([
      "row",
      "sep",
      "row",
      "sep",
      "row",
    ]);
  });

  it("keeps one separator on each side of the page's own rows before the closing row (§I)", () => {
    const { container } = render(
      <RunSurfaceRail
        steps={closingSteps()}
        rail={<div data-testid="page-rail">steps</div>}
        detail={<StepSurface name="detail" />}
        initialSelection="recommendation"
      />,
    );
    const kinds = railParts(container, ', [data-testid="page-rail"]').map((part) =>
      part.matches(SEP_SEL) ? "sep" : part.matches(ROW_SEL) ? "row" : "page",
    );

    expect(kinds).toEqual(["row", "sep", "row", "sep", "page", "sep", "row"]);
  });
});

describe("the rail's own vertical rhythm is the drawing's (item 2, forward + fix leg 1)", () => {
  /**
   * The first proof round measured the separator's own box exactly right and
   * the WHITESPACE around it wrong: 7.5px above the mark and 6.5px below,
   * against the drawing's 4px and 4px.
   *
   * The drawing's rail is two boxes and nothing else between them:
   *
   *   ".rail .step { ... padding: 2px 0; ... }"
   *   ".rail .sep { width: 2px; height: 8px; margin: 4px 0 4px 11px; ... }"
   *
   * so an entry's box is the 24px circle with 2px above and below it — 28px —
   * and the only whitespace between two entries is the mark's own 4px and 4px.
   *
   * The rail's row is the design-system `Button`, whose base draws a 1px
   * TRANSPARENT border on every side. That border is invisible and it is still
   * in the box: it made each row 30px where the drawing's step is 28px, and it
   * put an extra pixel of whitespace above and below every mark — the surplus
   * the round measured. Nothing about the row's own padding was wrong, so the
   * fix is the box: the rail row carries no border, exactly as the drawing's
   * `.rail .step` carries none.
   *
   * The row keeps its focus indicator: the base's `focus-visible:ring-3` ring
   * is what draws focus on this control, and it is untouched.
   */
  it("gives the rail row the drawing's own step box — no border in it", () => {
    const { container } = renderRail();

    for (const row of rows(container)) {
      // Red before the fix: the Button base's `border border-transparent`
      // survives into the row and inflates the box by 1px above and below.
      expect(row.className).not.toMatch(/(?:^|\s)border(?:\s|$)/);
      expect(row.className).toContain("border-0");
      // The 2px above and below the circle the drawing's `.rail .step` carries.
      expect(row.className).toContain("py-0.5");
    }
  });

  it("keeps that box on a row that cannot be opened", () => {
    // The rail draws two row classes — one for a row that opens a step and one
    // for a row that does not — and a rhythm only one of them holds is not the
    // rail's rhythm.
    const { container } = renderRail();
    const closed = rows(container)[2]!;

    expect(closed.getAttribute("data-run-surface-rail-reached")).toBe("false");
    expect(closed.className).not.toMatch(/(?:^|\s)border(?:\s|$)/);
    expect(closed.className).toContain("border-0");
  });

  it("adds no spacing of the column's own on top of the mark's", () => {
    // The whole gap between two entries lives INSIDE the mark. A column gap
    // would stack on top of it and space the rail at more than the drawing's
    // rhythm.
    const { container } = renderRail();
    const column = container.querySelector<HTMLElement>(COLUMN_SEL)!;

    expect(column.className).not.toMatch(/(?:^|\s)gap-/);
    expect(column.className).not.toMatch(/(?:^|\s)space-y-/);
  });
});

describe("the muted ground is the system's token, and the gap to the drawing's literal is named (item 4)", () => {
  /**
   * The first proof round measured the upcoming entry's ground at four tenths
   * of the shared muted ink where the drawing's own rule computes one unit
   * away per channel:
   *
   *   ".rail .step.upcoming .glyph, .rail .step.settled .glyph {
   *      background: rgba(92,103,121,0.4); color: var(--paper); }"
   *
   * The ink the rail draws is the design system's own muted token -- `--muted-foreground`
   * is `#5a6477` = rgb(90,100,119) -- so the two compose one unit apart and the
   * difference is imperceptible. The token is KEPT and the gap is named: a rail
   * that hard-coded the drawing's literal would be the one element on the page
   * that stopped following the theme, where the drawing's own rule reads the
   * paper through a token for exactly the same reason.
   */
  it("draws both muted states from the token, never from a hard-coded colour", () => {
    const { container } = renderRail();

    for (const row of rows(container)) {
      const circle = indicatorOf(row);
      expect(circle.className).not.toMatch(/rgba?\(/);
      expect(circle.className).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    }

    // The one rule, in both of the states the drawing names, from one token.
    expect(runSurfaceRailIndicatorClass(false)).toContain(MUTED_GROUND);
    expect(runSurfaceRailIndicatorClass(true, true)).toContain(MUTED_GROUND);
    expect(RUN_PAGE_RAIL_INDICATOR_CLASS).not.toMatch(/rgba?\(|#[0-9a-fA-F]{3,8}/);
  });
});
