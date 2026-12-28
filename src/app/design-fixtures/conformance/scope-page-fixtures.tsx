"use client";

import { useReducer } from "react";
import { useRouter } from "next/navigation";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { visibleNavGroups } from "@/components/app-sidebar";
import { NavGroup } from "@/components/nav-group";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider } from "@/components/ui/sidebar";
import { ScopeSurfacePage, ScopeSurfaceTabEmpty } from "@/components/scope-surface-page";
import { EntityScopeTabs } from "@/components/entity-scope-tabs";
import { scopeSurfaceSettingsHref, scopeSurfaceTabHrefs } from "@/lib/scope-surfaces";
import { ScopeAddDashboardButton } from "@/components/dashboards/scope-add-dashboard-button";
import { ScopeAddSourcesProvider } from "@/components/dashboards/scope-add-sources";
import { WorkspaceAddDashboardButton } from "@/components/dashboards/workspace-add-dashboard-button";
import type { ScopeDashboardTabRow } from "@/components/dashboards/scope-dashboards-contract";
import {
  ScopeDashboardsTab,
  ScopeDashboardsTabError,
  ScopeDashboardsTabLoading,
} from "@/components/dashboards/scope-dashboards-tab";

function row(dashboardId: string, name: string, home?: string): ScopeDashboardTabRow {
  return {
    dashboardId, name, metaLine: "Updated yesterday",
    canonicalHref: `${home ?? ""}/dashboards/${dashboardId}`,
    relation: home === undefined ? "listed" : "home",
    canRemove: home === undefined,
  };
}

type Variant = "populated" | "empty" | "error" | "loading";
type Scope = "team" | "personal" | "workspace";

function scopeRows(scope: Scope, variant: Variant): ScopeDashboardTabRow[] {
  if (variant !== "populated") return [];
  if (scope !== "team") return [row("overview", "Overview", scope === "workspace" ? "/workspace" : "")];
  return [row("overview", "Overview", "/teams/growth"), row("sales", "Sales"), row("retention", "Retention")];
}

function dashboardBody(
  scope: Scope,
  variant: Variant,
  rows = scopeRows(scope, variant),
  removeRow?: (id: string) => void,
) {
  if (variant === "error") return <ScopeDashboardsTabError />;
  // No page uses this drawn loading state yet.
  if (variant === "loading") return <ScopeDashboardsTabLoading />;
  const team = scope === "team";
  return (
    <ScopeDashboardsTab
      data={{ scopeKind: scope, rows, canManage: team }}
      caption={team ? { kind: "entity", entityLabel: "Team: Growth" } : { kind: scope === "personal" ? "own" : "workspace" }}
      removal={team ? { removeListing: async (id) => {
        removeRow?.(id);
        return { ok: true } as const;
      } } : undefined}
      add={team ? (
        <ScopeAddSourcesProvider scopeLabel="Team: Growth" reference={{
          listCandidates: async () => [],
          addListing: async () => ({ ok: true } as const),
          requestPromotion: async () => ({ ok: true } as const),
        }}>
          <ScopeAddDashboardButton />
        </ScopeAddSourcesProvider>
      ) : scope === "workspace" ? (
        <WorkspaceAddDashboardButton reference={null} createDashboard={async () => ({ ok: false, reason: "denied" } as const)} />
      ) : null}
    />
  );
}

// Not "Workspace": the page falls back to that word, so it would prove nothing.
const WORKSPACE_NAME = "Example workspace";

// Each shell owns its main landmark, title and crumbs on a separate harness URL.
export function WorkspaceFixture({ variant }: { variant: Variant | "assistants" }) {
  const assistants = variant === "assistants";
  return (
    <div
      data-surface-id={assistants ? "workspace-scope-empty-tab" : "workspace-scope-page"}
      data-variant={assistants ? "empty" : variant}
      data-identity-display-name={WORKSPACE_NAME}
    >
      <ScopeSurfacePage
        scope={{ kind: "workspace" }}
        tab={assistants ? "assistants" : "dashboards"}
        title={WORKSPACE_NAME}
        description="Everything in this application — the scope above every organization."
        body={assistants ? <ScopeSurfaceTabEmpty tab="assistants" read /> : dashboardBody("workspace", variant)}
      />
    </div>
  );
}

function ready(node: HTMLDivElement | null) {
  if (node) node.dataset.ready = "true";
}

type Listing = { stored: ScopeDashboardTabRow[]; shown: ScopeDashboardTabRow[] };

// As on the server: a removal changes what is stored, only a refresh shows it.
function listing(rows: Listing, action: "refresh" | { remove: string }): Listing {
  if (action === "refresh") return { ...rows, shown: rows.stored };
  return { ...rows, stored: rows.stored.filter((entry) => entry.dashboardId !== action.remove) };
}

function EntityFixture({ variant, personal = false }: { variant: Variant; personal?: boolean }) {
  const router = useRouter();
  const scope = personal ? { kind: "personal" } as const : { kind: "team", id: "growth" } as const;
  const [rows, dispatch] = useReducer(listing, scopeRows(scope.kind, variant), (all) => ({ stored: all, shown: all }));
  return (
    <div
      ref={ready}
      data-surface-id="scope-dashboards-tab"
      data-variant={personal ? "personal" : variant}
      data-scope-has-settings={!personal}
    >
      <EntityScopeTabs {...scopeSurfaceTabHrefs(scope)} settingsHref={scopeSurfaceSettingsHref(scope)} active="dashboards" />
      <AppRouterContext.Provider value={{ ...router, refresh: () => dispatch("refresh") }}>
        {dashboardBody(scope.kind, variant, rows.shown, (id) => dispatch({ remove: id }))}
      </AppRouterContext.Provider>
    </div>
  );
}

export function ScopePageFixtures() {
  const management = visibleNavGroups().find((group) => group.title === "Management")!;
  return (
    <>
      <div ref={ready} data-surface-id="sidebar-workspace-entry" data-variant="populated">
        <SidebarProvider className="min-h-0">
          <TooltipProvider>
            <NavGroup {...management} />
          </TooltipProvider>
        </SidebarProvider>
      </div>
      <EntityFixture variant="populated" />
      <EntityFixture variant="populated" personal />
      <EntityFixture variant="empty" />
      <EntityFixture variant="error" />
      <EntityFixture variant="loading" />
    </>
  );
}
