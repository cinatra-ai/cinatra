import type { ReactNode } from "react";
import { PlugZap } from "lucide-react";
import SiAnthropic from "@icons-pack/react-simple-icons/icons/SiAnthropic.mjs";
import { McpIcon } from "@/components/domain-icons";

// ---------------------------------------------------------------------------
// Connector brand icons (cinatra#1325, cinatra#4517).
//
// A connector declares its own brand mark with `cinatra.logo`; the generated
// extension manifest carries it as `logo` (a sanitized inline-SVG data URI).
// `/connectors` and the marketplace card draw that declared logo first. The
// slug-keyed map below holds the connectors whose package declares no logo yet,
// plus the two LLM providers whose tiles the setup model step draws from this
// map; each entry goes once nothing reads it.
//
// `/connectors` consumes `iconForSlug` (mark, else a neutral plug); the
// marketplace card and the setup model step consume `connectorBrandIcon` (mark,
// else null). No React state / hooks here, so it is a plain shared leaf.
//
// Keyed by the connector slug = the scoped npm name minus its scope, matching
// the `/connectors` registry slug and `marketplace-card-model.deriveIconSlug`.
// ---------------------------------------------------------------------------

function OpenAIIcon() {
  return (
    <svg width={20} height={20} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d={"M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052" + "v" + "5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.843-3.368L15.116 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.104v-5.678a.79.79 0 0 0-.407-.666zm2.01-3.023-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08-4.778 2.758a.795.795 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z"}/>
    </svg>
  );
}

function ApifyIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5" aria-hidden="true">
      <path d="M12 3L4 7v5c0 4.4 3.4 8.5 8 9.5 4.6-1 8-5.1 8-9.5V7l-8-4z" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const ICON_BY_SLUG = new Map<string, ReactNode>([
  ["openai-connector", <OpenAIIcon key="openai" />],
  ["anthropic-connector", <SiAnthropic key="anthropic" size={20} color="default" aria-hidden="true" />],
  ["apify-connector", <ApifyIcon key="apify" />],
  ["mcp-server-connector", <McpIcon key="mcp-server" className="h-5 w-5" aria-hidden="true" />],
]);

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
 * has its own emblem tail.) The plug carries no colour of its own: it inks
 * the tile's navy, which stays legible on the white logo tile in both palettes.
 */
export function iconForSlug(slug: string): ReactNode {
  return (
    connectorBrandIcon(slug) ?? (
      <PlugZap className="h-5 w-5" aria-hidden="true" />
    )
  );
}
