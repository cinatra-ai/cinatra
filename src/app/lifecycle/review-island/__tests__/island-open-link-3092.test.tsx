// @vitest-environment jsdom
//
// cinatra#3092 — THE OPEN-IN-THE-CMS ROAD, ISLAND HALF. A click on the display's
// link tells the card which item it was made under, and no address.
//
// The module is new with cinatra#3092 and is loaded inside each test, so before
// the change the file loads and each test fails on the missing module.

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

const ROAD = "../island-open-link";
const loadRoad = async () => (await import(/* @vite-ignore */ ROAD)) as typeof import("../island-open-link");

/** The card half of this literal is `packages/agents/src/review-island-open-record.ts`. */
const MESSAGE_TYPE = "cinatra.review-island.open-in-cms";
const CMS = "https://acme.example/wp-admin/post.php?post=42&action=edit";
const ACTION = "open-in-cms -> cms-opened";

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

function box(key: string, parent: Element = document.body): HTMLElement {
  const div = document.createElement("div");
  div.setAttribute("data-island-target-key", key);
  parent.appendChild(div);
  return div;
}
function link(parent: Element, attrs: Record<string, string>): HTMLAnchorElement {
  const a = document.createElement("a");
  a.setAttribute("target", "_blank");
  for (const [name, value] of Object.entries(attrs)) a.setAttribute(name, value);
  parent.appendChild(a);
  return a;
}
/** Clicks and answers whether the browser's default stayed allowed. */
const click = (target: Element) =>
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
const asked = (item: string) => [{ type: MESSAGE_TYPE, item }, window.location.origin];

describe("a click on the open-in-the-CMS link", () => {
  it("names the item it is drawn under, in both forms the link is drawn in, and no address", async () => {
    // red-first-expect: Cannot find module
    const { IslandOpenInCmsListener } = await loadRoad();
    render(<IslandOpenInCmsListener />);
    const [a, b] = [box("rev-a"), box("rev-b")];
    expect(click(link(a, { href: CMS, "data-cms-open": "" }))).toBe(false);
    const inner = document.createElement("span");
    link(b, { href: CMS, "data-action": ACTION }).appendChild(inner);
    expect(click(inner)).toBe(false);
    expect(posted).toEqual([asked("rev-a"), asked("rev-b")]);
    expect(JSON.stringify(posted[0][0])).not.toContain("acme.example");
  });

  it("names the host's item, not one forged inside the item's own content", async () => {
    // red-first-expect: Cannot find module
    const { IslandOpenInCmsListener } = await loadRoad();
    render(<IslandOpenInCmsListener />);
    box("rev-b");
    const forged = box("rev-b", box("rev-a"));
    click(link(forged, { href: CMS, "data-cms-open": "", "data-island-target-key": "rev-b" }));
    expect(posted).toEqual([asked("rev-a")]);
  });

  it("leaves every other link, a link outside every item and an unframed document alone", async () => {
    // red-first-expect: Cannot find module
    const { IslandOpenInCmsListener } = await loadRoad();
    render(<IslandOpenInCmsListener />);
    const a = box("rev-a");
    expect(click(link(a, { href: CMS }))).toBe(true);
    expect(click(link(a, { href: CMS, "data-action": "open-live-dashboard -> dashboard-canonical" }))).toBe(true);
    expect(click(link(document.body, { href: CMS, "data-cms-open": "" }))).toBe(true);
    Object.defineProperty(window, "parent", originalParent);
    expect(click(link(a, { href: CMS, "data-cms-open": "" }))).toBe(true);
    expect(posted).toEqual([]);
  });

  it("is no longer taken once the island unmounts", async () => {
    // red-first-expect: Cannot find module
    const { IslandOpenInCmsListener } = await loadRoad();
    render(<IslandOpenInCmsListener />).unmount();
    expect(click(link(box("rev-a"), { href: CMS, "data-cms-open": "" }))).toBe(true);
    expect(posted).toEqual([]);
  });
});

describe("the island page", () => {
  const source = readFileSync(path.join(import.meta.dirname, "../page.tsx"), "utf8");

  it("wraps each panel in the pinned revision's key and mounts the listener once", () => {
    // red-first-expect: to match
    expect(source).toMatch(
      /<div data-island-target-key=\{target\.target\.representationRevisionId\}>\s*<ReviewTargetPanel /,
    );
    expect(source.match(/<IslandOpenInCmsListener \/>/g)).toHaveLength(1);
  });
});
