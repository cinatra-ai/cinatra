import * as React from "react";
import {
  ConnectionStatusBadge,
  type ConnectionStatus,
} from "./connection-status-badge";
import { cn } from "./lib/utils";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "./ui/card";

// ---------------------------------------------------------------------------
// Connection status card: the narrow right-column card on a connector setup
// page (design/specs/app-connectors.html §II).
//
// Two variants, ONE box: the stock small Card. Its corners, ring, shadow, inner
// space and title are those of the stock parts; the spaces between the title, the
// line, the status and the action are those of the drawing. retro.css draws the box
// of the retro theme on the same slots (cinatra#8163).
//
//   ConnectionStatusCard  (single connection): heading "Connection status", a
//     status badge or unknown-status message, and the Check action.
//
//   ConnectionsStatusCard (many connections): heading "Connections status"
//     (plural), ONE count badge per status IN PLAY (e.g. "2 Connected",
//     "1 Disconnected"), NO Check, and in its place a link-style "All
//     connections" that opens the Connections tab.
//
// Both are PRESENTATIONAL: the interactive control (Check button / All-
// connections link) is passed as `action`, so the card stays server-safe and
// the parent owns the probe + navigation. The action stands at the bottom
// right, in its own width; retro.css draws it over the full width in the single
// box. With no status in play, the several-connections box has its action in the
// status row.
// ---------------------------------------------------------------------------

/**
 * The box of both variants: the title, a line, the status, and the action at the
 * bottom right. An arrow at the end of the action ends at the edge of the content:
 * the 3.67px are the border of the Button and the empty part of the 16px icon.
 */
function StatusBox({
  heading,
  action,
  children,
  className,
  "data-variant": variant,
  ...props
}: Omit<React.ComponentProps<typeof Card>, "size"> & {
  heading: string;
  action?: React.ReactNode;
  "data-variant": "single" | "multi";
}) {
  return (
    <Card
      data-slot="connection-status-card"
      data-variant={variant}
      size="sm"
      className={cn("gap-0", className)}
      {...props}
    >
      <CardHeader className="pb-[11px]">
        <CardTitle>{heading}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap gap-2 border-t pt-3.5">
          {children}
        </div>
      </CardContent>
      {action ? (
        <CardFooter
          className={cn(
            "justify-end has-data-[icon=inline-end]:-mr-[3.67px]",
            variant === "single" ? "pt-[15px]" : "pt-3.5",
          )}
        >
          {action}
        </CardFooter>
      ) : null}
    </Card>
  );
}

export interface ConnectionStatusCardProps
  extends Omit<React.ComponentProps<"div">, "children"> {
  /** Live connection status, or null to show a message when the status is unknown. */
  status: ConnectionStatus | null;
  /** Override the badge label or the default "Status not known" message. */
  label?: string;
  /**
   * The Check control, at the bottom right beneath the status. Presentational by
   * design: pass the interactive button (e.g. `<Button variant="outline">`).
   */
  action?: React.ReactNode;
  /** Heading text; defaults to the spec's "Connection status". */
  heading?: string;
}

/** Single-connection status card (spec §II "One connection", right column). */
export function ConnectionStatusCard({
  status,
  label,
  heading = "Connection status",
  ...props
}: ConnectionStatusCardProps) {
  return (
    <StatusBox data-variant="single" heading={heading} {...props}>
      {status === null ? (
        <p className="text-sm text-muted-foreground">
          {label ?? "Status not known"}
        </p>
      ) : (
        <ConnectionStatusBadge status={status} label={label} />
      )}
    </StatusBox>
  );
}

export interface ConnectionsStatusCardProps
  extends Omit<React.ComponentProps<"div">, "children"> {
  /**
   * Count per status. Only statuses with a count > 0 render a badge, in the
   * canonical order Connected → Disconnected → Checking ("only the statuses in
   * play", spec §II "Multiple connections").
   */
  counts: Partial<Record<ConnectionStatus, number>>;
  /**
   * The "All connections" control that opens the Connections tab: a link-style
   * button at the bottom right. NO Check on the multi-connection card (spec §II).
   * With no status in play it stands where the badges stand, so a caller can
   * say there that there is no connection yet.
   */
  action?: React.ReactNode;
  /** Heading text; defaults to the spec's plural "Connections status". */
  heading?: string;
}

const STATUS_ORDER: ConnectionStatus[] = [
  "connected",
  "disconnected",
  "checking",
];

/** Multi-connection roll-up status card (spec §II "Multiple connections"). */
export function ConnectionsStatusCard({
  counts,
  action,
  heading = "Connections status",
  ...props
}: ConnectionsStatusCardProps) {
  const inPlay = STATUS_ORDER.filter((s) => (counts[s] ?? 0) > 0);
  const empty = inPlay.length === 0;
  return (
    <StatusBox
      data-variant="multi"
      heading={heading}
      action={empty ? undefined : action}
      {...props}
    >
      {empty
        ? action
        : inPlay.map((s) => (
            <ConnectionStatusBadge key={s} status={s} count={counts[s]} />
          ))}
    </StatusBox>
  );
}
