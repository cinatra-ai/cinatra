// @vitest-environment jsdom

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { compile } from "tailwindcss";
import { afterEach, describe, expect, it } from "vitest";

import { PaginatedTable } from "./paginated-table";
import {
  TableBody,
  TableCell,
  TableFooter,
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

async function renderTable(
  rowCount: number,
  props?: React.ComponentProps<typeof PaginatedTable>,
  footer?: string,
) {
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
        {footer ? (
          <TableFooter>
            <TableRow>
              <TableCell>{footer}</TableCell>
            </TableRow>
          </TableFooter>
        ) : null}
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

const NO_OWN_LINE = "[&_tr[data-last-shown]]:border-b-0!";

// The row draws no line: it carries the mark that the frame's class reads.
function drawsNoLine(row: HTMLTableRowElement | undefined): boolean {
  const frame = row?.closest('[data-slot="table-frame"]');

  return Boolean(row?.hasAttribute("data-last-shown") && frame?.classList.contains(NO_OWN_LINE));
}

// The one line above the pages is drawn by the line with the pages. So the last
// row shown draws none, and every row before it keeps its own.
function expectOneLineAboveThePages(container: HTMLElement) {
  const shown = getVisibleBodyRows(container);

  expect(getLine(container).classList.contains("border-t")).toBe(true);
  expect(drawsNoLine(shown.at(-1))).toBe(true);
  for (const row of shown) {
    expect(row.classList.contains("border-b")).toBe(true);
  }
  for (const row of shown.slice(0, -1)) {
    expect(drawsNoLine(row)).toBe(false);
  }
  expect(shown[0]?.parentElement?.classList.contains("[&_tr:last-child]:border-0")).toBe(true);
}

function getPaginationLink(container: HTMLElement, label: string): HTMLAnchorElement {
  const link = container.querySelector<HTMLAnchorElement>(`a[aria-label="${label}"]`);

  if (!link) {
    throw new Error(`Pagination link not found: ${label}`);
  }

  return link;
}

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
  });

  it("keeps one line with the pages, centred on a phone and at the right from there on", async () => {
    const container = await renderTable(200, { pageSize: 10 });
    const classes = getLine(container).classList;

    expect([...classes]).toEqual(
      expect.arrayContaining(["flex", "items-center", "justify-center", "sm:justify-end", "whitespace-nowrap"]),
    );
    expect(classes.contains("flex-col")).toBe(false);
  });

  it("draws exactly one line between the last row shown and the pages, on every page", async () => {
    const container = await renderTable(26);

    expectOneLineAboveThePages(container);

    await act(async () => {
      getPaginationLink(container, "Go to next page").click();
    });

    expectOneLineAboveThePages(container);

    await act(async () => {
      getPaginationLink(container, "Go to previous page").click();
    });

    expectOneLineAboveThePages(container);
  });

  it("gives a row its own line back when it is no longer the last one shown", async () => {
    const container = await renderTable(26);

    await act(async () => {
      getPaginationLink(container, "Go to next page").click();
    });

    expect(drawsNoLine(getBodyRows(container)[24])).toBe(false);
  });

  it("draws the line above the pages for plain rows, which draw none", async () => {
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

  it("keeps the line of the last row above a table footer", async () => {
    const container = await renderTable(26, undefined, "Total");

    expect(getLine(container).classList.contains("border-t")).toBe(true);
    expect(drawsNoLine(getVisibleBodyRows(container).at(-1))).toBe(false);
  });

  it("does not take the footer of a table inside a cell for its own", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);

    await act(async () => {
      root.render(
        <PaginatedTable>
          <TableBody>
            {Array.from({ length: 26 }, (_, index) => (
              <TableRow key={index} data-row="body">
                <TableCell>
                  <table>
                    <tbody>
                      <tr>
                        <td>Part</td>
                      </tr>
                    </tbody>
                    <tfoot>
                      <tr>
                        <td>Sum</td>
                      </tr>
                    </tfoot>
                  </table>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </PaginatedTable>,
      );
    });

    expectOneLineAboveThePages(container);
    expect(container.querySelectorAll("[data-last-shown]")).toHaveLength(1);
  });

  it("leaves a row's own line width to the caller, also when it changes with the paging", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    const show = (width: string, pagination: boolean) =>
      act(async () => {
        root.render(
          <PaginatedTable pagination={pagination}>
            <TableBody>
              {Array.from({ length: 26 }, (_, index) => (
                <TableRow key={index} data-row="body" style={{ borderBottomWidth: width }}>
                  <TableCell>Row {index + 1}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </PaginatedTable>,
        );
      });

    await show("1px", true);
    await show("2px", false);

    const lastShownBefore = getBodyRows(container)[24];
    expect(lastShownBefore?.style.borderBottomWidth).toBe("2px");
    expect(drawsNoLine(lastShownBefore)).toBe(false);

    await show("3px", true);

    expect(lastShownBefore?.style.borderBottomWidth).toBe("3px");
    expect(drawsNoLine(lastShownBefore)).toBe(true);
  });

  it("keeps the last row without a line when only the row changes its own class", async () => {
    let mark: (on: boolean) => void = () => {};
    function MarkedRow({ index }: { index: number }) {
      const [on, setOn] = React.useState(false);
      if (index === 24) mark = setOn;

      return (
        <TableRow data-row="body" className={on ? "font-medium" : undefined}>
          <TableCell>Row {index + 1}</TableCell>
        </TableRow>
      );
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);

    await act(async () => {
      root.render(
        <PaginatedTable>
          <TableBody>
            {Array.from({ length: 26 }, (_, index) => (
              <MarkedRow key={index} index={index} />
            ))}
          </TableBody>
        </PaginatedTable>,
      );
    });
    await act(async () => mark(true));

    expect(getBodyRows(container)[24]?.classList.contains("font-medium")).toBe(true);
    expectOneLineAboveThePages(container);
  });

  it("takes the line away by a rule that also stands above a row's own inline width", async () => {
    const css = (await compile("@tailwind utilities;")).build([NO_OWN_LINE]);

    expect(css).toMatch(/tr\[data-last-shown\]/);
    expect(css).toMatch(/border-bottom-width: 0(px)? !important/);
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
