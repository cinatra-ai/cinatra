// The markup of a count: CountBadge and the bell (cinatra#7940). The counts of the
// filters of the notifications page are the stock Badge;
// src/app/notifications/__tests__/notifications-default-drawing.test.tsx checks them.
//
// This test compares markup. It does not measure where a browser paints the digits.

import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { NotificationsBellTrigger, NotificationsProvider } from "../../../packages/notifications/src/notifications-provider";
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
