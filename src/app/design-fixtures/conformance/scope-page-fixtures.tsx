"use client";

import { useState, type MouseEvent } from "react";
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

function dashboardBody(scope: "team" | "personal" | "workspace", variant: Variant, removed?: (id: string) => void) {
  if (variant === "error") return <ScopeDashboardsTabError />;
  // No page uses this drawn loading state yet.
  if (variant === "loading") return <ScopeDashboardsTabLoading />;
  const team = scope === "team";
  const home = team ? "/teams/growth" : scope === "workspace" ? "/workspace" : "";
  const rows = [row("overview", "Overview", home)];
  if (team) rows.push(row("sales", "Sales"), row("retention", "Retention"));
  return (
    <ScopeDashboardsTab
      data={{ scopeKind: scope, rows: variant === "empty" ? [] : rows, canManage: team }}
      caption={team ? { kind: "entity", entityLabel: "Team: Growth" } : { kind: scope === "personal" ? "own" : "workspace" }}
      removal={team ? { removeListing: async (id) => {
        removed?.(id);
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

// Each shell owns its main landmark, title and crumbs on a separate harness URL.
export function WorkspaceFixture({ variant }: { variant: Variant | "assistants" }) {
  const assistants = variant === "assistants";
  return (
    <div
      data-surface-id={assistants ? "workspace-scope-empty-tab" : "workspace-scope-page"}
      data-variant={assistants ? "empty" : variant}
      data-identity-display-name="Workspace"
    >
      <ScopeSurfacePage
        scope={{ kind: "workspace" }}
        tab={assistants ? "assistants" : "dashboards"}
        title="Workspace"
        description="Everything in this application — the scope above every organization."
        body={assistants ? <ScopeSurfaceTabEmpty tab="assistants" read /> : dashboardBody("workspace", variant)}
      />
    </div>
  );
}

function ready(node: HTMLDivElement | null) {
  if (node) node.dataset.ready = "true";
}

function recordLink(event: MouseEvent<HTMLDivElement>) {
  const link = (event.target as Element).closest("a");
  if (!link) return;
  event.preventDefault();
  if (link.pathname === "/workspace") event.currentTarget.dataset.outcome = "workspace";
  if (link.pathname === "/teams/growth/dashboards/overview") {
    event.currentTarget.dataset.outcome = "dashboard-canonical";
  }
}

function EntityFixture({ variant, personal = false }: { variant: Variant; personal?: boolean }) {
  const router = useRouter();
  const [removed, setRemoved] = useState<string>();
  const scope = personal ? { kind: "personal" } as const : { kind: "team", id: "growth" } as const;
  return (
    <div
      ref={ready}
      data-surface-id="scope-dashboards-tab"
      data-variant={personal ? "personal" : variant}
      data-scope-has-settings={!personal}
      data-outcome={removed === "sales" ? "listing-removed" : undefined}
      onClickCapture={recordLink}
    >
      <EntityScopeTabs {...scopeSurfaceTabHrefs(scope)} settingsHref={scopeSurfaceSettingsHref(scope)} active="dashboards" />
      {/* Remove still calls refresh after success. Keep the fixture local. */}
      <AppRouterContext.Provider value={{ ...router, refresh: () => undefined }}>
        {dashboardBody(scope.kind, variant, setRemoved)}
      </AppRouterContext.Provider>
    </div>
  );
}

export function ScopePageFixtures() {
  const management = visibleNavGroups().find((group) => group.title === "Management")!;
  return (
    <>
      <div ref={ready} data-surface-id="sidebar-workspace-entry" data-variant="populated" onClickCapture={recordLink}>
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
