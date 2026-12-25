import "server-only";

// The name and the link the run-start refusal panel shows for a connector.
// The link follows the start's own decision (`refusalHref`): a connector
// outside the catalog leads to the connectors page (cinatra#4107), a catalog
// connector to its setup page when THIS reader may open it.

import type { ActorContext } from "@/lib/authz/actor-context";
import { resolveConnectorRouteIdentity } from "@/lib/connector-route-identity.server";
import { resolveRuntimeConnectorCardRecord } from "@/lib/extension-install-resolution";
import { CONNECTORS_PAGE_HREF } from "@/lib/unlisted-connector-requirement";

export async function resolveConnectorRefusalTarget(input: {
  packageId: string;
  displayName: string;
  refusalHref: string | undefined;
  route: { vendor: string; slug: string; settingsHref: string } | null;
  actor: ActorContext;
}): Promise<{ displayName: string; settingsHref: string | null }> {
  const { packageId, displayName, route, actor } = input;
  if (input.refusalHref === CONNECTORS_PAGE_HREF) {
    const card = await resolveRuntimeConnectorCardRecord(packageId, actor).catch(() => null);
    return { displayName: card?.displayName.trim() || displayName, settingsHref: CONNECTORS_PAGE_HREF };
  }
  if (!route) return { displayName, settingsHref: null };
  const identity = await resolveConnectorRouteIdentity({ vendor: route.vendor, slug: route.slug, subroute: "setup" }, actor);
  return identity.kind === "identity" && identity.packageId === packageId
    ? { displayName: identity.displayName.trim() || displayName, settingsHref: route.settingsHref }
    : { displayName, settingsHref: null };
}
