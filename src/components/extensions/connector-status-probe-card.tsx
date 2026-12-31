"use client";

// The single-connection status card (design §II, "One connection", right
// column). The presentational `ConnectionStatusCard` from `@cinatra-ai/sdk-ui`
// renders the chrome (surface panel, hairline, the "Connection status" heading
// over a divider, the status badge, and a full-width Check beneath it); this
// thin client wrapper runs the check.
//
// The card has no state of its own: it reads the page's one connection state
// (`connector-connection-state.tsx`), as the buttons of the form do. That state
// starts from the host's `resolveConnectorBadgeState` — the SAME readiness
// signal the /connectors card grid reads. For a connector that the host has no
// reading for, the card runs the connector's own check once when it is drawn.
//
// Check flow (spec §II "connection status · Check flow"): pressing Check swaps
// the badge to the transient indigo "Checking…" (its icon spinning) while the
// check runs, then resolves to Connected or Disconnected; a check without an
// answer that can be read leaves the state as it was. There are two roads,
// and the card NEVER invents one:
//   1. the connector's OWN declared `status-probe.actionId` ("connectionStatus"
//      for the key-based connectors), POSTed to the host action endpoint
//      (`/api/extensions/{installId}/actions/{actionId}`);
//   2. for a connector that declares no probe (cinatra#3214), the HOST's own
//      shipped readiness road — the `recheck` callback the page binds to the
//      same `resolveConnectorBadgeState` signal that seeded this card and that
//      paints the connector's /connectors card badge.
// With neither road the Check control still renders — the drawing carries it on
// every setup page — but in the drawing's disabled treatment (greyed,
// non-interactive, `aria-disabled`), the same vocabulary §II uses for a
// Disconnect with nothing to disconnect. A control that cannot answer says so;
// it never pretends to run a probe that does not exist.
//
// This wrapper builds only the status card + Check. The canonical indigo-plug
// Connect / red-unplug Disconnect pair (design §II items 7/8/15/16) lives in the
// LEFT-column form, rendered from the connector's own `role`-tagged named
// actions; this right-column card owns the connected/disconnected badge + Check
// only.

import { useEffect, useEffectEvent, useRef } from "react";
import { RefreshCwIcon } from "lucide-react";
import { ConnectionStatusCard } from "@cinatra-ai/sdk-ui/connection-status-card";
import { Button } from "@/components/ui/button";
import { useConnectorConnection, type ConnectorReadinessReading } from "@/components/extensions/connector-connection-state";
import { checkSaysConnected, invokeAction } from "@/components/extensions/schema-config-connector-form";

export type ConnectorStatusProbeCardProps = {
  /** Addressable install id for the host action endpoint. */
  installId: string;
  /**
   * The connector's declared `status-probe` action id (e.g. "connectionStatus").
   * When absent, the connector declares no probe of its own and Check falls back
   * to the host `recheck` road below.
   */
  actionId?: string;
  /**
   * The HOST's shipped readiness road, bound to this connector by the page (a
   * server action over `resolveConnectorBadgeState`). Used by Check only when
   * the connector declares no `status-probe` of its own. Absent → Check renders
   * disabled rather than dead.
   */
  recheck?: () => Promise<ConnectorReadinessReading>;
};

export function ConnectorStatusProbeCard({
  installId,
  actionId,
  recheck,
}: ConnectorStatusProbeCardProps) {
  const { connected, connectedLabel, checking, hasReading, runCheck } = useConnectorConnection();

  // No road at all -> the control renders in the drawing's disabled treatment.
  // This state IS reachable from the product: the setup page threads `recheck`
  // only for a connector the host actually registers a readiness probe for
  // (cinatra#3214 convergence), so a connector with neither a declared
  // `status-probe` nor a registered host probe gets the disabled Check rather
  // than one that could only ever repeat the registry's generic default.
  const checkable = Boolean(actionId) || Boolean(recheck);

  const check = () =>
    runCheck(async () => {
      if (!actionId) return recheck!();
      const answer = await invokeAction(installId, actionId, {});
      // A check of the connector's own says only yes or no, so a count that is shown stays.
      return answer.outcomeUnknown ? { connected: false, unknown: true } : { connected: checkSaysConnected(answer), connectedLabel };
    });

  // The host has no reading for this connector, so after a load only the
  // connector's own check can say whether it is connected. The ref keeps it at one
  // request when React runs the effect twice (Strict Mode).
  const asked = useRef(false);
  const askOnLoad = useEffectEvent(() => {
    if (asked.current || hasReading || !actionId) return;
    asked.current = true;
    void check();
  });
  useEffect(() => askOnLoad(), []);

  return (
    <ConnectionStatusCard
      data-testid="connector-status-probe-card"
      status={checking ? "checking" : connected ? "connected" : "disconnected"}
      // Only the connected badge carries the richer label (e.g. a count); the transient
      // and disconnected states use the badge's own canonical labels.
      label={connected && !checking ? connectedLabel : undefined}
      action={
        <Button
          type="button"
          variant="outline"
          onClick={() => void check()}
          disabled={checking || !checkable}
          aria-disabled={checking || !checkable}
        >
          <RefreshCwIcon />
          Check
        </Button>
      }
    />
  );
}
