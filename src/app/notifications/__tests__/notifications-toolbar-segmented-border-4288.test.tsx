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
 * its toolbar, and reads the classes on the rendered group. Tailwind is not
 * compiled under jsdom, so the class list that reaches the DOM is the reading.
 */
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

describe("cinatra#4288 — /notifications: the filter group has separate pills", () => {
  it("renders the filter group inside the Notifications toolbar", () => {
    const { toolbar } = renderGroup();
    expect(toolbar.getAttribute("aria-label")).toBe("Notifications toolbar");
  });

  it("the rendered group has no border and no hairline between its pills", () => {
    const { group } = renderGroup();
    const classes = group.className.split(/\s+/);
    expect(classes).not.toContain("border");
    expect(classes).not.toContain("border-line");
    expect(group.className).not.toContain("border-l");
    expect(group.dataset.spacing).toBe("1");
  });
});
