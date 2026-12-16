import { readFileSync } from "node:fs";
import path from "node:path";
// @vitest-environment jsdom
//
// Tabs — the graded checklist for the components drawing's "Tabs" section
// (cinatra#3189, shared-primitives wave, leg 1).
//
//   pnpm exec vitest run src/components/ui/__tests__/tabs-drawing-conformance.test.tsx
//
// The section's clauses, quoted verbatim:
//
//   "underline tabs"
//   "active = indigo 2px"
//   "inactive = slate"
//   "paired with section rule"
//   "Tab labels are 13px sans, slate when inactive, indigo when selected with a
//    2px indigo underline. No pill tabs; underline only. When tabs appear under
//    a section heading, the etched paired-line rule begins to the right of the
//    last tab and stretches to the page edge — the tablist takes the left
//    portion of the row, the rule the right."
//
// ONE DEPARTURE FOUND AND FIXED (cinatra#3189, G4): the face. In the drawing's
// own vocabulary "sans" is its `--font-sans`, Archivo, commented "UI chrome",
// and every drawn tab sets `font-family: var(--font-sans)`. The application's
// Archivo token is `--font-display`. The retro stylesheet gives the label that
// face, in the application's file and in the SDK's file (packages/sdk-ui):
// both are the stock shadcn file.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { TabsListRow } from "@/components/tabs-list-row";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tabs as SdkTabs,
  TabsList as SdkTabsList,
  TabsTrigger as SdkTabsTrigger,
} from "../../../../packages/sdk-ui/src/ui/tabs";

const RETRO_CSS = readFileSync(path.join(process.cwd(), "packages/design/src/retro.css"), "utf8");
const TRIGGER = ':where([data-theme="retro"] [data-slot="tabs-trigger"])';
const LIST = ':where([data-theme="retro"] [data-slot="tabs-list"])';
const ACTIVE = ':where([data-state="active"])';
const body = (head: string) => {
  const at = RETRO_CSS.indexOf(`\n  ${head} {`);
  if (at < 0) return undefined;
  return RETRO_CSS.slice(RETRO_CSS.indexOf("{", at) + 1, RETRO_CSS.indexOf("}", at)).replace(/\s+/g, " ").trim();
};
/** The declarations of one REMAP rule of the retro stylesheet. */
const retro = (selector: string) => body(selector);
/** The declarations of the ADDITIVE rule of one slot. */
const retroBase = (slot: string) => body(`[data-theme="retro"] ${slot}`);

afterEach(cleanup);

function renderTabs(withRule = false) {
  const List = withRule ? TabsListRow : TabsList;
  const { container } = render(
    <Tabs defaultValue="all">
      <List {...(withRule ? { trailingRule: true } : {})}>
        <TabsTrigger value="all">All</TabsTrigger>
        <TabsTrigger value="agents">Agents</TabsTrigger>
      </List>
      <TabsContent value="all">Everything</TabsContent>
    </Tabs>,
  );
  const triggers = Array.from(
    container.querySelectorAll('[data-slot="tabs-trigger"]'),
  ) as HTMLElement[];
  return { container, triggers };
}

describe('clause: "Tab labels are 13px sans"', () => {
  it("sets the label at the stated 13px", () => {
    // The tabs are the stock shadcn file (cinatra#5902). The retro stylesheet
    // gives the stock classes the values of the drawing.
    expect(renderTabs().triggers[0].className).toContain("text-sm");
    expect(retro(TRIGGER + ".text-sm")).toContain("font-size: 13px;");
  });

  it("sets the label in the drawing's sans face, Archivo (the app's font-display), never mono", () => {
    const cls = renderTabs().triggers[0].className.split(/\s+/);
    expect(retroBase('[data-slot="tabs-trigger"]')).toBe("font-family: var(--font-display);");
    expect(cls).not.toContain("font-mono");
    expect(cls).not.toContain("font-sans");
  });

  it("sets the SDK copy's label in the same face", () => {
    // The SDK tabs are the stock file too, so the label has the slot and the
    // classes of the host label, and the retro rule above gives it the face.
    const { container } = render(
      <SdkTabs defaultValue="all">
        <SdkTabsList>
          <SdkTabsTrigger value="all">All</SdkTabsTrigger>
        </SdkTabsList>
      </SdkTabs>,
    );
    const sdk = container.querySelector('[data-slot="tabs-trigger"]') as HTMLElement;
    expect(sdk.className).toBe(renderTabs().triggers[0].className);
    expect(sdk.className.split(/\s+/)).not.toContain("font-mono");
  });
});

describe('clause: "active = indigo 2px" / "indigo when selected with a 2px indigo underline"', () => {
  it("draws the selected tab's underline 2px thick in the indigo", () => {
    const { triggers } = renderTabs();
    expect(triggers[0].getAttribute("data-state")).toBe("active");
    expect(triggers[0].className).toContain("group-data-horizontal/tabs:after:h-0.5");
    expect(retro(TRIGGER + ".after\\:bg-foreground" + ACTIVE + "::after")).toBe("background-color: var(--primary);");
    expect(retro(TRIGGER + ".after\\:opacity-0::after")).toBe("opacity: 1;");
  });

  it("turns the selected label indigo as well as its underline", () => {
    expect(retro(TRIGGER + ".data-active\\:text-foreground" + ACTIVE)).toBe("color: var(--primary);");
  });

  it("leaves the underline transparent — not absent — while the tab is inactive", () => {
    // A rule that appears and disappears would shift the row by 2px on every
    // selection; the track is always drawn and only its colour changes.
    expect(renderTabs().triggers[1].className).toContain("after:bg-foreground");
    expect(retro(TRIGGER + ".after\\:bg-foreground::after")).toBe("background-color: transparent;");
  });
});

describe('clause: "inactive = slate" / "slate when inactive"', () => {
  it("draws the unselected label in the muted ink", () => {
    const { triggers } = renderTabs();
    expect(triggers[1].getAttribute("data-state")).toBe("inactive");
    expect(triggers[1].className).toContain("text-muted-foreground");
  });
});

describe('clause: "underline tabs" / "No pill tabs; underline only"', () => {
  it("underlines the tablist rather than boxing it", () => {
    const { container } = renderTabs();
    const list = container.querySelector('[data-slot="tabs-list"]') as HTMLElement;
    expect(retroBase('[data-slot="tabs-list"]')).toContain("border-bottom: 1px solid var(--line);");
    expect(retro(LIST + ".bg-muted")).toBe("background-color: transparent;");
  });

  it("gives the selected tab no pill — no filled ground and no rounded chip", () => {
    // This is the clause's explicit prohibition, so it is graded as a
    // prohibition: the selected trigger must not acquire a background or a
    // corner.
    const cls = renderTabs().triggers[0].className;
    expect(cls).not.toMatch(/data-\[state=active\]:bg-/);
    expect(retro(TRIGGER + ".rounded-2xl")).toBe("border-radius: 0;");
    expect(retro(TRIGGER + ".data-active\\:bg-background" + ACTIVE)).toBe("background-color: transparent;");
  });
});

describe('clause: "paired with section rule" / "the rule begins to the right of the last tab"', () => {
  it("lays the row as tablist-left, rule-right when the surface asks for the pairing", () => {
    // cinatra#3216 implemented this as TabsListRow. The row is a two-column
    // grid — `auto` for the tablist, `1fr` for the rule — which is exactly
    // "the tablist takes the left portion of the row, the rule the right".
    const { container } = renderTabs(true);
    const row = container.querySelector(
      '[data-slot="tabs-list"]',
    )!.parentElement as HTMLElement;
    expect(row.className).toContain("grid-cols-[auto_1fr]");
    expect(container.querySelector('[data-slot="separator"]')).not.toBeNull();
  });

  it("drops the tablist's own bottom border when the trailing rule takes over", () => {
    // "never overlap a tablist with the rule, and never stack them" — the
    // tablist underline and the section rule would otherwise draw two lines.
    const { container } = renderTabs(true);
    const list = container.querySelector('[data-slot="tabs-list"]') as HTMLElement;
    expect(list.className).toContain("border-b-0");
  });

  it("draws the trailing rule as the ETCHED paired line, not a plain hairline", () => {
    const { container } = renderTabs(true);
    const rule = container.querySelector('[data-slot="separator"]') as HTMLElement;
    expect(rule.getAttribute("data-major")).toBe("true");
  });

  it("draws no rule at all when the surface did not ask for one", () => {
    const { container } = renderTabs(false);
    expect(container.querySelector('[data-slot="separator"]')).toBeNull();
  });
});
