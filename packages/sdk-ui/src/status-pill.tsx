import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./lib/utils";

/**
 * StatusPill — canonical status indicator from the Cinatra design system.
 *
 * One component, ten states. For run / connection / approval lifecycle
 * states that surface in lists, table rows, run-detail headers, and inline
 * within prose.
 *
 * Spec rules enforced here:
 *   - Icon (play, check, pause, etc.) on the left, never a bare dot
 *   - The stock shadcn badge tint: a soft ground of the status colour at
 *     10% in light mode and 20% in dark mode, the status colour as the ink,
 *     and no border. `--status-tint-alpha` (tokens.css) is the mode axis,
 *     so the pill needs no `dark:` utility.
 *   - "running" is the action colour; "failed" / destructive is red. Red
 *     never means run.
 *   - "hold" and "needs-review" take the warning ink on the muted ground:
 *     the warning token is the foreground ink and the soft warning ground
 *     is the muted ground.
 */

const pillVariants = cva(
  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11.5px] font-semibold whitespace-nowrap",
  {
    variants: {
      status: {
        // The soft ground of a status colour: the colour mixed at
        // --status-tint-alpha (10% light, 20% dark, tokens.css).
        running:        "border-transparent bg-[color-mix(in_oklab,var(--primary)_var(--status-tint-alpha),transparent)] text-primary",
        approved:       "border-transparent bg-[color-mix(in_oklab,var(--success)_var(--status-tint-alpha),transparent)] text-success",
        // The warning ink on the muted ground (the soft warning ground).
        hold:           "border-transparent bg-muted text-warning",
        "needs-review": "border-transparent bg-muted text-warning",
        // Scheduled and Queued take the families of Approved and Running.
        scheduled:      "border-transparent bg-[color-mix(in_oklab,var(--success)_var(--status-tint-alpha),transparent)] text-success",
        queued:         "border-transparent bg-[color-mix(in_oklab,var(--primary)_var(--status-tint-alpha),transparent)] text-primary",
        idle:           "border-line bg-transparent text-muted-foreground",
        archived:       "border-line bg-transparent text-muted-foreground opacity-70",
        // Failed and Declined use the stock destructive badge tint. The
        // retro pack draws them solid (--status-chip-*, retro.css).
        failed:         "border-transparent bg-destructive-tint text-destructive-tint-foreground",
        declined:       "border-transparent bg-destructive-tint text-destructive-tint-foreground",
      },
    },
    defaultVariants: { status: "idle" },
  },
);

export type StatusPillStatus =
  | "running" | "approved" | "hold" | "needs-review"
  | "scheduled" | "queued"
  | "idle" | "archived"
  | "failed" | "declined";

export type StatusPillProps = {
  status: StatusPillStatus;
  className?: string;
  children?: React.ReactNode;
} & Omit<React.ComponentProps<"span">, "children" | "className">;

// Icon glyphs — Lucide-style stroke icons sized to fit the pill height.
function StatusIcon({ status }: { status: StatusPillStatus }) {
  const common = {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className: "h-2.5 w-2.5",
  };
  switch (status) {
    case "running":
      return (
        <svg {...common} fill="currentColor" stroke="none">
          <polygon points="6 3 20 12 6 21 6 3" />
        </svg>
      );
    case "approved":
      return (
        <svg {...common} strokeWidth="3.2">
          <path d="M20 6 9 17l-5-5" />
        </svg>
      );
    case "hold":
      return (
        <svg {...common} fill="currentColor" stroke="none">
          <rect x="6"  y="4" width="4" height="16" rx="0.5" />
          <rect x="14" y="4" width="4" height="16" rx="0.5" />
        </svg>
      );
    case "needs-review":
      return (
        <svg {...common} strokeWidth="2.4">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
      );
    case "scheduled":
      // The roster's calendar: the frame and its two rings, three strokes.
      return (
        <svg {...common} strokeWidth="2.2">
          <rect x="3" y="6" width="18" height="15" rx="2" />
          <path d="M16 2v4" />
          <path d="M8 2v4" />
        </svg>
      );
    case "queued":
      return (
        <svg {...common} strokeWidth="2.4">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
      );
    case "archived":
      // Archive box, as the status-pills roster draws Archived (specs/app.html),
      // muted grey (colour comes from the pill variant, not the glyph).
      return (
        <svg {...common} strokeWidth="2.4">
          <path d="M21 8v13H3V8" />
          <path d="M1 3h22v5H1z" />
        </svg>
      );
    case "declined":
      // Trash can, as the roster draws Declined (specs/app.html, the
      // status-pills roster). The application's copy shares Failed's cross
      // until cinatra#4364 lands.
      return (
        <svg {...common} strokeWidth="2.8">
          <path d="M3 6h18" />
          <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
        </svg>
      );
    case "failed":
      return (
        <svg {...common} strokeWidth="3">
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </svg>
      );
    case "idle":
    default:
      return (
        <svg {...common} strokeWidth="2.4">
          <circle cx="12" cy="12" r="9" />
        </svg>
      );
  }
}

// Default human-readable label per status — overridable via children.
const DEFAULT_LABEL: Record<StatusPillStatus, string> = {
  running:        "Running",
  approved:       "Approved",
  hold:           "On hold",
  "needs-review": "Needs review",
  scheduled:      "Scheduled",
  queued:         "Queued",
  idle:           "Idle",
  archived:       "Archived",
  failed:         "Failed",
  declined:       "Declined",
};

export function StatusPill({
  status,
  className,
  children,
  ...props
}: StatusPillProps & VariantProps<typeof pillVariants>) {
  return (
    <span
      data-slot="status-pill"
      data-status={status}
      className={cn(pillVariants({ status }), className)}
      {...props}
    >
      <StatusIcon status={status} />
      {children ?? DEFAULT_LABEL[status]}
    </span>
  );
}
