import type { ReactNode } from "react";
import { PlugZap } from "lucide-react";
import { McpIcon } from "@/components/domain-icons";

// ---------------------------------------------------------------------------
// Connector brand icons (cinatra#1325, cinatra#4517).
//
// A connector declares its own brand mark with `cinatra.logo`; the generated
// extension manifest carries it as `logo` (a sanitized inline-SVG data URI).
// Every surface draws that declared logo first. The slug-keyed map below holds
// ONLY the connectors whose package declares no logo yet, so they keep the
// mark they draw today; each entry goes once its connector declares one.
//
// `/connectors` consumes `iconForSlug` (mark, else a neutral plug); the
// marketplace card consumes `connectorBrandIcon` (mark, else null → the card's
// own catalog/emblem tiers); the setup step consumes `connectorDeclaredIcon`.
// No React state / hooks here, so it is a plain shared leaf.
//
// Keyed by the connector slug = the scoped npm name minus its scope, matching
// the `/connectors` registry slug and `marketplace-card-model.deriveIconSlug`.
// ---------------------------------------------------------------------------

function ApifyIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5" aria-hidden="true">
      <path d="M12 3L4 7v5c0 4.4 3.4 8.5 8 9.5 4.6-1 8-5.1 8-9.5V7l-8-4z" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const ICON_BY_SLUG = new Map<string, ReactNode>([
  ["apify-connector", <ApifyIcon key="apify" />],
  ["mcp-server-connector", <McpIcon key="mcp-server" className="h-5 w-5" aria-hidden="true" />],
]);

/**
 * The icon for a connector package: the logo it declares itself (the generated
 * manifest's `logo`), else the map mark for its slug, else `null`.
 */
export function connectorDeclaredIcon(
  packageName: string,
  manifest: Readonly<Record<string, { logo?: string | null } | undefined>>,
): ReactNode | null {
  const logo = manifest[packageName]?.logo;
  if (logo) {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- bounded, sanitized inline-SVG data URI from the generated manifest (no remote fetch)
      <img src={logo} alt="" aria-hidden="true" className="size-5 object-contain" />
    );
  }
  return connectorBrandIcon(packageName.slice(packageName.lastIndexOf("/") + 1));
}

/**
 * The host brand mark for a connector slug, or `null` when the slug has no
 * mapped mark. The marketplace extension card's CLIENT-ICON-MAP tier
 * (cinatra#1325): a null result falls through to the card's own catalog-icon /
 * vendor-logo / kind-emblem tiers rather than a neutral plug (the card owns its
 * own terminal emblem — `/connectors` owns the plug).
 */
export function connectorBrandIcon(slug: string): ReactNode | null {
  return ICON_BY_SLUG.get(slug) ?? null;
}

/**
 * The `/connectors` grid icon for a slug: the mapped brand mark, else a neutral
 * connector plug so a newly-added connector still reads AS a connector until its
 * mark is mapped. (The marketplace card uses `connectorBrandIcon` instead — it
 * has its own emblem tail.)
 */
export function iconForSlug(slug: string): ReactNode {
  return (
    connectorBrandIcon(slug) ?? (
      <PlugZap className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
    )
  );
}
