// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { RETRO_RULES } from "@/components/ui/__tests__/retro-stylesheet-rules";

import type { FeedWindowResult } from "../feed-window";
import { NotificationsFeed } from "../notifications-feed";
import { NotificationsListSkeleton } from "../notifications-skeletons";

vi.mock("../feed-actions", () => ({ fetchFeedWindow: vi.fn(async () => feed) }));
vi.mock("@/lib/approvals/actions", () => ({ decideApprovalRow: vi.fn() }));
vi.mock("@/lib/approvals/agent-decision-actions", () => ({ AgentDecisionActions: () => null }));
vi.mock("@/lib/approvals/marketplace-decision-actions", () => ({ MarketplaceDecisionActions: () => null }));
vi.mock("@/lib/approvals/host-port-grant-decision-actions", () => ({ HostPortGrantDecisionActions: () => null }));
afterEach(cleanup);

const createdAt = "2026-05-15T05:12:13.000Z";
const feed: FeedWindowResult = {
  pageItems: [
    { kind: "notification", key: "n", createdAt,
      notification: { id: "n", title: "Update", kind: "info", body: "Body", createdAt } },
    { kind: "approval", key: "a", createdAt,
      approval: { sourceId: "marketplace-vendor-app-moderation", rowId: "a",
        title: "Request", subtitle: "App", status: "applied", direction: "inbox",
        actionable: false, decideKind: "none" } },
    { kind: "approval", key: "b", createdAt,
      approval: { sourceId: "promotion", rowId: "b", title: "Publish", status: "pending",
        direction: "inbox", actionable: true, decideKind: "promotion" } },
  ],
  page: 2, pageCount: 9, total: 210, needsActionCount: 1, unreadCount: 2,
  inProgressCount: 3, feedIsEmpty: false, degraded: false, capped: false,
  newestNotification: null,
};

function check(element: Element | null, classes: string) {
  expect(element).not.toBeNull();
  expect(Array.from(element!.classList)).toEqual(expect.arrayContaining(classes.split(" ")));
}

it("draws the rail and switches the count ground with the filter", async () => {
  render(<NotificationsFeed initialWindow={feed} />);
  check(screen.getByRole("toolbar"), "min-h-12 border-0 rounded-2xl bg-muted p-[7px]");
  check(screen.getByLabelText("Mark all read"), "h-[34px] rounded-2xl");
  expect(screen.getByLabelText("Mark all read").classList.contains("text-muted-foreground")).toBe(false);
  const group = screen.getByLabelText("Filter notifications");
  // The stock ToggleGroup: separate pills 4px apart, no outer border, no hairlines.
  expect(group.style.getPropertyValue("--gap")).toBe("1");
  for (const joined of ["border", "bg-background", "overflow-hidden"]) expect(group.classList.contains(joined)).toBe(false);
  expect(group.className).not.toContain("border-l");
  expect(group.children).toHaveLength(4);
  for (const item of group.children) {
    check(item, "h-8 px-2.5 gap-1 rounded-2xl bg-transparent text-foreground data-[state=on]:bg-background");
    expect(item.className).not.toContain("data-[state=on]:text-background");
  }
  const count = screen.getByText("2", { selector: "[data-slot=toggle-group-item] span" });
  check(count, "h-5 px-2 rounded-2xl border border-border text-xs text-foreground");
  await act(async () => { fireEvent.click(count); });
  check(count, "h-5 border-transparent bg-secondary text-secondary-foreground");
  // Only the count of the chosen filter changes.
  for (const other of ["1", "3"]) {
    const idle = screen.getByText(other, { selector: "[data-slot=toggle-group-item] span" });
    check(idle, "border-border text-foreground");
    expect(idle.classList.contains("bg-secondary")).toBe(false);
  }
});

const shell = "rounded-card bg-surface-strong px-3.5 py-3 ring-1 ring-foreground/5 shadow-sm";

it("draws both cards, their glyphs and the envelope", () => {
  const [item, ...approvals] = feed.pageItems;
  const read = { ...item!, key: "r", notification: { id: "r", title: "Seen", kind: "info", body: "Body", createdAt, readAt: createdAt } };
  render(<NotificationsFeed initialWindow={{ ...feed, pageItems: [item!, read as NonNullable<typeof item>, ...approvals] }} />);
  for (const title of ["Update", "Request"]) {
    const card = screen.getByText(title).closest("li")!;
    check(card, shell + " hover:shadow-md hover:-translate-y-px");
    expect(card.classList.contains("border")).toBe(false);
    check(screen.getByText(title), "text-sm font-medium");
    check(card.querySelector("time")?.parentElement ?? null, "mt-[3px] text-xs");
  }
  check(screen.getByText("no action for you"), "font-mono text-xs");
  const toggle = screen.getByLabelText("Mark as read");
  check(toggle, "size-[26px] border-0 rounded-md text-primary hover:bg-primary/[0.08]");
  check(toggle.querySelector("svg"), "size-[13px] lucide-mail");
  check(screen.getByLabelText("Mark as unread").querySelector("svg"), "size-[13px] lucide-mail-open");
  for (const [title, ground] of [
    ["Update", "bg-primary/10 text-primary"],
    ["Publish", "bg-foreground/16 text-foreground"],
    ["Request", "bg-surface-muted text-muted-foreground"],
  ] as const) {
    check(screen.getByText(title).closest("li")!.querySelector("[data-slot^=feed-glyph-]"), "size-[34px] " + ground);
  }
});

it("uses the shared small decision buttons", () => {
  render(<NotificationsFeed initialWindow={feed} />);
  const base = "h-7 px-3 text-sm font-medium rounded-2xl";
  check(screen.getByRole("button", { name: "Approve" }), base + " bg-primary");
  check(screen.getByRole("button", { name: "Reject" }), base + " border-border");
  check(screen.getByText("Awaiting you"), "text-xs");
});

it("frames only the current page", () => {
  const { container } = render(<NotificationsFeed initialWindow={feed} />);
  const base = "size-8 p-0 rounded-2xl font-sans text-sm font-medium";
  for (const label of ["Previous page", "Page 1", "Next page"]) {
    check(screen.getByLabelText(label), base + " border-transparent");
  }
  check(container.querySelector("[aria-current=page]"), base + " border border-border bg-background text-foreground");
  check(screen.getByText(/Page 2 of/), "font-mono text-xs");
});

it("draws the degraded line", () => {
  const { container } = render(
    <NotificationsFeed initialWindow={{ ...feed, pageItems: [], degraded: true, feedIsEmpty: true }} />,
  );
  check(container.querySelector("[data-conformance-id=notifications-degraded]"),
    "gap-[9px] py-[9px] rounded-2xl border-foreground/42 bg-foreground/14 text-foreground");
  check(screen.getByRole("button", { name: "Retry" }), "text-xs h-auto");
  expect(container.querySelector("[aria-current=page]")).toBeNull();
});

it("draws the empty state with the bell", () => {
  const { container } = render(
    <NotificationsFeed initialWindow={{ ...feed, pageItems: [], pageCount: 1, feedIsEmpty: true }} />,
  );
  check(container.querySelector("[data-slot=empty-icon]"), "size-10 rounded-xl bg-muted text-muted-foreground mb-1");
  expect(container.querySelector("[data-slot=empty-icon] svg.lucide-bell")).not.toBeNull();
  check(screen.getByText("No notifications"), "text-sm font-medium");
});

it("keeps the loading shapes aligned", () => {
  const { container } = render(<NotificationsListSkeleton />);
  check(container.querySelector("[data-state=loading]"), "min-h-12 rounded-2xl bg-muted p-[7px]");
  check(container.querySelector("[data-slot=notifications-list-skeleton]"), "gap-3.5");
  const pills = container.querySelector("[data-state=loading] > div:not([data-slot])");
  check(pills, "gap-1");
  expect(pills!.classList.contains("border")).toBe(false);
  expect(pills!.children).toHaveLength(4);
  for (const pill of pills!.children) check(pill, "h-8 rounded-2xl bg-background");
  check(container.querySelector("[data-slot=feed-row-skeleton]"), shell);
  check(container.querySelector("[data-state=loading] > [data-slot=skeleton]"), "h-[34px] rounded-2xl bg-background");
});

/** The rules of the retro stylesheet that select a part of this screen, one entry per selector. */
const RULES = RETRO_RULES.flatMap(({ selector, declarations }) =>
  selector.split(/,(?![^(]*\))/).map((part) => ({ selector: part.trim(), declarations })),
).filter(({ selector }) => /"(?:notifications?-|approval-row|feed-)/.test(selector));

it("applies each retro rule of this screen in the retro theme only", () => {
  expect(RULES.length).toBeGreaterThan(0);
  expect(RULES.map(({ selector }) => selector).filter((selector) => !selector.startsWith('[data-theme="retro"] '))).toEqual([]);
});

/** The former drawing: each retro rule of this screen, in the order of the stylesheet. */
const FORMER_DRAWING = [
  [':is([data-slot="notifications-feed"], [data-slot="notifications-list-skeleton"])',
    'gap: 1rem;'],
  ['[data-conformance-id="notifications-filter-rail"]',
    'border-radius: var(--radius-chip); background-color: var(--toolbar);'],
  ['[data-conformance-id="notifications-filter-rail"] [data-slot="toolbar-button"]',
    'border-width: 1px;'],
  ['[data-conformance-id="notifications-filter-rail"][data-state="loading"] > *',
    'border-radius: 7px;'],
  ['[data-conformance-id="notifications-filter-rail"][data-state="loading"] > div:not([data-slot])',
    'gap: 0; overflow: hidden; border: 1px solid var(--line);'],
  ['[data-conformance-id="notifications-filter-rail"][data-state="loading"] > div:not([data-slot]) > [data-slot="skeleton"]',
    'height: 30px; border-radius: 0;'],
  ['[data-conformance-id="notifications-filter-rail"][data-state="loading"] [data-slot="skeleton"]',
    'background-color: var(--muted);'],
  ['[data-conformance-id="notifications-filter-rail"][data-state="loading"] > [data-slot="skeleton"]',
    'height: 30px;'],
  ['[data-conformance-id="notifications-filters"]',
    'gap: 0; overflow: hidden; border: 1px solid var(--line); border-radius: 7px;'],
  ['[data-conformance-id="notifications-filters"] > [data-slot="toggle-group-item"]',
    'height: 32px; padding-inline: 8px; gap: 4px; border-radius: 0;'],
  ['[data-conformance-id="notifications-filters"] > [data-slot="toggle-group-item"]:first-child',
    'border-radius: 7px 0 0 7px;'],
  ['[data-conformance-id="notifications-filters"] > [data-slot="toggle-group-item"]:last-child',
    'border-radius: 0 7px 7px 0;'],
  ['[data-conformance-id="notifications-filters"] > [data-slot="toggle-group-item"]:not(:first-child)',
    'border-left: 1px solid var(--line);'],
  ['[data-conformance-id="notifications-filters"] > [data-state="off"]:not(:hover)',
    'background-color: var(--surface-muted); color: var(--muted-foreground);'],
  ['[data-conformance-id="notifications-filters"] > [data-state="on"]',
    'background-color: var(--foreground); color: var(--background);'],
  ['[data-conformance-id="notifications-filters"] > button > [data-slot="badge"][data-variant]',
    'height: auto; margin-left: 6px; padding: 1px 6px; border: 0; border-radius: calc(infinity * 1px); line-height: 1; color: var(--muted-foreground); font-family: var(--font-mono); font-size: var(--badge-text-xs); background-color: var(--surface-strong);'],
  ['[data-conformance-id="notifications-filters"] > [data-state="on"] > [data-slot="badge"][data-variant]',
    'background-color: color-mix(in oklab, var(--background) 20%, transparent); color: var(--background);'],
  ['[data-slot="notifications-feed"] [data-conformance-id="notifications-list"] > li',
    'border: 1px solid var(--line); border-radius: 11px; padding: 14px; box-shadow: none;'],
  ['[data-slot="feed-row-skeleton"]',
    'border: 1px solid var(--line); border-radius: 11px; padding: 14px; box-shadow: none;'],
  ['[data-slot="notifications-feed"] [data-conformance-id="notifications-list"] > li',
    'transition-duration: 150ms; transition-timing-function: var(--default-transition-timing-function);'],
  ['[data-slot="notifications-feed"] [data-conformance-id="notifications-list"] > li:hover',
    'box-shadow: 0 2px 6px color-mix(in srgb, var(--brand-navy) 10%, transparent);'],
  ['[data-slot="notifications-feed"] [data-conformance-id="notifications-list"] > li[data-highlighted]',
    'box-shadow: var(--tw-ring-offset-shadow), var(--tw-ring-shadow);'],
  ['[data-slot="notifications-feed"] [data-conformance-id="notifications-list"] > li[data-highlighted]:hover',
    'box-shadow: var(--tw-ring-offset-shadow), var(--tw-ring-shadow), 0 2px 6px color-mix(in srgb, var(--brand-navy) 10%, transparent);'],
  ['[data-slot="feed-title"]',
    'font-weight: 600;'],
  ['[data-conformance-id="notification-row"] [data-slot="feed-meta"]',
    'margin-top: 4px;'],
  ['[data-conformance-id="approval-row"] [data-slot="feed-meta"]',
    'margin-top: 2px;'],
  ['[data-slot="feed-no-action"]',
    'font-size: var(--badge-text-xs); line-height: inherit;'],
  ['[data-slot="feed-glyph-approval"]',
    'background-color: color-mix(in oklab, var(--warning) 16%, transparent); color: var(--warning);'],
  ['[data-slot="feed-glyph-info"]',
    'background-color: color-mix(in oklab, var(--info) 12%, transparent); color: var(--info);'],
  ['[data-slot="notifications-feed"] [data-conformance-id="notification-row"] > [data-action="toggle-read -> toggled"]',
    'border-width: 1px;'],
  ['[data-slot="notifications-feed"] [data-conformance-id="notification-row"] > [data-action="toggle-read -> toggled"]:hover',
    'color: var(--foreground);'],
  ['[data-slot="notifications-feed"] [data-conformance-id="notification-row"] > [data-action="toggle-read -> toggled"] > svg',
    'width: 16px; height: 16px;'],
  ['[data-conformance-id="notifications-degraded"]',
    'gap: 8px; padding-block: 8px; border-radius: var(--radius-lg); border-color: color-mix(in oklab, var(--warning) 40%, transparent); background-color: color-mix(in oklab, var(--warning) 12%, transparent); color: var(--warning);'],
  ['[data-conformance-id="notifications-empty"] [data-slot="empty-icon"]',
    'margin-bottom: calc(var(--spacing) * 2); color: var(--foreground);'],
  ['[data-conformance-id="notifications-list-pager"]',
    'gap: 8px;'],
  ['[data-conformance-id="notifications-list-pager"] > div',
    'font-size: var(--text-xs); line-height: var(--text-xs--line-height);'],
  ['[data-conformance-id="notifications-list-pager"] :is(button, [aria-current="page"])',
    'width: auto; height: auto; padding: 5px 10px; border-radius: 5px; font-family: inherit; font-size: inherit; line-height: inherit;'],
  ['[data-conformance-id="notifications-list-pager"] button',
    'border-color: var(--line); background-color: var(--surface-strong);'],
  ['[data-conformance-id="notifications-list-pager"] button:is(.dark *, [data-mode="dark"] *):hover',
    'background-color: color-mix(in oklab, var(--muted) 50%, transparent);'],
  ['[data-conformance-id="notifications-list-pager"] button[data-action]',
    'padding-inline: 8px;'],
  ['[data-conformance-id="notifications-list-pager"] [aria-current="page"]',
    'display: block; font-weight: inherit; border-color: var(--foreground); background-color: var(--foreground); color: var(--background);'],
];

it("keeps the former drawing of each part in the retro theme", () => {
  expect(RULES).toEqual(
    FORMER_DRAWING.map(([part, declarations]) => ({ selector: `[data-theme="retro"] ${part}`, declarations })),
  );
});
