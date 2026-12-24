"use client";

import { Unplug } from "lucide-react";
import { PlugConnected } from "@cinatra-ai/sdk-ui/icons";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";

// ---------------------------------------------------------------------------
// Shared connection-status badge (#682 card grid + the connector setup-page header)
// ---------------------------------------------------------------------------
//
// The SINGLE source of truth for the connector connection-status badge. Both
// the `/connectors` card grid (`connectors-client.tsx`) and the host-injected
// setup-page header badge (the dispatch route `page.tsx`) render THIS
// component, so the card badge and the setup-page badge stay byte-identical
// (visual parity is structural, not copy-paste).
//
// Connection state uses the stock badge tint in the default theme:
// `StatusBadge variant="success"` (connected, `PlugConnected` plus the
// optional `connectedLabel` count) and `Badge variant="destructive"`
// (disconnected, `Unplug`). The retro pack keeps the solid chip of
// cinatra#1014 through the chip class below.
//
// cinatra#2356 (epic #2353, design/specs/app-connectors.html version 0.7.0 pinned at
// design@3d33cc800) replaces the connected glyph: `PlugZap` (a half plug + a
// lightning bolt) never paired visually with `Unplug`, so the spec draws the
// Connected mark as the two halves of `Unplug` with the gap closed. lucide has
// no such icon, so the first-party `PlugConnected` glyph is defined ONCE in
// `@cinatra-ai/sdk-ui/icons` (sdk-ui sits BELOW this package in the dependency
// graph) and consumed by every render site — no per-package twins.
// The ground is the tint token with `!`: it wins against the stock
// `dark:bg-<tone>/20` without a `dark:` utility of this file. Outside the
// retro pack the token is the stock tint (10% light, 20% dark), so the badge
// draws as the stock variant. The retro pack sets --status-chip-* (retro.css)
// and the badge is the solid chip of the retro drawing.
const CONNECTED_CHIP =
  "bg-success-tint! text-[color:var(--status-chip-success-ink,var(--success))] [font-weight:var(--status-chip-weight,var(--font-weight-medium))]!";
const DISCONNECTED_CHIP =
  "bg-destructive-tint! text-[color:var(--status-chip-destructive-ink,var(--destructive))]";

export function ConnectorBadge({ connected, label }: { connected: boolean; label?: string }) {
  if (connected) {
    return (
      <StatusBadge
        variant="success"
        data-testid="connector-badge"
        data-connected=""
        className={CONNECTED_CHIP}
        aria-label={label ? `Connected (${label})` : "Connected"}
      >
        <PlugConnected data-icon="inline-start" aria-hidden="true" />
        {label ? <span aria-hidden="true">{label}</span> : null}
      </StatusBadge>
    );
  }
  return (
    <Badge
      variant="destructive"
      data-testid="connector-badge"
      className={DISCONNECTED_CHIP}
      aria-label="Not connected"
    >
      <Unplug data-icon="inline-start" aria-hidden="true" />
    </Badge>
  );
}
