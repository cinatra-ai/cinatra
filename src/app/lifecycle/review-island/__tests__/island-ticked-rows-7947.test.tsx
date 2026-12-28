// @vitest-environment jsdom
//
// cinatra#7947 — THE TICKED ROWS, ISLAND HALF. The view names its ticked rows on an
// element of its own; the host code tells the card the item and the keys.
//
// The module is new with cinatra#7947 and is loaded inside each test, so before
// the change the file loads and each test fails on the missing module.

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

const ROAD = "../island-ticked-rows";
const loadRoad = async () => (await import(/* @vite-ignore */ ROAD)) as typeof import("../island-ticked-rows");

/** The card half of this literal is `packages/agents/src/review-island-ticked-rows.ts`. */
const MESSAGE_TYPE = "cinatra.review-island.ticked-rows";

const originalParent = Object.getOwnPropertyDescriptor(window, "parent")!;
let posted: Array<[unknown, string]>;

beforeEach(() => {
  posted = [];
  // Framed: the parent is the card's window, not this one.
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: { postMessage: (message: unknown, origin: string) => posted.push([message, origin]) },
  });
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  Object.defineProperty(window, "parent", originalParent);
});

function add(parent: Element, attrs: Record<string, string>): HTMLElement {
  const div = document.createElement("div");
  for (const [name, value] of Object.entries(attrs)) div.setAttribute(name, value);
  parent.appendChild(div);
  return div;
}
const item = (key: string, parent: Element = document.body) => add(parent, { "data-island-target-key": key });
const view = (parent: Element, rows: string) => add(parent, { "data-ticked-rows": rows });
/** One report: every item with ticks, each as [item, rows]. */
const told = (...items: Array<[string, string[]]>) => [
  { type: MESSAGE_TYPE, address: document.URL, items: items.map(([key, rows]) => ({ item: key, rows })), reader: "mark" },
  window.location.origin,
];
const settle = () => act(async () => void (await Promise.resolve()));

it("tells the ticks of a view that is on screen before the reporter, and of one that comes later", async () => {
  view(item("rev-a"), '["r1","r2"]');
  // red-first-expect: Cannot find module
  const { IslandTickedRowsReporter } = await loadRoad();
  render(<IslandTickedRowsReporter reader="mark" />);
  expect(posted).toEqual([told(["rev-a", ["r1", "r2"]])]);
  view(item("rev-b"), '["x"]');
  await settle();
  expect(posted.slice(1)).toEqual([told(["rev-a", ["r1", "r2"]], ["rev-b", ["x"]])]);
});

it("tells each change once, and nothing when only the drawing changes", async () => {
  const list = view(item("rev-a"), '["r1","r2"]');
  // red-first-expect: Cannot find module
  const { IslandTickedRowsReporter } = await loadRoad();
  render(<IslandTickedRowsReporter reader="mark" />);
  list.setAttribute("data-ticked-rows", '["r2"]');
  await settle();
  add(list, { class: "page-2" });
  await settle();
  list.setAttribute("data-ticked-rows", "[]");
  await settle();
  expect(posted.slice(1)).toEqual([told(["rev-a", ["r2"]]), told(["rev-a", []])]);
});

it("names the host's item, not one the view draws, and counts what it cannot read as no ticked row", async () => {
  view(item("rev-b", item("rev-a")), '["r1"]');
  view(item("rev-c"), "not json");
  view(item("rev-d"), '[{"key":"r1","value":"secret"}]');
  const twice = item("rev-e");
  view(twice, '["r1"]');
  view(twice, '["r2"]');
  // red-first-expect: Cannot find module
  const { IslandTickedRowsReporter } = await loadRoad();
  render(<IslandTickedRowsReporter reader="mark" />);
  expect(posted).toEqual([told(["rev-a", ["r1"]], ["rev-c", []], ["rev-d", []], ["rev-e", []])]);
});

it("tells nothing for an item without ticks, for ticks outside every item, and when nobody frames it", async () => {
  // red-first-expect: Cannot find module
  const { IslandTickedRowsReporter } = await loadRoad();
  const { unmount } = render(<IslandTickedRowsReporter reader="mark" />);
  item("rev-a");
  view(document.body, '["r1"]');
  await settle();
  unmount();
  Object.defineProperty(window, "parent", originalParent);
  view(item("rev-b"), '["r1"]');
  render(<IslandTickedRowsReporter reader="mark" />);
  expect(posted).toEqual([]);
});

it.each([
  ["its attribute is taken away", (list: HTMLElement) => list.removeAttribute("data-ticked-rows")],
  ["an error stands in its place", (list: HTMLElement) => list.replaceWith(add(document.body, { role: "alert" }))],
])("an item is missing from the next report when %s", async (_, change) => {
  const list = view(item("rev-a"), '["r1"]');
  view(item("rev-b"), '["x"]');
  // red-first-expect: Cannot find module
  const { IslandTickedRowsReporter } = await loadRoad();
  render(<IslandTickedRowsReporter reader="mark" />);
  change(list);
  await settle();
  expect(posted.slice(1)).toEqual([told(["rev-b", ["x"]])]);
  document.querySelector("[data-ticked-rows]")!.remove();
  await settle();
  expect(posted.slice(2)).toEqual([told()]);
});

it("says that no row is ticked when the document leaves, and its ticks again when it comes back", async () => {
  view(item("rev-a"), '["r1","r2"]');
  // red-first-expect: Cannot find module
  const { IslandTickedRowsReporter } = await loadRoad();
  render(<IslandTickedRowsReporter reader="mark" />);
  window.dispatchEvent(new Event("pagehide"));
  expect(posted.slice(1)).toEqual([told()]);
  window.dispatchEvent(new Event("pageshow"));
  expect(posted.slice(2)).toEqual([told(["rev-a", ["r1", "r2"]])]);
});

it("the island document mounts the reporter", () => {
  const page = readFileSync(path.join(process.cwd(), "src/app/lifecycle/review-island/page.tsx"), "utf8");
  // red-first-expect: to match
  expect(page).toMatch(/<IslandTickedRowsReporter\s+reader=\{reviewReaderMark\(\{ runId, reviewTaskId, orgId: actorCtx\.orgId, userId: actorCtx\.actor\.userId \}\)/);
});
