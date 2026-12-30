// cinatra#6724: the page title draws the page header of the default theme in
// its files (sans, weight 600, upright, the tight title tracking of the
// text-page-title-* sizes). retro.css draws the retro title (the display face,
// italic 800) under the retro theme only.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/page-header-title-sync", () => ({
  PageHeaderTitleSync: () => null,
}));

import { PageHeader } from "@/components/page-header";
import { PageHeader as SdkPageHeader } from "../../../packages/sdk-ui/src/page-header";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const RETRO = read("packages/design/src/retro.css").replace(/\/\*[\s\S]*?\*\//g, "");

function retroRule(selector: string): string {
  const at = RETRO.indexOf(`${selector} {`);
  expect(at, `retro.css holds a rule for ${selector}`).toBeGreaterThan(-1);
  return RETRO.slice(at, RETRO.indexOf("}", at));
}

/** The opening tag of the h1 that carries the page-title slot. */
function titleTag(source: string): string {
  return /<h1\b[^>]*data-slot="page-title"[^>]*>/.exec(source)?.[0] ?? "";
}

function titleClasses(source: string): string[] {
  return (/class(?:Name)?="([^"]*)"/.exec(titleTag(source))?.[1] ?? "").split(/\s+/);
}

const TITLES: Array<[string, () => string]> = [
  ["the page header of the application", () => renderToStaticMarkup(<PageHeader title="Workspace" />)],
  ["the page header of sdk-ui", () => renderToStaticMarkup(<SdkPageHeader title="Workspace" />)],
  ["the title that the shell draws", () => read("src/components/app-shell.tsx")],
];

describe("the page title of the default theme", () => {
  it.each(TITLES)("%s: sans, weight 600, upright, with the title tracking", (_name, source) => {
    const classes = titleClasses(source());
    expect(classes).toEqual(expect.arrayContaining(["font-sans", "font-semibold", "text-page-title-lg"]));
    for (const token of ["font-display", "italic", "font-extrabold"]) expect(classes).not.toContain(token);
    // A tracking utility would replace the tracking of the size.
    expect(classes.filter((token) => token.startsWith("tracking-"))).toEqual([]);
  });

  it("each title size brings the tight title tracking", () => {
    const theme = read("packages/design/src/theme.css");
    for (const size of ["sm", "md", "lg"]) {
      expect(theme).toContain(`--text-page-title-${size}--letter-spacing: var(--title-tracking-tight);`);
    }
  });

  it("has no top margin of its own; the lift is an attribute that retro.css reads", () => {
    for (const Header of [PageHeader, SdkPageHeader]) {
      const html = renderToStaticMarkup(<Header title="Workspace" />);
      // The rule in retro.css needs both attributes on the same element.
      expect(titleTag(html)).toContain('data-optical-lift=""');
      expect(html.match(/data-optical-lift/g)).toHaveLength(1);
      expect(html).not.toContain("-mt-2");
      expect(renderToStaticMarkup(<Header title="Workspace" label="Area" />)).not.toContain("data-optical-lift");
    }
  });
});

describe("the page title of the retro theme", () => {
  it("is the display face, italic 800, and keeps the tracking of the size", () => {
    const rule = retroRule('[data-theme="retro"] [data-slot="page-title"]');
    expect(rule).toContain("font-family: var(--font-display);");
    expect(rule).toContain("font-style: italic;");
    expect(rule).toContain("font-weight: 800;");
    expect(rule).not.toContain("letter-spacing");
  });

  it("keeps the 8px lift", () => {
    expect(retroRule('[data-theme="retro"] [data-slot="page-title"][data-optical-lift]')).toContain("margin-top: -0.5rem;");
  });
});
