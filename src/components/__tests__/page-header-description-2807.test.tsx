// cinatra#2807 fix leg 5 — the page header's description is ONE line.
//
// The ratified components drawing gives the page header exactly this: "An
// optional mono uppercase kicker label sits above the h1, an optional one-line
// description below it." The fourth proof round graded the project landing's
// header description wrapping onto a second line, so the shared component —
// which every scope header and every other page in the product goes through —
// clamps it to the one line the drawing draws, rather than each caller
// shortening its own string.

import * as React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/page-header-title-sync", () => ({
  PageHeaderTitleSync: () => null,
}));

import { PageHeader } from "@/components/page-header";

/** A description as long as the one the project landing carries. */
const LONG =
  "Project in Northwind Analytics — the dashboards, assistants, agents, artifacts and skills that live in this project.";

function descriptionClasses(html: string): string {
  const match = html.match(/<p data-slot="page-description" class="([^"]*)">Project in/);
  if (!match) throw new Error(`no description paragraph in: ${html}`);
  return match[1];
}

describe("PageHeader description (#2807 — the drawing's one-line description)", () => {
  it("clamps the description to a single line", () => {
    const html = renderToStaticMarkup(
      <PageHeader label="Project" title="Q3 Outbound" description={LONG} />,
    );
    expect(descriptionClasses(html)).toContain("line-clamp-1");
  });

  it("clamps it on every scope header, not only the one that was graded", () => {
    for (const label of ["Organization", "Team", "Project", "Personal"]) {
      const html = renderToStaticMarkup(
        <PageHeader label={label} title="Scope" description={LONG} />,
      );
      expect(descriptionClasses(html)).toContain("line-clamp-1");
    }
  });

  it("still renders the description text itself, and none where there is none", () => {
    const withDesc = renderToStaticMarkup(
      <PageHeader title="Q3 Outbound" description={LONG} />,
    );
    expect(withDesc).toContain("Project in Northwind Analytics");
    const without = renderToStaticMarkup(<PageHeader title="Q3 Outbound" />);
    expect(without).not.toContain("line-clamp-1");
  });
});

// The page header of the default theme draws the description in the
// foreground colour (the components drawing: "color: var(--foreground)"). The
// retro pack keeps the muted description: retro.css holds that rule on the
// `page-description` slot.
describe("PageHeader description colour", () => {
  it("draws the description in the foreground colour, on the page-description slot", () => {
    const html = renderToStaticMarkup(<PageHeader title="Connectors" description={LONG} />);
    const classes = descriptionClasses(html).split(/\s+/);
    expect(classes).toContain("text-foreground");
    expect(classes).not.toContain("text-muted-foreground");
  });

  it("keeps the muted description in the retro pack", () => {
    const retro = readFileSync(resolve(process.cwd(), "packages/design/src/retro.css"), "utf8");
    expect(retro).toMatch(/\[data-theme="retro"\] \[data-slot="page-description"\] \{\s*color: var\(--muted-foreground\);\s*\}/);
  });

  it("the package PageHeader draws the same description", () => {
    const sdk = readFileSync(resolve(process.cwd(), "packages/sdk-ui/src/page-header.tsx"), "utf8");
    const p = sdk.match(/<p data-slot="page-description" className="([^"]+)">/);
    expect(p).not.toBeNull();
    expect(p![1].split(/\s+/)).toContain("text-foreground");
    expect(p![1].split(/\s+/)).not.toContain("text-muted-foreground");
  });
});
