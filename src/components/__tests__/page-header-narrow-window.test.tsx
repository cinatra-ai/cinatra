// The header in a narrow window (components page of the default theme, rule
// "The header in a narrow window"): from 640px the header is the one row and
// the rule changes nothing; below 640px the actions slot drops under the title
// block when the two do not fit in one row, starts at the title block's left
// edge 12px below it, wraps its actions onto more lines, never extends past the
// content width, and a lone over-wide action wraps its label. The rule that
// closes the header stays its last element.
//
// The shared PageHeader owns this for every page; no screen wraps its own row.
// The class contract is asserted here (the rendered geometry is measured in the
// browser by the extensions-upload spec and by the UI grade).

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/page-header-title-sync", () => ({
  PageHeaderTitleSync: () => null,
}));

import { PageHeader } from "@/components/page-header";

const action = <span data-slot="button" data-size="default">Back to Marketplace</span>;

/** The classes of the element whose class list holds `marker`. */
function classesWith(html: string, marker: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<div class="([^"]*)"/g)) {
    // The markup escapes `&` and `>` of an arbitrary variant; read them back.
    const classes = m[1].replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    if (classes.split(" ").includes(marker)) out.push(classes);
  }
  return out;
}

/** The classes a window of 640px and above applies: every class without `max-sm:`. */
function fromSm(classes: string): string {
  return classes
    .split(" ")
    .filter((c) => !c.startsWith("max-sm:"))
    .join(" ");
}

/** The classes only a window below 640px applies. */
function belowSm(classes: string): string[] {
  return classes.split(" ").filter((c) => c.startsWith("max-sm:"));
}

describe("PageHeader in a narrow window", () => {
  const html = renderToStaticMarkup(
    <PageHeader label="Extensions" title="Upload Extension" actions={action} />,
  );
  const [row] = classesWith(html, "justify-between");
  const [slot] = classesWith(html, "shrink-0");

  it("keeps every class of the row and the actions slot from 640px up", () => {
    expect(fromSm(row)).toBe("flex justify-between gap-4 items-start");
    expect(fromSm(slot)).toBe("flex shrink-0 items-center gap-3 pt-1");
  });

  it("keeps them from 640px up with the centered variant too", () => {
    const centered = renderToStaticMarkup(
      <PageHeader title="Setup" actions={<span />} align="center" />,
    );
    expect(fromSm(classesWith(centered, "justify-between")[0])).toBe(
      "flex justify-between gap-4 items-center",
    );
    expect(fromSm(classesWith(centered, "shrink-0")[0])).toBe("flex shrink-0 items-center gap-3");
  });

  it("wraps the row below 640px so the dropped actions are 12px below the title block", () => {
    // 8px line gap + the slot's own 4px `pt-1` = the first action 12px below
    // the title block. `pt-1` stays below 640px (it lines the actions up with
    // the first line of the title when both fit in one row), so the fitting
    // case is not moved.
    expect(belowSm(row)).toEqual(["max-sm:flex-wrap", "max-sm:gap-y-2"]);
    expect(slot.split(" ")).toContain("pt-1");
    expect(belowSm(slot)).not.toContain("max-sm:pt-0");
    // The slot is a flex item of the row, so a dropped slot starts at the
    // row's left edge, which is the left edge of the title block.
    expect(row.split(" ")).not.toContain("justify-end");
    expect(row.split(" ")).not.toContain("justify-center");
  });

  it("lets the slot shrink to the content width and wrap its actions below 640px", () => {
    expect(belowSm(slot)).toEqual(
      expect.arrayContaining(["max-sm:min-w-0", "max-sm:shrink", "max-sm:flex-wrap"]),
    );
  });

  it("lets a button wrap its label, at the height it has otherwise, below 640px", () => {
    const button = belowSm(slot).filter((c) => c.includes("[data-slot=button]]"));
    const names = button.map((c) => c.replace("max-sm:[&>[data-slot=button]]:", ""));
    expect(names).toEqual(
      expect.arrayContaining(["whitespace-normal", "max-w-full", "h-auto", "min-h-8"]),
    );
    // A small button keeps its own, smaller minimum height.
    expect(belowSm(slot)).toContain("max-sm:[&>[data-slot=button][data-size=sm]]:min-h-7");
  });

  it("changes nothing for a header without actions", () => {
    const bare = renderToStaticMarkup(<PageHeader title="Agents" />);
    expect(classesWith(bare, "shrink-0")).toEqual([]);
    expect(fromSm(classesWith(bare, "justify-between")[0])).toBe(
      "flex justify-between gap-4 items-start",
    );
  });

  it("keeps the rule that closes the header as its last element", () => {
    const withRule = renderToStaticMarkup(<PageHeader title="Agents" actions={action} />);
    // After the actions (the row's last child) only the closing rule follows.
    const afterActions = withRule.slice(withRule.indexOf("</span>"));
    expect(afterActions.match(/data-major/g)).toHaveLength(1);
    expect(afterActions.lastIndexOf("data-major")).toBeGreaterThan(afterActions.indexOf("</div>"));
    expect(afterActions.endsWith("</header>")).toBe(true);
    const none = renderToStaticMarkup(
      <PageHeader title="Agents" actions={action} divider={false} />,
    );
    expect(none).not.toContain("data-major");
  });
});
