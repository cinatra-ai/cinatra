import * as React from "react";
import {
  Archive,
  CalendarDays,
  Check,
  Circle,
  CircleAlert,
  Clock,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  Undo2,
  X,
  type LucideIcon,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/**
 * StatusPill: the status label of a run, a connection or an approval.
 *
 * A composite of the stock badge (cinatra#5902). One component, twelve
 * states. Each state takes a stock badge variant and a lucide icon, so the
 * default theme draws a status with stock shadcn only. The element keeps the
 * slot `status-pill` and names its state in `data-status`: a theme that has
 * status colours (the retro pack) gives each state its colours there.
 *
 * `glyph="dot"` draws a dot in place of the icon. Use it only where the
 * design draws a dot (the header of a run, the pending approval states).
 */
export type StatusPillStatus =
  | "running" | "approved" | "hold" | "needs-review"
  | "scheduled" | "queued"
  | "idle" | "archived"
  | "withdrawn" | "reset"
  | "failed" | "declined";

type BadgeVariant = NonNullable<React.ComponentProps<typeof Badge>["variant"]>;

// The stock variant of each state: the action colour for the run in
// progress, the secondary ground for the good end, the outline for each
// state that waits, the muted outline for each state at rest, and the
// destructive variant for the bad end.
const VARIANT: Record<StatusPillStatus, BadgeVariant> = {
  running: "default",
  approved: "secondary",
  hold: "outline",
  "needs-review": "outline",
  scheduled: "outline",
  queued: "outline",
  idle: "outline",
  archived: "outline",
  withdrawn: "outline",
  reset: "outline",
  failed: "destructive",
  declined: "destructive",
};

// The states at rest are muted. Archived is fainter still.
const AT_REST: Partial<Record<StatusPillStatus, string>> = {
  idle: "text-muted-foreground",
  archived: "text-muted-foreground opacity-70",
  withdrawn: "text-muted-foreground",
  reset: "text-muted-foreground",
};

const ICON: Record<StatusPillStatus, LucideIcon> = {
  running: Play,
  approved: Check,
  hold: Pause,
  "needs-review": CircleAlert,
  scheduled: CalendarDays,
  queued: Clock,
  idle: Circle,
  archived: Archive,
  withdrawn: Undo2,
  reset: RotateCcw,
  failed: X,
  declined: Trash2,
};

// The label of each state. Children replace it.
const DEFAULT_LABEL: Record<StatusPillStatus, string> = {
  running: "Running",
  approved: "Approved",
  hold: "On hold",
  "needs-review": "Needs review",
  scheduled: "Scheduled",
  queued: "Queued",
  idle: "Idle",
  archived: "Archived",
  withdrawn: "Withdrawn",
  reset: "Reset",
  failed: "Failed",
  declined: "Declined",
};

export type StatusPillProps = {
  status: StatusPillStatus;
  className?: string;
  children?: React.ReactNode;
  /** The leading mark: the icon of the state (the default), or a dot. */
  glyph?: "icon" | "dot";
} & Omit<React.ComponentProps<"span">, "children" | "className">;

export function StatusPill({
  status,
  className,
  children,
  glyph = "icon",
  ...props
}: StatusPillProps) {
  const Icon = ICON[status];
  return (
    <Badge
      variant={VARIANT[status]}
      data-slot="status-pill"
      data-status={status}
      data-glyph={glyph}
      className={cn(AT_REST[status], className)}
      {...props}
    >
      {glyph === "dot" ? (
        <span
          data-slot="status-pill-dot"
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-current"
        />
      ) : (
        <Icon aria-hidden="true" />
      )}
      {children ?? DEFAULT_LABEL[status]}
    </Badge>
  );
}
