// @vitest-environment jsdom

// A row of tabs that does not fit scrolls sideways and keeps the chosen tab in
// view (cinatra#7852). The application and the SDK UI each have a copy of the
// row, so every case runs against both. jsdom does no layout: the test states
// the geometry and reports each change of size the way a browser would.

import * as React from "react";
import { Tabs as SdkTabs, TabsListRow as SdkTabsListRow, TabsTrigger as SdkTabsTrigger } from "@cinatra-ai/sdk-ui/tabs";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentsTabNav } from "@/components/agents-tab-nav";
import { TabsListRow } from "@/components/tabs-list-row";
import { Tabs, TabsTrigger } from "@/components/ui/tabs";

type Row = { Tabs: React.ElementType; TabsListRow: React.ElementType; TabsTrigger: React.ElementType };

const rows: Array<[string, Row]> = [
  ["the application's row", { Tabs, TabsListRow, TabsTrigger }],
  ["the SDK UI's row", { Tabs: SdkTabs, TabsListRow: SdkTabsListRow, TabsTrigger: SdkTabsTrigger }],
];

/** The drawn geometry: how wide the row is (0 = hidden) and where each 60 px tab starts in it. */
let rowWidth = 200;
let starts: Record<string, number> = {};
const observers = new Set<SizeObserver>();

class SizeObserver {
  targets = new Set<Element>();
  constructor(readonly report: () => void) {
    observers.add(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    observers.delete(this);
  }
}

beforeEach(() => {
  rowWidth = 200;
  starts = { First: 0, Middle: 150, Last: 300 };
  vi.stubGlobal("ResizeObserver", SizeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (!rowWidth) return new DOMRect();
    if (this.getAttribute("role") !== "tab") return new DOMRect(40, 0, rowWidth, 32);
    const scrolled = this.closest(".overflow-x-auto")!.scrollLeft;
    return new DOMRect(40 + starts[this.textContent!]! - scrolled, 0, 60, 32);
  });
  // The list is as wide as its tabs; the row is as wide as its place.
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
    if (!rowWidth) return 0;
    return this.getAttribute("data-slot") === "tabs-list" ? Math.max(...Object.values(starts)) + 60 : rowWidth;
  });
});

afterEach(() => {
  cleanup();
  observers.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(rows)("%s", (_name, ui) => {
  function row({ value, initial, labels = ["First", "Middle", "Last"] }: { value?: string; initial?: string; labels?: string[] }) {
    return (
      <ui.Tabs value={value} defaultValue={initial}>
        <ui.TabsListRow>
          {labels.map((label) => (
            <ui.TabsTrigger key={label} value={label}>
              {label}
            </ui.TabsTrigger>
          ))}
        </ui.TabsListRow>
      </ui.Tabs>
    );
  }

  function draw(props: Parameters<typeof row>[0]) {
    const view = render(row(props));
    const scroller = view.container.querySelector<HTMLElement>(".overflow-x-auto")!;
    const list = view.container.querySelector<HTMLElement>('[data-slot="tabs-list"]')!;
    expect(scroller, "the row stands in an area that scrolls sideways").not.toBeNull();
    return {
      view,
      scroller,
      list,
      async choose(next: Parameters<typeof row>[0]) {
        await act(async () => view.rerender(row(next)));
      },
    };
  }

  /** A browser reports a new size of `target` to whoever watches it. */
  async function resized(target: Element) {
    await act(async () => {
      observers.forEach((observer) => observer.targets.has(target) && observer.report());
    });
  }

  /** A person moves the row by hand: the position changes and the browser reports a scroll. */
  function movedByHand(scroller: Element, to: number) {
    scroller.scrollLeft = to;
    fireEvent.scroll(scroller);
  }

  it("centres a chosen tab outside the row and keeps a hand-moved place through a rerender", async () => {
    const { scroller, choose } = draw({ value: "Last" });
    expect(scroller.scrollLeft).toBe(230);
    movedByHand(scroller, 20);
    await choose({ value: "Last" });
    expect(scroller.scrollLeft).toBe(20);
  });

  it("leaves a visible tab alone and centres a newly chosen one outside the row", async () => {
    const { scroller, choose } = draw({ value: "First" });
    expect(scroller.scrollLeft).toBe(0);
    movedByHand(scroller, 120);
    await choose({ value: "Last" });
    expect(scroller.scrollLeft).toBe(230);
  });

  it("follows a tab chosen without a new render of the row", async () => {
    const { view, scroller } = draw({ initial: "First" });
    await act(async () => {
      fireEvent.mouseDown(view.getByRole("tab", { name: "Last" }), { button: 0 });
    });
    expect(view.getByRole("tab", { name: "Last" }).getAttribute("data-state")).toBe("active");
    expect(scroller.scrollLeft).toBe(230);
  });

  it("follows a tab drawn as a link with a name of its own", () => {
    const view = render(
      <ui.Tabs value="Last">
        <ui.TabsListRow>
          {["First", "Middle", "Last"].map((label) => (
            <ui.TabsTrigger key={label} value={label} asChild>
              <a data-slot={`pane-${label}`} href={`#${label}`}>
                {label}
              </a>
            </ui.TabsTrigger>
          ))}
        </ui.TabsListRow>
      </ui.Tabs>,
    );
    const scroller = view.container.querySelector<HTMLElement>(".overflow-x-auto");
    expect(scroller, "the row stands in an area that scrolls sideways").not.toBeNull();
    expect(scroller!.scrollLeft).toBe(230);
  });

  // The area that scrolls clips at its edges, and a focus ring stands outside its tab.
  it("leaves room around the tabs for a focus ring without widening the page", () => {
    const { scroller, list } = draw({ value: "First" });
    const area = scroller.className.split(" ");
    expect(area).toEqual(expect.arrayContaining(["-ml-1", "pl-1", "-my-1", "py-1"]));
    // Nothing reaches out on the right: a page with no side room would get wider.
    expect(area.filter((name) => /^-(m|mx|mr)-/.test(name))).toEqual([]);
    // The room on the right is an unseen stretch after the list, inside the area.
    expect(list.className.split(" ")).toEqual(expect.arrayContaining(["relative", "after:absolute", "after:left-full", "after:w-1"]));
  });

  it("keeps the chosen tab in view when the row gets narrower", async () => {
    const { scroller } = draw({ value: "Last" });
    rowWidth = 120;
    await resized(scroller);
    expect(scroller.scrollLeft).toBe(270);
  });

  it("keeps the chosen tab in view when a late font or a longer label widens the list", async () => {
    const { scroller, list } = draw({ value: "Last" });
    starts.Last = 400;
    await resized(list);
    expect(scroller.scrollLeft).toBe(330);
  });

  // A browser reports a scroll before the sizes of the same frame, so the report
  // of the row's own last move can arrive after the next change of size.
  it("keeps the chosen tab in view when a scroll is reported before the new width of the row", async () => {
    const { scroller } = draw({ value: "Last" });
    rowWidth = 120;
    fireEvent.scroll(scroller);
    await resized(scroller);
    expect(scroller.scrollLeft).toBe(270);
  });

  it("keeps the chosen tab in view when a scroll is reported before the new width of the list", async () => {
    const { scroller, list } = draw({ value: "Last" });
    starts.Last = 400;
    fireEvent.scroll(scroller);
    await resized(list);
    expect(scroller.scrollLeft).toBe(330);
  });

  it("keeps the chosen tab in view when a tab is added in front of it", async () => {
    const { scroller, choose } = draw({ value: "Last", labels: ["First", "Last"] });
    starts.Last = 400;
    await choose({ value: "Last", labels: ["First", "Middle", "Last"] });
    expect(scroller.scrollLeft).toBe(330);
  });

  it("leaves a row moved away from the chosen tab where it is until another tab is chosen", async () => {
    const { scroller, list, choose } = draw({ value: "Last" });
    expect(scroller.scrollLeft).toBe(230);
    movedByHand(scroller, 0);
    rowWidth = 120;
    await resized(scroller);
    await resized(list);
    expect(scroller.scrollLeft).toBe(0);
    await choose({ value: "Middle" });
    expect(scroller.scrollLeft).toBe(120);
  });

  it("follows the chosen tab again once the row was moved back to it", async () => {
    const { scroller } = draw({ value: "Last" });
    movedByHand(scroller, 0);
    movedByHand(scroller, 230);
    rowWidth = 120;
    await resized(scroller);
    expect(scroller.scrollLeft).toBe(270);
  });

  it("places the chosen tab when a hidden row is first shown", async () => {
    rowWidth = 0;
    const { scroller } = draw({ value: "Last" });
    expect(scroller.scrollLeft).toBe(0);
    rowWidth = 200;
    await resized(scroller);
    expect(scroller.scrollLeft).toBe(230);
  });

  it("learns nothing from a scroll reported while the row is hidden", async () => {
    const { scroller } = draw({ value: "Last" });
    expect(scroller.scrollLeft).toBe(230);
    movedByHand(scroller, 0);
    rowWidth = 0;
    fireEvent.scroll(scroller);
    await resized(scroller);
    rowWidth = 200;
    await resized(scroller);
    expect(scroller.scrollLeft).toBe(0);
  });
});

it("leaves horizontal spacing to the page around AgentsTabNav", () => {
  const { container } = render(<AgentsTabNav activeTab="executions" scopeBase="/teams/x" />);
  expect(container.querySelector('[data-slot="agents-tab-nav"]')!.className).toBe("mb-4");
});
