import * as React from "react"

import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"

// The badge is the stock shadcn file (cinatra#5902). The three status tones
// of the application (success, warning, info) are host classes on the stock
// badge. Each tone is a tinted ground and a text in its status token, in
// each pack.
type BadgeVariant = NonNullable<React.ComponentProps<typeof Badge>["variant"]>

export type StatusBadgeTone = "success" | "warning" | "info"
export type StatusBadgeVariant = BadgeVariant | StatusBadgeTone

export const STATUS_BADGE_TONE: Record<StatusBadgeTone, string> = {
  success:
    "bg-success/10 text-success focus-visible:ring-success/20 dark:bg-success/20 dark:focus-visible:ring-success/40 [a]:hover:bg-success/20",
  warning:
    "bg-warning/10 text-warning focus-visible:ring-warning/20 dark:bg-warning/20 dark:focus-visible:ring-warning/40 [a]:hover:bg-warning/20",
  info: "bg-info/10 text-info focus-visible:ring-info/20 dark:bg-info/20 dark:focus-visible:ring-info/40 [a]:hover:bg-info/20",
}

function isStatusBadgeTone(variant: unknown): variant is StatusBadgeTone {
  return typeof variant === "string" && variant in STATUS_BADGE_TONE
}

/**
 * A badge that also takes a status tone as its variant. A stock variant
 * gives the stock badge. A tone gives the stock badge with the classes of
 * the tone, and names the tone in `data-variant`.
 */
function StatusBadge({
  variant = "default",
  className,
  ...props
}: Omit<React.ComponentProps<typeof Badge>, "variant"> & {
  variant?: StatusBadgeVariant | null
}) {
  if (isStatusBadgeTone(variant)) {
    return (
      <Badge
        {...props}
        data-variant={variant}
        className={cn(STATUS_BADGE_TONE[variant], className)}
      />
    )
  }
  return <Badge variant={variant} className={className} {...props} />
}

export { StatusBadge }
