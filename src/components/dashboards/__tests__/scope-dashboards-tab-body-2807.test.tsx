// @vitest-environment jsdom
//
// cinatra#2807 fix leg 3 — the Dashboards tab BODY, held to the ratified
// drawing's Dashboards-tab section sentence by sentence.
//
// The third proof round graded the body absent or replaced on four of the five
// scopes. Every assertion below quotes the sentence it locks:
//
//   - The caption names the entity in body text.
//   - "On a personal scope the tab shows the acting user's own dashboards" —
//     drawn with the caption "The dashboards you own."
//   - "a personal user scope and the whole-workspace scope are not add-to-scope
//     targets — they carry no Add".
//   - "Add dashboard and every row's Remove appear only to a principal who may
//     write (manage) this scope's Dashboards collection … Suppression, not a
//     disabled control".
//   - "Each row carries a leading dashboard glyph, the dashboard name, the
//     updated time, and an Open affordance … no row repeats a Dashboards type
//     label … there is no Home or Listed badge."
//   - "The panel sits inside the tab body: no bespoke panel, and no page-wide
//     dashed frame" (the Application Design page's Workspace section).
//   - the empty reading: "No dashboards in this scope yet".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) =>
    createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}));

import { Button } from "@/components/ui/button";
import {
  ScopeDashboardsTab,
  ScopeDashboardsTabError,
} from "@/components/dashboards/scope-dashboards-tab";
import { ScopeAddDashboardButton } from "@/components/dashboards/scope-add-dashboard-button";
import { ScopeAddSourcesProvider } from "@/components/dashboards/scope-add-sources";
import { WorkspaceAddDashboardButton } from "@/components/dashboards/workspace-add-dashboard-button";
import type {
  ScopeDashboardsTabData,
  ScopeDashboardTabRow,
  ScopeReferenceSource,
} from "@/components/dashboards/scope-dashboards-contract";

afterEach(cleanup);

const ROW: ScopeDashboardTabRow = {
  dashboardId: "d1",
  name: "Pipeline health — Q3",
  metaLine: "updated 20 minutes ago",
  relation: "home",
  canonicalHref: "/dashboards/d1",
  canRemove: false,
};

function data(over: Partial<ScopeDashboardsTabData> = {}): ScopeDashboardsTabData {
  return { scopeKind: "team", rows: [], canManage: false, ...over };
}

describe("the drawn caption", () => {
  it("names the entity in a 14px foreground caption", () => {
    render(
      <ScopeDashboardsTab
        data={data()}
        caption={{ kind: "entity", entityLabel: "Team: Growth" }}
      />,
    );
    const caption = screen.getByTestId("scope-dashboards-caption");
    expect(caption.className).toContain("text-scope-caption");
    expect(caption.className).toContain("text-foreground");
    expect(caption.className).not.toContain("font-semibold");
    expect(caption.tagName).toBe("P");
    expect(caption.textContent).toBe("The dashboards in Team: Growth.");
    const entity = caption.querySelector("b");
    expect(entity?.textContent).toBe("Team: Growth");
    expect(entity?.className).toContain("font-medium text-foreground");
    // The kind-named heading the third round graded is gone.
    expect(document.querySelector("h2")).toBeNull();
    expect(caption.textContent).not.toContain("Dashboards in this team");
  });

  it("reads 'The dashboards you own.' on the personal scope", () => {
    render(<ScopeDashboardsTab data={data({ scopeKind: "personal" })} caption={{ kind: "own" }} />);
    expect(screen.getByTestId("scope-dashboards-caption").textContent).toBe(
      "The dashboards you own.",
    );
  });
});

describe("the Add affordance", () => {
  it("sits in the caption row where the drawing puts it", () => {
    render(
      <ScopeDashboardsTab
        data={data({ canManage: true })}
        caption={{ kind: "entity", entityLabel: "Team: Growth" }}
        add={<Button type="button">Add dashboard</Button>}
      />,
    );
    const caption = screen.getByTestId("scope-dashboards-caption");
    const add = screen.getByRole("button", { name: "Add dashboard" });
    expect(caption.parentElement).toBe(add.parentElement);
  });

  it("is ABSENT — never disabled — where the scope carries no Add", () => {
    render(<ScopeDashboardsTab data={data({ scopeKind: "personal" })} caption={{ kind: "own" }} />);
    expect(screen.queryByRole("button", { name: /add dashboard/i })).toBeNull();
    expect(document.querySelector("button[disabled]")).toBeNull();
  });
});

describe("the body's frame", () => {
  it("grows no page-wide dashed frame — only the empty panel is dashed", () => {
    const { container } = render(
      <ScopeDashboardsTab
        data={data()}
        caption={{ kind: "entity", entityLabel: "Workspace" }}
      />,
    );
    const dashed = container.querySelectorAll("[class*='border-dashed']");
    expect(dashed.length).toBe(1);
    expect(dashed[0]).toBe(screen.getByTestId("scope-dashboards-empty"));
    const section = container.querySelector("[data-conformance-id='scope-dashboards-tab']");
    expect(section?.className).not.toContain("border-dashed");
  });

  it("renders the drawn empty reading, and never the manager sentence where there is no manager", () => {
    // Personal since cinatra#2811: the amended drawing gives the workspace the
    // reference half of Add, so personal is the one scope with no manager.
    render(<ScopeDashboardsTab data={data({ scopeKind: "personal" })} caption={{ kind: "own" }} />);
    expect(screen.getByText("No dashboards in this scope yet")).toBeTruthy();
    expect(document.body.textContent).not.toContain("A manager can");
  });
});

describe("the ORGANIZATION scope draws the whole drawn body (fix leg 5)", () => {
  // The fourth proof round graded this cell at 11 of 16: the organization
  // landing drew no tab body at all. The landing's own wiring is fixed at the
  // screen (see the screens suite); this locks WHAT that body must read once it
  // renders — the drawing gives an organization the same body it gives a team,
  // with the entity named in the caption and the manager's Add in that row.
  it("names the organization in the caption, over the drawn empty reading, with the Add in the caption row", () => {
    render(
      <ScopeDashboardsTab
        data={data({ scopeKind: "organization", canManage: true })}
        caption={{ kind: "entity", entityLabel: "Organization: Acme Inc" }}
        add={<Button type="button">Add dashboard</Button>}
      />,
    );
    const caption = screen.getByTestId("scope-dashboards-caption");
    expect(caption.textContent).toBe(
      "The dashboards in Organization: Acme Inc.",
    );
    expect(caption.querySelector("b")?.textContent).toBe(
      "Organization: Acme Inc",
    );
    const add = screen.getByRole("button", { name: "Add dashboard" });
    expect(caption.parentElement).toBe(add.parentElement);
    const empty = screen.getByTestId("scope-dashboards-empty");
    expect(empty.className).toContain("border-dashed");
    expect(empty.textContent).toBe(
      "No dashboards in this scope yetA manager can Add an existing dashboard, or create one that homes here.",
    );
    // Leaf text below the tablist is exactly what the round found missing.
    expect(document.body.textContent).toContain(
      "No dashboards in this scope yet",
    );
  });
});

describe("the empty block, at the drawn type step and under the drawing's own suppression rule (fix leg 5)", () => {
  it("draws the headline one step over the helper, at the drawn sizes", () => {
    render(
      <ScopeDashboardsTab
        data={data({ scopeKind: "team" })}
        caption={{ kind: "entity", entityLabel: "Team: Growth" }}
      />,
    );
    const headline = screen.getByText("No dashboards in this scope yet");
    expect(headline.className).toContain("text-scope-empty-title");
    expect(headline.className).toContain("font-medium");
    expect(headline.className).toContain("text-foreground");
    const helper = screen.getByText(/an existing dashboard, or create one/);
    expect(helper.className).toContain("text-scope-empty-help");
    expect(helper.className).not.toContain("font-semibold");
    expect(helper.className).toContain("text-muted-foreground");
    expect(helper.className).toContain("mt-1.25");
    expect(helper.querySelector("b")?.className).toContain("font-medium text-foreground");
    // The two steps are distinct — the round graded them equal.
    expect(headline.className).not.toContain("text-scope-empty-help");
    expect(helper.className).not.toContain("text-scope-empty-title");
  });

  // "a personal user scope and the whole-workspace scope are not add-to-scope
  // targets — they carry no Add, so add-to-scope is the three shared scopes
  // only", and §IX.2: "Suppression, not a disabled control: a management action
  // the member cannot take is not rendered." A helper sentence whose whole
  // subject is an Add this scope does not offer is that same unavailable action
  // in prose, so it is not rendered either — the headline stands alone.
  // AMENDED by cinatra#2811: the drawing's §IX.1 now reads "a personal scope
  // keeps its landed shape, Create new and the installed catalog only, with no
  // reference section, so the reference half of Add dashboard is the three
  // shared scopes and the workspace". The workspace therefore joins the scopes
  // that offer an Add, below; personal alone keeps the bare headline.
  it.each(["personal"] as const)(
    "on %s the headline stands ALONE inside the dashed container — no helper sentence at all",
    (scopeKind) => {
      render(
        <ScopeDashboardsTab
          data={data({ scopeKind })}
          caption={{ kind: "own" }}
        />,
      );
      const empty = screen.getByTestId("scope-dashboards-empty");
      expect(empty.textContent).toBe("No dashboards in this scope yet");
      expect(empty.querySelectorAll("p").length).toBe(1);
      expect(empty.className).toContain("border-dashed");
      // Neither the drawn manager sentence nor the invented substitute.
      expect(document.body.textContent).not.toContain("A manager can");
      expect(document.body.textContent).not.toContain(
        "Dashboards homed or listed here will appear on this tab.",
      );
    },
  );

  // On a scope that DOES offer an Add the drawing's one helper sentence is the
  // reading, verbatim — it is third-person prose about what a manager can do,
  // not a control, so it does not depend on this viewer's own authority.
  it.each(["team", "project", "organization", "workspace"] as const)(
    "on %s the drawn manager sentence renders verbatim, even for a read-only member",
    (scopeKind) => {
      render(
        <ScopeDashboardsTab
          data={data({ scopeKind, canManage: false })}
          caption={{ kind: "entity", entityLabel: "Team: Growth" }}
        />,
      );
      const empty = screen.getByTestId("scope-dashboards-empty");
      expect(empty.textContent).toBe(
        "No dashboards in this scope yetA manager can Add an existing dashboard, or create one that homes here.",
      );
      expect(empty.textContent).not.toContain(
        "Dashboards homed or listed here will appear on this tab.",
      );
    },
  );
});

describe("row anatomy", () => {
  it("draws the glyph, the name, the updated time and Open — and no relation badge", () => {
    const { container } = render(
      <ScopeDashboardsTab
        data={data({ rows: [ROW] })}
        caption={{ kind: "entity", entityLabel: "Team: Growth" }}
      />,
    );
    expect(screen.getByText("Pipeline health — Q3")).toBeTruthy();
    expect(screen.getByText("updated 20 minutes ago")).toBeTruthy();
    const open = screen.getByRole("link", { name: "Open" });
    expect(open.getAttribute("href")).toBe("/dashboards/d1");
    // The tab POINTS: no dashboard is rendered inline, and no row advertises
    // where the dashboard lives.
    expect(container.textContent).not.toContain("Listed");
    expect(container.textContent).not.toContain("home:");
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });
});

describe("the look of each part, in the default theme and in the retro theme", () => {
  /** The list, the empty box, the workspace caption, the error with Retry and
   *  the two Add buttons. */
  function renderEveryState() {
    const caption = { kind: "entity", entityLabel: "Team: Growth" } as const;
    return render(
      <>
        <ScopeAddSourcesProvider scopeLabel="Team: Growth" reference={{} as ScopeReferenceSource}>
          <ScopeDashboardsTab
            data={data({ rows: [ROW] })}
            caption={caption}
            add={<ScopeAddDashboardButton />}
          />
        </ScopeAddSourcesProvider>
        <ScopeDashboardsTab data={data({ rows: [] })} caption={caption} />
        <div data-testid="workspace-tab">
          <ScopeDashboardsTab
            data={data({ rows: [ROW] })}
            caption={{ kind: "workspace" }}
            add={
              <WorkspaceAddDashboardButton
                createDashboard={async () => ({ ok: true }) as never}
                reference={null}
              />
            }
          />
        </div>
        <ScopeDashboardsTabError onRetry={() => {}} />
      </>,
    ).container;
  }

  // Every retro rule of the tab, by the part it draws.
  const RETRO: Record<string, Record<string, string>> = {
    '[data-slot="scope-caption"]': { "font-size": "13px", color: "var(--muted-foreground)" },
    '[data-slot="scope-caption"] b': { "font-weight": "600" },
    '[data-slot="scope-name"]': { "font-weight": "600" },
    '[data-slot="scope-meta"]': { "margin-top": "calc(var(--spacing) * 0.5)" },
    '[data-slot="scope-icon"]': {
      color: "var(--primary)",
      "background-color": "color-mix(in oklab, var(--primary) 10%, transparent)",
    },
    '[data-slot="scope-list"]': {
      "border-radius": "var(--radius-lg)", "border-color": "var(--line)", "background-color": "var(--card)",
    },
    '[data-slot="scope-list"] > li': { "border-color": "var(--line)" },
    '[data-slot="scope-empty"]': { "border-radius": "var(--radius-lg)", "border-color": "var(--line)" },
    '[data-slot="scope-empty"] b': { "font-weight": "600" },
    '[data-slot="scope-empty"] p:first-child': { "font-weight": "600", "font-size": "12.5px" },
    '[data-slot="scope-empty"] p + p': { "font-size": "11px", "margin-top": "calc(var(--spacing) * 1.5)" },
    '[data-slot="scope-error"]': {
      "border-radius": "var(--radius-lg)",
      "border-color": "color-mix(in oklab, var(--destructive) 40%, transparent)",
      "background-color": "color-mix(in oklab, var(--destructive) 5%, transparent)",
    },
    '[data-slot="scope-error"] p': { "font-weight": "600", "font-size": "var(--text-xs)", "line-height": "var(--tw-leading, var(--text-xs--line-height))" },
    '[data-slot="scope-error"] [data-slot="button"]': {
      height: "calc(var(--spacing) * 7)", "margin-top": "calc(var(--spacing) * 2)",
      "padding-inline": "calc(var(--spacing) * 2.5)", "font-size": "0.8rem", "line-height": "var(--tw-leading, inherit)",
      "border-radius": "min(var(--radius-md), 12px)",
    },
    '[data-slot="scope-add"] > [data-slot="button"]': {
      height: "calc(var(--spacing) * 7)", gap: "var(--spacing)",
      "padding-left": "calc(var(--spacing) * 1.5)", "font-size": "0.8rem", "line-height": "var(--tw-leading, inherit)",
      "border-radius": "min(var(--radius-md), 12px)",
    },
    '[data-slot="scope-add"] > [data-slot="button"] svg': {
      width: "calc(var(--spacing) * 3.5)", height: "calc(var(--spacing) * 3.5)",
    },
  };

  /** Each retro rule of the tab in the style sheet, by its part. */
  function retroRules(source = readFileSync(join(process.cwd(), "packages/design/src/retro.css"), "utf8")) {
    const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
    const pack = '[data-theme="retro"] ';
    const rules: typeof RETRO = {};
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      for (const selector of selectors.split(",").map((part) => part.trim())) {
        if (!selector.includes('[data-slot="scope-')) continue;
        const values = body.split(";").map((line) => line.trim()).filter(Boolean)
          .map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]);
        // Another form of the pack condition stays whole, so it matches no key of RETRO.
        const part = selector.startsWith(pack) ? selector.slice(pack.length) : selector;
        rules[part] = { ...rules[part], ...Object.fromEntries(values) };
      }
    }
    return rules;
  }

  // The style sheet writes the pack condition in more than one form. A rule of
  // the tab in any of them is read, so it cannot set a value past these tests.
  it.each([
    ':where([data-theme="retro"]) [data-slot="scope-name"]',
    ':where([data-theme="retro"] [data-slot="scope-name"]).text-sm',
    ':is(.cinatra, :where(:root[data-theme="retro"]:not([data-mode="dark"]))) [data-slot="scope-name"]',
  ])("reads a retro rule written as %s", (selector) => {
    expect(Object.values(retroRules(`${selector} {\n  font-size: 14px;\n}`))).toEqual([{ "font-size": "14px" }]);
  });

  it("has every retro rule, and each one finds its part", () => {
    expect(retroRules()).toEqual(RETRO);
    const page = renderEveryState();
    for (const part of Object.keys(RETRO)) expect(page.querySelector(part), part).not.toBeNull();
  });

  // Every other size follows the browser's font size through the scale of the theme.
  // These are the retro theme's own: three texts in pixels, and the text and the corner's limit of its small button
  // (Add and Retry).
  it("has no fixed size in a retro rule but those the retro theme had", () => {
    const fixed = Object.entries(retroRules()).flatMap(([part, values]) =>
      Object.entries(values).filter(([, value]) => /[\d.](?:px|rem|em|pt)\b/.test(value)).map(([name, value]) => `${part} ${name}: ${value}`),
    );
    expect(fixed.sort()).toEqual([
      '[data-slot="scope-add"] > [data-slot="button"] border-radius: min(var(--radius-md), 12px)',
      '[data-slot="scope-add"] > [data-slot="button"] font-size: 0.8rem',
      '[data-slot="scope-caption"] font-size: 13px',
      '[data-slot="scope-empty"] p + p font-size: 11px',
      '[data-slot="scope-empty"] p:first-child font-size: 12.5px',
      '[data-slot="scope-error"] [data-slot="button"] border-radius: min(var(--radius-md), 12px)',
      '[data-slot="scope-error"] [data-slot="button"] font-size: 0.8rem',
    ]);
  });

  it.each([
    ['[data-slot="scope-caption"]', "m-0 min-w-0 flex-1 text-scope-caption text-foreground"],
    ['[data-slot="scope-caption"] b', "font-medium text-foreground"],
    ['[data-testid="workspace-tab"] [data-slot="scope-caption"] b', "font-medium text-foreground"],
    ['[data-slot="scope-list"]', "divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface-strong"],
    ['[data-slot="scope-icon"]', "grid size-[34px] flex-none place-items-center rounded-lg bg-surface-muted text-muted-foreground"],
    ['[data-slot="scope-name"]', "text-sm font-medium text-foreground"],
    ['[data-slot="scope-meta"]', "mt-0.75 text-xs text-muted-foreground"],
    ['[data-slot="scope-empty"]', "rounded-2xl border border-dashed border-border px-3 py-[18px] text-center"],
    ['[data-slot="scope-empty"] p:first-child', "text-scope-empty-title font-medium text-foreground"],
    ['[data-slot="scope-empty"] p + p', "mx-auto mt-1.25 max-w-sm text-scope-empty-help text-muted-foreground"],
    ['[data-slot="scope-empty"] b', "font-medium text-foreground"],
    ['[data-slot="scope-error"]', "rounded-2xl border border-destructive/34 bg-destructive/6 px-3 py-3.5 text-center"],
    ['[data-slot="scope-error"] p', "text-sm font-medium text-foreground"],
  ])("draws %s with the default classes and no other", (part, classes) => {
    const drawn = Array.from(renderEveryState().querySelector(part)?.classList ?? []);
    expect(drawn.sort()).toEqual(classes.split(" ").sort());
  });

  it("draws both Add buttons at the default button size", () => {
    const buttons = renderEveryState().querySelectorAll('[data-slot="scope-add"] > [data-slot="button"]');
    expect(buttons.length).toBe(2);
    for (const button of buttons) {
      expect(button.getAttribute("data-size")).toBe("default");
      expect(button.classList.contains("h-8")).toBe(true);
    }
  });

  // jsdom lays nothing out: the classes that make the row break are held here.
  // The name has a width to start from, so the row's controls take a new line
  // before they squeeze the name or lie over it.
  it("lets a row's controls flow to a new line, in both themes", () => {
    const name = renderEveryState().querySelector('[data-slot="scope-name"]')?.parentElement;
    expect(name?.className).toBe("min-w-0 flex-[1_1_9rem] break-words");
    const row = Array.from(name?.parentElement?.classList ?? []);
    expect(row).toEqual(expect.arrayContaining(["flex", "flex-wrap"]));
  });

  // A name may be one long word, which has to break inside its column.
  it("breaks a long word of a name inside the text column", () => {
    const long = "P".repeat(40);
    render(<ScopeDashboardsTab data={data({ rows: [{ ...ROW, name: long }] })} caption={{ kind: "own" }} />);
    const column = screen.getByText(long).parentElement;
    expect(column?.classList.contains("break-words")).toBe(true);
    expect(column?.classList.contains("min-w-0")).toBe(true);
  });

  it("draws Retry as the extra small button", () => {
    const drawn = Array.from(renderEveryState().querySelector('[data-slot="scope-error"] [data-slot="button"]')?.classList ?? []);
    expect(drawn).toEqual(expect.arrayContaining("mt-2.25 h-6 gap-1 px-2.5 text-xs rounded-2xl".split(" ")));
  });
});
