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
// Connection state uses the stock badge tint, with no class override:
// `StatusBadge variant="success"` (connected, `PlugConnected` plus the
// optional `connectedLabel` count) and `Badge variant="destructive"`
// (disconnected, `Unplug`). This replaces the solid chip of cinatra#1014.
//
// cinatra#2356 (epic #2353, design/specs/app-connectors.html version 0.7.0 pinned at
// design@3d33cc800) replaces the connected glyph: `PlugZap` (a half plug + a
// lightning bolt) never paired visually with `Unplug`, so the spec draws the
// Connected mark as the two halves of `Unplug` with the gap closed. lucide has
// no such icon, so the first-party `PlugConnected` glyph is defined ONCE in
// `@cinatra-ai/sdk-ui/icons` (sdk-ui sits BELOW this package in the dependency
// graph) and consumed by every render site — no per-package twins.
//
// `iconOnly` draws the round icon-only badge of the `/connectors` tile (spec
// section I): 24x24, padding 0, rounded-full, a 14px glyph, the same stock
// tint. The count label then lives only in the aria-label. The setup-page
// header keeps the default pill.
const ICON_ONLY_BADGE =
  "h-6 w-6 rounded-full p-0 has-data-[icon=inline-start]:pl-0 [&>svg]:size-3.5!";

export function ConnectorBadge({
  connected,
  label,
  iconOnly = false,
}: {
  connected: boolean;
  label?: string;
  iconOnly?: boolean;
}) {
  const shape = iconOnly ? ICON_ONLY_BADGE : undefined;
  if (connected) {
    return (
      <StatusBadge
        variant="success"
        data-testid="connector-badge"
        data-connected=""
        className={shape}
        aria-label={label ? `Connected (${label})` : "Connected"}
      >
        <PlugConnected data-icon="inline-start" aria-hidden="true" />
        {label && !iconOnly ? <span aria-hidden="true">{label}</span> : null}
      </StatusBadge>
    );
  }
  return (
    <Badge
      variant="destructive"
      data-testid="connector-badge"
      className={shape}
      aria-label="Not connected"
    >
      <Unplug data-icon="inline-start" aria-hidden="true" />
    </Badge>
  );
}
