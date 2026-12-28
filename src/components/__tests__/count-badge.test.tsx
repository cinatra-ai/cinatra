// The markup of a count: CountBadge, the bell and the filters of the
// notifications page (cinatra#7940).
//
// This test compares markup. It does not measure where a browser paints the digits.

import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("@/app/notifications/feed-actions", () => ({ fetchFeedWindow: vi.fn() }));
vi.mock("@/app/notifications/approval-inline-actions", () => ({ ApprovalInlineActions: () => null }));

import { NotificationsBellTrigger, NotificationsProvider } from "../../../packages/notifications/src/notifications-provider";
import { NotificationsFeed } from "@/app/notifications/notifications-feed";
import { Badge } from "@/components/ui/badge";

const COUNT_CLASSES = "h-4 min-w-4 border-0 px-1 py-0 font-mono text-micro leading-4 font-bold";

/** The markup of the stock Badge with the classes of a count, and with the ones that its place adds. */
const count = (text: string, added = "") => renderToStaticMarkup(<Badge className={`${COUNT_CLASSES} ${added}`}>{text}</Badge>);

it("CountBadge renders the stock Badge with exactly the classes of a count", async () => {
  // Not at the top: on the code before cinatra#7940 the file does not exist, and the other tests must run there.
  const { CountBadge } = await import("@/components/count-badge");
  expect(renderToStaticMarkup(<CountBadge>2</CountBadge>)).toBe(count("2"));
});

it.each([
  [2, "2"],
  [12, "12"],
  [120, "99+"],
])("the bell renders %i as the text %s in the same Badge, with exactly the classes that the bell adds", (value, text) => {
  const bell = renderToStaticMarkup(
    <NotificationsProvider approvalsNeedsActionCount={value}>
      <NotificationsBellTrigger />
    </NotificationsProvider>,
  );
  const added = "absolute -right-1 -top-1 bg-destructive text-attention-foreground ring-2 ring-background [a]:hover:bg-destructive/80";
  expect(bell).toContain(count(text, added));
});

it("the filters that are not selected render their counts in the same Badge, with exactly the classes that a filter adds", () => {
  const page = renderToStaticMarkup(
    <NotificationsFeed
      initialWindow={{
        pageItems: [], page: 1, pageCount: 1, total: 0, feedIsEmpty: true, degraded: false, capped: false, newestNotification: null,
        needsActionCount: 2, unreadCount: 12, inProgressCount: 120,
      }}
    />,
  );
  for (const text of ["2", "12", "120"]) {
    expect(page).toContain(count(text, "ml-1.5 font-medium bg-surface-strong text-muted-foreground"));
  }
});
