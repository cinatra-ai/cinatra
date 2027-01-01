// @vitest-environment jsdom
/**
 * The filter of the /notifications toolbar is the stock ToggleGroup: separate
 * pills with no outer border and no hairlines (cinatra#4288, whose rule the
 * drawing of the Toolbar has since changed for this screen). Only the
 * connection filter of the connectors screen is joined.
 *
 *   pnpm exec vitest run --config vitest.config.ts --no-coverage src/app/notifications/__tests__/notifications-toolbar-segmented-border-4288.test.tsx
 *
 * This test mounts the real <NotificationsFeed>, finds the filter group inside
 * its toolbar, compiles the classes of both with Tailwind, and reads the border
 * widths that jsdom computes on the group and on each pill. A transparent border
 * counts as no line. A line drawn as a ring or a shadow is not part of this reading.
 * The last case proves that the reading sees a line in the application's own colour.
 *
 * red-first-pin: cinatra#4288 — /notifications: the filter group has separate pills the reading sees the line between the segments of the assistants filter
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile } from "tailwindcss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

// The same isolation as notifications-feed.test.tsx: the pagination server
// action and the per-source decide components are mocked; the feed body and
// its toolbar are the real production code.
const { fetchFeedWindow } = vi.hoisted(() => ({
  fetchFeedWindow: vi.fn(
    async (): Promise<import("../feed-window").FeedWindowResult> => ({
      pageItems: [],
      page: 1,
      pageCount: 1,
      total: 0,
      needsActionCount: 0,
      unreadCount: 0,
      inProgressCount: 0,
      feedIsEmpty: true,
      degraded: false,
      capped: false,
      newestNotification: null,
    }),
  ),
}));
vi.mock("../feed-actions", () => ({ fetchFeedWindow }));
vi.mock("../approval-inline-actions", () => ({
  ApprovalInlineActions: () => null,
}));

import { NotificationsFeed } from "../notifications-feed";

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve({ ok: true, json: async () => ({}) })),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderGroup(): { group: HTMLElement; toolbar: HTMLElement } {
  const { container } = render(
    <NotificationsFeed
      initialWindow={{
        pageItems: [],
        page: 1,
        pageCount: 1,
        total: 0,
        needsActionCount: 0,
        unreadCount: 0,
        inProgressCount: 0,
        feedIsEmpty: true,
        degraded: false,
        capped: false,
        newestNotification: null,
      }}
    />,
  );
  const group = container.querySelector<HTMLElement>(
    '[data-slot="toggle-group"][aria-label="Filter notifications"]',
  );
  if (!group) throw new Error("the notifications feed rendered no filter group");
  const toolbar = group.closest<HTMLElement>('[role="toolbar"]');
  if (!toolbar) throw new Error("the notifications filter group is not inside a toolbar");
  return { group, toolbar };
}

/** The compiled rules with each nested rule written out: jsdom does not apply a nested rule. */
function flat(css: string, parent = ""): string {
  let own = "";
  let rest = "";
  for (let at = 0; ; ) {
    const end = css.slice(at).search(/[;{]/);
    if (end < 0) break;
    const head = css.slice(at, at + end).trim();
    const start = at + end + 1;
    at = start;
    if (css[start - 1] === ";") {
      own += `${head}; `;
      continue;
    }
    for (let depth = 1; depth > 0; at += 1) depth += css[at] === "{" ? 1 : css[at] === "}" ? -1 : 0;
    const body = css.slice(start, at - 1);
    if (head.startsWith("@media")) rest += `${head} { ${flat(body, parent)} }\n`;
    else if (!head.startsWith("@")) rest += flat(body, parent ? head.replaceAll("&", parent) : head);
  }
  return (parent && own ? `${parent} { ${own}}\n` : "") + rest;
}

/** The border widths of each element, with its classes compiled under the colours of the application. */
async function bordersOf(elements: Element[]): Promise<string[][]> {
  const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");
  // The border reset of preflight.css. jsdom drops that rule, because its selector
  // list holds pseudo-elements that jsdom does not know.
  const reset = "* { border: 0 solid; }";
  const { build } = await compile(
    [
      read("node_modules/tailwindcss/theme.css"),
      reset,
      read("packages/design/src/theme.css"),
      "@tailwind utilities;",
    ].join("\n"),
  );
  // jsdom does not read a colour from a custom property, so each one is written out
  // with the first value that tokens.css gives it.
  const tokens = new Map<string, string>();
  for (const [, name, value] of read("packages/design/src/tokens.css").matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)) {
    if (!tokens.has(name!)) tokens.set(name!, value!);
  }
  const written = (css: string): string =>
    css.replace(/var\((--[\w-]+)\)/g, (use, name: string) => (tokens.has(name) ? written(tokens.get(name)!) : use));
  const style = document.createElement("style");
  const compiled = written(build(elements.flatMap((element) => [...element.classList])));
  style.textContent = flat(compiled.replace(/\/\*[\s\S]*?\*\//g, ""));
  document.head.append(style);
  try {
    return elements.map((element) => {
      const drawn = getComputedStyle(element);
      return (["Top", "Right", "Bottom", "Left"] as const).map((side) =>
        /^(?:transparent|rgba\(0, 0, 0, 0\))$/.test(drawn[`border${side}Color`]) ? "0px" : drawn[`border${side}Width`]);
    });
  } finally {
    style.remove();
  }
}

describe("cinatra#4288 — /notifications: the filter group has separate pills", () => {
  it("renders the filter group inside the Notifications toolbar", () => {
    const { toolbar } = renderGroup();
    expect(toolbar.getAttribute("aria-label")).toBe("Notifications toolbar");
  });

  it("neither the group nor a pill draws a border line, so no line stands between the pills", async () => {
    const { group } = renderGroup();
    const pills = [...group.children] as HTMLElement[];
    expect(pills.map((pill) => pill.textContent)).toEqual(["All", "Needs action", "Unread", "In progress"]);
    // jsdom does not compute the width that the divide utilities give (a logical side with calc()).
    expect(group.className).not.toMatch(/\bdivide-/);
    const probe = document.body.appendChild(document.createElement("button"));
    probe.className = "border-l [&:not(a)]:border-t";
    const [seen, ...borders] = await bordersOf([probe, group, ...pills]);
    probe.remove();
    expect(seen, "the reading sees a plain and a nested border").toEqual(["1px", "0px", "0px", "1px"]);
    expect(borders).toEqual([group, ...pills].map(() => ["0px", "0px", "0px", "0px"]));
  });

  it("the reading sees the line between the segments of the assistants filter", async () => {
    const { group } = renderGroup();
    // The divider of assistants-directory-client.tsx, on the same pills: its colour is the application's own.
    group.classList.add("[&>*:not(:first-child)]:border-l", "[&>*:not(:first-child)]:border-line");
    const [, ...pills] = await bordersOf([group, ...group.children]);
    const left = pills.map((sides) => sides[3]);
    expect(left, "the line before each segment but the first").toEqual(["0px", "1px", "1px", "1px"]);
  });
});
