/**
 * /agents screen.
 *
 * Renders a real drizzle-cube dashboard (composable pieces + the
 * Cinatra-owned toolbar) themed to shadcn tokens. The page is a server
 * component that:
 *
 *   1. Resolves the better-auth session -> Cinatra SecurityContext.
 *      Unauthenticated callers get a redirect to /sign-in.
 *   2. Reads the seeded `system-agents-default` dashboard from the DB
 *      via the dashboards store. If missing, mounts AGENTS_DEFAULT_CONFIG
 *      directly - first save materializes the row via
 *      upsertDashboardConfig.
 *   3. Mounts the apiVersion 1.2 `<EmbeddedDrizzleCubeDashboardGrid>` (the single
 *      PortletHost analytics-grid renderer) editable, threading the same page
 *      anchor + Grid/Rows modes + save action the legacy grid used (#328).
 *
 * Page chrome lives inside Cinatra's standard `<Main>` + `<PageHeader>`
 * + `<PageContent>` shell.
 *
 * Mounted at /agents/executions (cinatra#1007 — moved from the bare /agents,
 * which now serves the "All Agents" run-agent picker instead). The
 * All Agents / Executions <AgentsTabNav> renders directly beneath the
 * PageHeader on both routes.
 */
import "server-only";
import Link from "next/link";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { Play, Plus } from "lucide-react";

import { Main } from "@/components/layout/main";
import { PageContent } from "@/components/page-content";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { AgentsTabNav } from "@/components/agents-tab-nav";

import { getAuthSession, signInRedirectTarget } from "@/lib/auth-session";

import { buildSecurityContextFromSession } from "../auth/security-context";
import { and } from "drizzle-orm";

import { dashboards, getDashboardsDb } from "../store/db";
import { type DashboardConfigV1_1 } from "../store/dashboard-config";
import { readDcConfigFromRow } from "../v12-envelope";
import {
  AGENTS_DEFAULT_CONFIG,
  agentsExecutionsConfigForScope,
  buildAgentsDashboardId,
  type AgentsExecutionsScope,
} from "../components/seed-configs/agents-default";
import { EmbeddedDrizzleCubeDashboardGrid } from "../components/embedded-drizzle-cube-dashboard-grid";
import { saveAgentsDashboardAction } from "../actions";

/**
 * Read the user's /agents layout with defense-in-depth actor filtering.
 *
 * Filters by id AND organizationId AND ownerId so that even if some other
 * MCP/server path pre-created a row with the matching composite id under a
 * DIFFERENT actor (cross-user/cross-org pre-poisoning attack), this read
 * does NOT pick it up. The mismatched row is treated as missing and we
 * render the seed.
 *
 * This is belt-and-braces alongside the schema-level prefix reservation
 * for `system-*` ids in mcp/schemas.ts.
 */
async function loadAgentsConfig(
  dashboardId: string,
  organizationId: string,
  ownerId: string,
): Promise<DashboardConfigV1_1> {
  const db = getDashboardsDb();
  const rows = await db
    .select()
    .from(dashboards)
    .where(
      and(
        eq(dashboards.id, dashboardId),
        eq(dashboards.organizationId, organizationId),
        eq(dashboards.ownerId, ownerId),
        eq(dashboards.ownerLevel, "user"),
      ),
    )
    .limit(1);
  const existing = rows[0];
  // Resolve the bare drizzle-cube config the grid mounts. After cinatra#326 the
  // persisted row is an apiVersion 1.2 analytics envelope, so unwrap the embedded
  // `config.dashboard` (an absent / corrupt / mislabeled / non-1.2 row falls
  // back to the seed — first save then materializes via upsertDashboardConfig;
  // the legacy 1.0/1.1 read path was removed in cinatra#329 after the migration).
  // #328 swapped the RENDER (now EmbeddedDrizzleCubeDashboardGrid, the PortletHost grid
  // renderer) — the data shape stays the bare DC config the view mounts.
  return readDcConfigFromRow(existing, AGENTS_DEFAULT_CONFIG);
}

export async function AgentsDashboardPage() {
  const session = await getAuthSession();
  const ctx = buildSecurityContextFromSession(session);
  if (!ctx) {
    redirect(await signInRedirectTarget());
  }
  const dashboardId = buildAgentsDashboardId(ctx.organizationId, ctx.userId);
  const initialConfig = await loadAgentsConfig(
    dashboardId,
    ctx.organizationId,
    ctx.userId,
  );

  return (
    <Main className="min-h-screen">
      <PageHeader
        title="Agents"
        description="Top recently used and latest-run agent activity"
        divider={false}
        actions={
          /* Server-rendered SSR fallback so primary CTAs stay reachable
             until the client-side dashboard toolbar hydrates (it renders
             the same actions — see `cinatra-dashboard-toolbar.tsx`).
             `dashboard-theme.css` hides this block via a `body:has(...)`
             rule that keys on the LIVE presence of the toolbar's
             `[data-cinatra-page-action]` anchor. */
          <div
            data-cinatra-page-actions-fallback="agents"
            className="flex flex-wrap items-center gap-2"
          >
            <Button asChild>
              {/* cinatra#1007: the run-agent picker moved from /agents/run to
                  /agents (the "All Agents" tab) — /agents/run no longer
                  resolves (removed, not redirected). */}
              <Link href="/agents">
                <Play data-icon="inline-start" aria-hidden="true" />
                Run agent
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link href="/chat?mode=create-agent">
                <Plus data-icon="inline-start" aria-hidden="true" />
                Create agent
              </Link>
            </Button>
          </div>
        }
      />
      {/* cinatra#3228 — the hydrated view ALWAYS mounts a toolbar: the grid inside
          PageContent renders <CinatraDashboardToolbar> for the "agents"
          anchor, whose route actions (Run agent, Create agent) plus the
          "Edit dashboard" control keep its no-controls guard from ever firing
          here. The drawing (the components reference, Toolbar): "The toolbar
          sits directly below the page header and replaces the section rule for
          that view — never stack a toolbar and the etched paired rule." So the
          strip hands its trailing rule to that toolbar, exactly as the All
          Agents tab does. While the grid is still hydrating it shows its
          "Loading dashboard" placeholder and no toolbar is mounted yet, so
          that transient skeleton draws NEITHER mark — it is a loading state,
          not a view of this page, and the prohibition it must honour (never a
          rule and a toolbar at once) holds there too; case 5 of the
          executions-toolbar-replaces-rule-3228 suite pins it. */}
      <PageContent>
        <AgentsTabNav activeTab="executions" toolbarBelow />
      </PageContent>
      <PageContent className="flex flex-col gap-6 pb-8">
        <EmbeddedDrizzleCubeDashboardGrid
          dashboard={initialConfig}
          editable
          onSave={saveAgentsDashboardAction}
          pageAnchor="agents"
          dashboardModes={["grid", "rows"]}
        />
      </PageContent>
    </Main>
  );
}

/**
 * The Executions tab of a SCOPE (cinatra#3693): "Each scope carries an
 * **Executions** tab that lists that scope's runs." The scope's own page draws
 * the chrome (its header, its tabs and the All Agents | Executions strip); this
 * is the body below them — the seed's two portlets narrowed to the runs
 * launched from that scope (`agentsExecutionsConfigForScope`).
 *
 * READ-ONLY, AND NO ROUTE TOOLBAR. The bare tab saves its layout into ONE row
 * per organization and user (`buildAgentsDashboardId`); a save from here would
 * write this scope's filter into it. And the toolbar's route actions address
 * the bare Agents tree, which would walk the reader out of the scope. So the
 * grid is mounted as the embedded read-only grid, as the entity detail
 * dashboards are, and no saved layout is read.
 */
export async function ScopedAgentsExecutionsBody({
  launchScope,
}: {
  launchScope: AgentsExecutionsScope;
}) {
  const session = await getAuthSession();
  const ctx = buildSecurityContextFromSession(session);
  if (!ctx) {
    redirect(await signInRedirectTarget());
  }
  return (
    <EmbeddedDrizzleCubeDashboardGrid
      dashboard={agentsExecutionsConfigForScope(launchScope, ctx.userId)}
    />
  );
}
