"use client";

// ---------------------------------------------------------------------------
// §I Library toolbar — search · facet · scope · Upload (cinatra#2449, spec
// design@f4489c5d `specs/app-artifacts.html` L311–319: "Toolbar: search ·
// facet · scope — no mode control, the library is the lone view").
//
// Replaces the former GET-form shell (static "Scope: Workspace" span + an
// "Apply" submit no other filter bar has) with the canonical live-filtering
// composition the other list pages use: the shared <Toolbar> primitives, a
// debounced URL-backed search, the Type facet Select navigating on change,
// and the canonical <ScopeFilterCombobox> (the SAME shared control
// /connectors and /skills mount) owning `?scope=`.
//
// URL mechanics mirror SkillsToolbar: search and facet clone the CURRENT
// search params and mutate only their own key (`pushWith` over a ref that is
// optimistically advanced before navigating), so q / facet / scope changes
// preserve one another; the scope picker is the route-agnostic combobox,
// which reads the latest committed params itself and preserves every other
// key on write.
//
// The Upload affordance (§VI) stays at the toolbar's right edge; it is
// composed by the server-side shell (library-mode.tsx) and passed in as
// `uploadAction`, so the §VI ownership pins stay where they live.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { BoundedSelectContent } from "@/components/bounded-overlays";
import {
  Select,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Toolbar,
  ToolbarGroup,
  ToolbarSearchGroup,
  ToolbarSearchInput,
  ToolbarSeparator,
} from "@/components/ui/toolbar";
import { ScopeFilterCombobox } from "@/components/scope-filter-combobox";
import { readArtifactsScope } from "@/components/artifacts/library-scope-reading";
import type { AvailableScopes } from "@/components/access-scope";
import type { ScopeToken } from "@/lib/scope-filter";

const ALL_FACETS = "__all__";

type LibraryToolbarProps = {
  /** The committed `?q=` value (server-resolved). */
  query?: string;
  facetOptions: Array<{ value: string; label: string }>;
  selectedFacet?: string;
  /** The active scope selection (server-resolved by the canonical parser). */
  scopeValue: ScopeToken[];
  scopes: AvailableScopes;
  /** The §VI Upload affordance, composed by the server shell. */
  uploadAction: React.ReactNode;
};

export function LibraryToolbar({
  query,
  facetOptions,
  selectedFacet,
  scopeValue,
  scopes,
  uploadAction,
}: LibraryToolbarProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // Committed-query reconcile happens DURING render (the sanctioned
  // prop-change pattern; a setState-in-effect is a lint error).
  const committedQuery = query ?? "";
  const [syncedQuery, setSyncedQuery] = useState(committedQuery);
  const [searchValue, setSearchValue] = useState(committedQuery);
  if (syncedQuery !== committedQuery) {
    setSyncedQuery(committedQuery);
    setSearchValue(committedQuery);
  }

  // Always read the LATEST params at push time (the SkillsToolbar ref
  // pattern): the debounced search timeout closes over the render at
  // typing-start; without this ref it would push a stale facet/scope set and
  // silently revert them — breaking the URL-as-source-of-truth guarantee.
  const searchParamsRef = useRef(searchParams?.toString() ?? "");
  useEffect(() => {
    searchParamsRef.current = searchParams?.toString() ?? "";
  }, [searchParams]);

  function pushWith(updates: Record<string, string | null>) {
    const params = new URLSearchParams(searchParamsRef.current);
    for (const [key, value] of Object.entries(updates)) {
      if (value === null || value === "") params.delete(key);
      else params.set(key, value);
    }
    const qs = params.toString();
    // Optimistically advance the ref BEFORE navigating so a second push fired
    // before this navigation commits reads the just-applied params instead of
    // reverting them. The [searchParams] effect later reconciles with reality.
    searchParamsRef.current = qs;
    router.push(qs ? `${pathname}?${qs}` : pathname);
  }

  // Debounced search → `?q=`, preserving facet/scope.
  useEffect(() => {
    const trimmed = searchValue.trim();
    if (trimmed === committedQuery) return;
    const timeoutId = window.setTimeout(() => {
      pushWith({ q: trimmed || null });
    }, 180);
    return () => window.clearTimeout(timeoutId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchValue]);

  // OPTIMISTIC facet value, reconciled from the server-resolved prop during
  // render (the sanctioned prop-change pattern) — the trigger label must not
  // lag the pick while the navigation commits.
  const serverFacet = selectedFacet ?? ALL_FACETS;
  const [syncedFacet, setSyncedFacet] = useState(serverFacet);
  const [facetValue, setFacetValue] = useState(serverFacet);
  if (syncedFacet !== serverFacet) {
    setSyncedFacet(serverFacet);
    setFacetValue(serverFacet);
  }

  function selectFacet(next: string) {
    setFacetValue(next);
    // The cleared facet ("Type: All") drops the param, like the cleared scope.
    pushWith({ facet: next === ALL_FACETS ? null : next });
  }

  return (
    // §Responsive: "On a narrow viewport the toolbar wraps — the search
    // field takes the full row, the Type / Scope / Upload controls wrap
    // beneath it, and Upload stays reachable (never behind an overflow)"
    // (cinatra#3283). The shared bar scrolls horizontally by default, which
    // carries Scope and Upload off-canvas on a phone width; this mount wraps
    // instead — search claims the whole first row below the small breakpoint,
    // the remaining controls flow beneath it, and the group separators (a
    // wide-row device) drop out rather than opening a wrapped row.
    <Toolbar
      aria-label="Artifacts filters"
      className="flex-wrap gap-y-1.5 overflow-x-visible"
    >
      <ToolbarSearchGroup className="max-sm:w-full max-sm:flex-none">
        <ToolbarSearchInput
          value={searchValue}
          onChange={(e) => setSearchValue(e.target.value)}
          placeholder="Search artifacts"
          aria-label="Search artifacts"
        />
      </ToolbarSearchGroup>
      <ToolbarSeparator className="max-sm:hidden" />
      <ToolbarGroup>
        <Select value={facetValue} onValueChange={selectFacet}>
          {/* Explicit accessible name (repo Select precedent): with only a
              <SelectValue/> inside, the trigger's computed name would collapse
              to the CURRENT selection ("Dashboards") after a pick. */}
          <SelectTrigger
            data-testid="artifacts-facet"
            data-conformance-id="artifacts-facet"
            data-action="filter-facet -> filtered"
            aria-label="Filter by type"
            className="h-[34px] w-auto gap-1.5 rounded-md border-line bg-surface-strong px-3 text-xs text-foreground"
          >
            <SelectValue />
          </SelectTrigger>
          <BoundedSelectContent>
            <SelectItem value={ALL_FACETS}>Type: All</SelectItem>
            {facetOptions.map((f) => (
              <SelectItem key={f.value} value={f.value}>
                {f.label}
              </SelectItem>
            ))}
          </BoundedSelectContent>
        </Select>
      </ToolbarGroup>
      <ToolbarSeparator className="max-sm:hidden" />
      <ToolbarGroup>
        {/* Artifacts carry no admin-only visibility tier, so the "Workspace:
            Admins only" row is not offered (a stale ?scope=admin collapses to
            the default via the canonical parser). */}
        {/* cinatra#3229 — §I draws the control as "Scope: Workspace": the field
            first, its value second, like the Type control beside it. The
            reading is elected here, at this mount only. */}
        <ScopeFilterCombobox
          id="artifacts-scope-filter"
          value={scopeValue}
          scopes={scopes}
          showAdmin={false}
          summarizeSelection={readArtifactsScope}
        />
      </ToolbarGroup>
      <div aria-hidden className="flex-1" />
      <ToolbarGroup>{uploadAction}</ToolbarGroup>
    </Toolbar>
  );
}
