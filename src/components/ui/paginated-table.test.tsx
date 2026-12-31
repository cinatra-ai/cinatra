// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { compileAst } from "tailwindcss";
import { afterEach, describe, expect, it } from "vitest";

import { PaginatedTable } from "./paginated-table";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./table";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Root[] = [];

afterEach(() => {
  for (const root of mountedRoots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  document.body.innerHTML = "";
});

async function renderTable(rowCount: number, props?: React.ComponentProps<typeof PaginatedTable>) {
  const container = document.createElement("div");
  document.body.appendChild(container);

  const root = createRoot(container);
  mountedRoots.push(root);

  await act(async () => {
    root.render(
      <PaginatedTable {...props}>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {Array.from({ length: rowCount }, (_, index) => (
            <TableRow key={index} data-row="body">
              <TableCell>Row {index + 1}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </PaginatedTable>,
    );
  });

  return container;
}

function getBodyRows(container: HTMLElement): HTMLTableRowElement[] {
  return Array.from(container.querySelectorAll<HTMLTableRowElement>('tbody tr[data-row="body"]'));
}

function getVisibleBodyRows(container: HTMLElement): HTMLTableRowElement[] {
  return getBodyRows(container).filter((row) => !row.hidden);
}

function getLine(container: HTMLElement): HTMLElement {
  const line = container.querySelector<HTMLElement>('[data-slot="table-pagination"]');

  if (!line) {
    throw new Error("The line with the pages is not there");
  }

  return line;
}

function getPaginationLink(container: HTMLElement, label: string): HTMLAnchorElement {
  const link = container.querySelector<HTMLAnchorElement>(`a[aria-label="${label}"]`);

  if (!link) {
    throw new Error(`Pagination link not found: ${label}`);
  }

  return link;
}

// jsdom does no layout and generates no Tailwind utilities. So the classes of
// the rendered table are compiled with the theme of the application, and each
// rule is read at a width of the window in pixels. This reads the utility
// layer; whether the line fits and how it looks is for a browser.
type AstNode = Parameters<typeof compileAst>[0][number];
type Drawn = Record<string, string>;

const REPO = path.resolve(__dirname, "../../..");
const THEME_FILES = ["node_modules/tailwindcss/theme.css", "packages/design/src/theme.css"];

function atRule(name: string, params: string): AstNode {
  return { kind: "at-rule", name, params, nodes: [] };
}

async function compileClasses(root: HTMLElement): Promise<AstNode[]> {
  const compiler = await compileAst(
    [
      ...THEME_FILES.map((file) => atRule("@import", `"${file}"`)),
      atRule("@tailwind", "utilities"),
    ],
    {
      loadStylesheet: async (file) => ({
        path: path.join(REPO, file),
        base: REPO,
        content: readFileSync(path.join(REPO, file), "utf8"),
      }),
    },
  );
  const classes = [...root.querySelectorAll("[class]")].flatMap((element) => [...element.classList]);
  return compiler.build([...new Set(classes)]);
}

/** Whether a width in pixels meets a condition such as `(width >= 40rem)`. */
function meets(width: number, condition: string): boolean {
  const match = /^\(width (>=|<) ([\d.]+)rem\)$/.exec(condition);
  if (!match) throw new Error(`Not a width condition: ${condition}`);
  const limit = Number(match[2]) * 16;
  return match[1] === ">=" ? width >= limit : width < limit;
}

/** A class selector as an attribute selector: jsdom does not match an escaped class. */
function readable(selector: string): string {
  return selector.replace(/\.((?:\\.|[A-Za-z0-9_-])+)/g, (_, escaped: string) =>
    `[class~="${escaped.replace(/\\(.)/g, "$1")}"]`,
  );
}

function specificity(selector: string): number {
  const bare = selector.replace(/"[^"]*"/g, "");
  const attributes = bare.match(/\[|:(?!:|is|where|has|not)/g)?.length ?? 0;
  const types = bare.match(/(^|[\s>+~])[a-z]/g)?.length ?? 0;
  return attributes * 100 + types;
}

/** Every declaration of the utilities that holds on `element` at rest. */
function drawnOn(element: Element, rules: AstNode[], windowWidth: number): Drawn {
  const won = new Map<string, { value: string; weight: number }>();

  const visit = (nodes: AstNode[], selector: string) => {
    for (const node of nodes) {
      if (node.kind === "rule") {
        visit(node.nodes, selector ? node.selector.replaceAll("&", selector) : readable(node.selector));
      } else if (node.kind === "at-rule" && node.name === "@media") {
        if (node.params.startsWith("(width") && meets(windowWidth, node.params)) visit(node.nodes, selector);
      } else if (node.kind === "declaration") {
        if (!selector || node.value === undefined || node.property.startsWith("--")) continue;
        // A state (hover, focus, active) does not hold at rest.
        if (/:(hover|focus|active|disabled)|::/.test(selector) || !element.matches(selector)) continue;
        const weight = specificity(selector) + (node.important ? 1_000_000 : 0);
        if (weight >= (won.get(node.property)?.weight ?? 0)) {
          won.set(node.property, { value: node.value, weight });
        }
      } else if (node.kind === "at-rule" && node.name === "@container") {
        throw new Error(`A container query is not read here: ${node.params}`);
      }
    }
  };
  visit(rules, "");

  return Object.fromEntries([...won].map(([property, { value }]) => [property, value]));
}

const space = (steps: number) => `calc(var(--spacing) * ${steps})`;

describe("PaginatedTable", () => {
  it("does not show pagination at the 25-row threshold", async () => {
    const container = await renderTable(25);

    expect(container.querySelector('[data-slot="table-pagination"]')).toBeNull();
    expect(getVisibleBodyRows(container)).toHaveLength(25);
  });

  it("shows pagination and renders the first page for more than 25 rows", async () => {
    const container = await renderTable(26);

    expect(container.querySelector('[data-slot="table-pagination"]')).not.toBeNull();
    expect(container.textContent).toContain("1–25 of 26");
    expect(getBodyRows(container)).toHaveLength(26);
    expect(getVisibleBodyRows(container)).toHaveLength(25);
    expect(getBodyRows(container)[25]?.hidden).toBe(true);

    await act(async () => {
      getPaginationLink(container, "Go to next page").click();
    });

    expect(container.textContent).toContain("26–26 of 26");
    expect(getVisibleBodyRows(container)).toHaveLength(1);
    expect(getBodyRows(container)[25]?.hidden).toBe(false);
  });

  it("allows pagination to be disabled for non-data tables", async () => {
    const container = await renderTable(26, { pagination: false });

    expect(container.querySelector('[data-slot="table-pagination"]')).toBeNull();
    expect(getVisibleBodyRows(container)).toHaveLength(26);
  });

  it("shows the rows, then Previous and Next, and no number of pages", async () => {
    const container = await renderTable(200, { pageSize: 10 });

    expect(getLine(container).textContent).toBe("1–10 of 200PreviousNext");
    expect(container.textContent).not.toMatch(/page/i);
  });

  it.each([
    { window: 360, form: "phone", gap: 6 },
    { window: 639, form: "phone", gap: 6 },
    { window: 640, form: "wide", gap: 6 },
    { window: 1023, form: "wide", gap: 6 },
    { window: 1024, form: "wide", gap: 8 },
    { window: 1440, form: "wide", gap: 8 },
  ])(
    "gives the line its $form form with the drawn space in a window of $window px, and lets the range take a row of its own where both do not fit",
    async ({ form, gap, window }) => {
      const container = await renderTable(200, { pageSize: 10 });
      const line = getLine(container);
      const rules = await compileClasses(container);
      const [range, nav] = line.children;

      // The whole set: a class that stacks, clips or hides the line, or that
      // changes one side of its space, adds or changes an entry.
      expect(drawnOn(line, rules, window)).toEqual({
        display: "flex",
        "flex-wrap": "wrap",
        "align-items": "center",
        "justify-content": form === "phone" ? "center" : "flex-end",
        "column-gap": space(gap),
        "row-gap": space(2),
        "padding-inline": space(3),
        "padding-block": space(4),
        "border-top-style": "var(--tw-border-style)",
        "border-top-width": "1px",
        "font-size": "var(--text-xs)",
        "line-height": "var(--tw-leading, var(--text-xs--line-height))",
        "white-space": "nowrap",
      });
      // The range comes first and nothing between it and the buttons adds space.
      expect(line.children).toHaveLength(2);
      expect(range!.textContent).toBe("1–10 of 200");
      expect(drawnOn(range!, rules, window)).toEqual({
        "line-height": "1",
        color: "var(--muted-foreground)",
      });
      expect(drawnOn(nav!, rules, window)).toEqual({
        display: "flex",
        width: "auto",
        "justify-content": "flex-end",
        "margin-inline": "0",
      });
      const list = nav!.querySelector("ul")!;
      expect(drawnOn(list, rules, window)).toEqual({ display: "flex", "align-items": "center", gap: "var(--spacing)" });
      expect([...list.children].map((item) => drawnOn(item, rules, window))).toEqual([{}, {}]);

      for (const [name, text] of [["Go to previous page", "Previous"], ["Go to next page", "Next"]]) {
        const link = getPaginationLink(container, name!);
        const label = link.querySelector("span");

        expect(label?.textContent).toBe(text);
        expect(drawnOn(label!, rules, window).display).toBe(form === "phone" ? "none" : "block");
        const button = drawnOn(link, rules, window);
        expect(button.display).toBe("inline-flex");
        expect(button.height).toBe(space(8));
        // The space of the shared pagination component, the same in both forms:
        // the table adds none and sets no width.
        const box = Object.entries(button).filter(([property]) => /^(gap|margin|padding|(min-|max-)?width)/.test(property));
        expect(Object.fromEntries(box)).toEqual({
          gap: space(1.5),
          "padding-inline": space(3),
          [text === "Previous" ? "padding-left" : "padding-right"]: space(1.5),
        });
        expect(drawnOn(link.querySelector("svg")!, rules, window).display).toBeUndefined();
      }
    },
  );

  it("mutes the range alone, so Previous and Next keep the colour of the text", async () => {
    const container = await renderTable(200, { pageSize: 10 });
    const line = getLine(container);

    // On a page in the middle both buttons can be used, so none is faded.
    await act(async () => {
      getPaginationLink(container, "Go to next page").click();
    });

    const rules = await compileClasses(container);
    const frame = container.querySelector('[data-slot="table-frame"]')!;
    // The rules are read in the light theme: no class sets a text colour for the
    // dark theme alone.
    expect(line.outerHTML).not.toMatch(/dark:text-/);
    const around = [frame, line.parentElement!, line, ...line.querySelectorAll("*")];

    for (const window of [1440, 700, 360]) {
      const withColour = around.filter((element) => {
        const drawn = drawnOn(element, rules, window);
        return "color" in drawn || "opacity" in drawn;
      });

      expect(withColour).toEqual([line.querySelector('[aria-live="polite"]')]);
      expect(drawnOn(withColour[0]!, rules, window).color).toBe("var(--muted-foreground)");
    }
  });

  it("fades and disables Previous on the first page alone, and Next on the last page alone", async () => {
    const container = await renderTable(30, { pageSize: 10 });
    const states: string[][] = [];

    for (let page = 1; page <= 3; page += 1) {
      const rules = await compileClasses(container);
      const links = ["Go to previous page", "Go to next page"].map((name) => getPaginationLink(container, name));

      for (const window of [1440, 360]) {
        states.push(
          links.map((link) => {
            const { opacity, display, color, "pointer-events": pointer } = drawnOn(link, rules, window);
            return [display, color ?? "inherit", opacity ?? "1", pointer ?? "auto", link.getAttribute("aria-disabled"), link.tabIndex].join(" ");
          }),
        );
      }
      await act(async () => {
        links[1]!.click();
      });
    }

    const on = "inline-flex inherit 1 auto false 0";
    const off = "inline-flex inherit 50% none true -1";
    expect(states).toEqual([[off, on], [off, on], [on, on], [on, on], [on, off], [on, off]]);
  });

  it("separates the line with the pages from plain rows too, which draw no line of their own", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);

    await act(async () => {
      root.render(
        <PaginatedTable>
          <tbody>
            {Array.from({ length: 26 }, (_, index) => (
              <tr key={index}>
                <td>Row {index + 1}</td>
              </tr>
            ))}
          </tbody>
        </PaginatedTable>,
      );
    });

    expect(getLine(container).classList.contains("border-t")).toBe(true);
  });

  it("tells a screen reader the whole new range after a change of the page", async () => {
    const container = await renderTable(200, { pageSize: 10 });
    const region = getLine(container).querySelector('[aria-live="polite"]');

    expect(region?.getAttribute("aria-atomic")).toBe("true");

    await act(async () => {
      getPaginationLink(container, "Go to next page").click();
    });

    expect(getLine(container).querySelector('[aria-live="polite"]')).toBe(region);
    expect(region?.textContent).toBe("11–20 of 200");
  });
});
