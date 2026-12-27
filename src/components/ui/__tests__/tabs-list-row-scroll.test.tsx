// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { AgentsTabNav } from "@/components/agents-tab-nav";
import { TabsListRow } from "@/components/tabs-list-row";
import { Tabs, TabsTrigger } from "@/components/ui/tabs";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function row(value: string) {
  return (
    <Tabs value={value}>
      <TabsListRow>
        <TabsTrigger value="first">First</TabsTrigger>
        <TabsTrigger value="last">Last</TabsTrigger>
      </TabsListRow>
    </Tabs>
  );
}

function renderRow(value: string) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.slot === "tabs-trigger") {
      const offset = this.textContent === "First" ? 0 : 300;
      return new DOMRect(40 + offset - this.closest(".overflow-x-auto")!.scrollLeft, 0, 60, 32);
    }
    return new DOMRect(40, 0, 200, 32);
  });
  const { container, rerender } = render(row(value));
  return { scroller: container.querySelector(".overflow-x-auto")!, rerender };
}

it("centres an offscreen selection on mount and preserves manual scrolling on rerender", () => {
  const { scroller, rerender } = renderRow("last");
  expect(scroller.scrollLeft).toBe(230);
  scroller.scrollLeft = 20;
  rerender(row("last"));
  expect(scroller.scrollLeft).toBe(20);
});

it("leaves a visible tab alone and centres a new selection outside the row", () => {
  const { scroller, rerender } = renderRow("first");
  expect(scroller.scrollLeft).toBe(0);
  scroller.scrollLeft = 120;
  rerender(row("last"));
  expect(scroller.scrollLeft).toBe(230);
});

it("leaves horizontal spacing to the page around AgentsTabNav", () => {
  const { container } = render(<AgentsTabNav activeTab="executions" scopeBase="/teams/x" />);
  expect(container.querySelector('[data-slot="agents-tab-nav"]')!.className).toBe("mb-4");
});
