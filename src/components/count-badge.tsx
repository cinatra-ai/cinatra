import * as React from "react";

import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/**
 * CountBadge: a number in a pill of 16px (the count on the bell, the counts of
 * a filter). It is the stock Badge with one size, and the digits stand in the
 * middle of the pill (cinatra#7940).
 *
 * The four values belong together, so a call site states none of them:
 *   - The line is as high as the pill (`h-4`, `leading-4`), with no padding
 *     above and below and no border. Without a line height of its own the
 *     number takes the one of the button around it, 14.2857px. The browser
 *     rounds half of the space around the font down to a whole pixel, so a
 *     line height with a fraction lifts the digits out of the middle.
 *   - The digits are 11px (`text-micro`). They paint 8 pixels high on a screen
 *     of scale 1, and 8 stand in the middle of 16. At 10px they paint 7 pixels
 *     high, and the best result is half a pixel beside the middle.
 *
 * Do not move the number with a margin, a padding or a transform. A call site
 * gives the place, the colours and the weight.
 * `src/components/__tests__/count-badge.test.tsx` calculates the middle from
 * the font files, and refuses a call site that gives a CountBadge a size or
 * moves its digits.
 */
export function CountBadge({ className, ...props }: React.ComponentProps<typeof Badge>) {
  return (
    <Badge
      className={cn("h-4 min-w-4 border-0 px-1 py-0 font-mono text-micro leading-4 font-bold", className)}
      {...props}
    />
  );
}
