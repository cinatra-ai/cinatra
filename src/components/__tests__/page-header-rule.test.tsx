/** @vitest-environment jsdom */

/**
 * No line stands under the title of a page in the default theme. The retro
 * theme keeps its line: `retro.css` shows the part that the page hides.
 *
 * Read: the line of both page headers (application and SDK), with the class
 * `hidden` on the part that holds it, and the value that `retro.css` gives
 * `display` on that part. The pages that draw their own title hold the same
 * part; `scope-assignment-page-2814.test.tsx` reads one of them.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cssRules, holdsFor } from "@/app/__tests__/css-rules";
import { PageHeader } from "@/components/page-header";
import { PageHeader as SdkPageHeader } from "@cinatra-ai/sdk-ui";

vi.mock("@/components/page-header-title-sync", () => ({ PageHeaderTitleSync: () => null }));

afterEach(cleanup);

const LINES = ".divider-etched, hr, [data-slot=separator], [class*=border]";

describe("the line under the title of a page", () => {
  it.each([
    ["application", PageHeader],
    ["SDK", SdkPageHeader],
  ])("the header of the %s hides it, and draws no other line", (_name, Header) => {
    const { container } = render(<Header title="Agents" description="All agents." />);
    const parts = container.querySelectorAll('[data-slot="page-header-rule"]');
    expect(parts).toHaveLength(1);
    expect(parts[0]!.classList.contains("hidden")).toBe(true);
    const lines = [...container.querySelectorAll(LINES)];
    expect(lines).toHaveLength(1);
    expect(lines[0]!.parentElement).toBe(parts[0]);
  });

  it.each([
    ["application", PageHeader],
    ["SDK", SdkPageHeader],
  ])("the header of the %s holds no line when the page says so", (_name, Header) => {
    const { container } = render(<Header title="Agents" divider={false} />);
    expect(container.querySelectorAll(`${LINES}, [data-slot="page-header-rule"]`)).toHaveLength(0);
  });

  it.each([
    ["retro", ["block"]],
    ["neutral", []],
  ])("the sheet of the retro theme, in the theme %s, gives it the display %j", (theme, display) => {
    const { container } = render(<div data-theme={theme}><PageHeader title="Agents" /><SdkPageHeader title="Agents" /></div>);
    // Outside every layer: only there a rule wins against the utility `hidden` at each specificity.
    const rules = cssRules("packages/design/src/retro.css").filter((rule) => rule.within.length === 0);
    for (const part of container.querySelectorAll('[data-slot="page-header-rule"]')) {
      expect(rules.filter((rule) => holdsFor(rule, part)).flatMap((rule) => rule.declarations.get("display") ?? [])).toEqual(display);
    }
  });
});
