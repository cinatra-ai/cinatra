"use client";

import { useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import type {
  FieldRendererProps,
} from "./field-renderer-registry";
import { humanizeFieldName } from "./humanize-field-name";

// ---------------------------------------------------------------------------
// ContextSelector HITL Renderer.
//
// Interactive selection UI for an agent's contextSlot. The renderer
// expects the parent surface to PRE-POPULATE `value.candidates` with the
// resolved refs. The renderer does NOT call the resolver itself
// (separation: resolver runs on the server; renderer is presentational +
// selection-state).
//
// Display rules:
//   - Each ref is tagged with its source scope (project / team / org /
//     workspace / user).
//   - Refs are grouped by source scope, narrow→broad.
//   - Override/accumulate manifest mode is displayed in the header.
//   - readableOnly is reserved for a capability-registry gate; the
//     renderer reads the flag for a UI label only.
//   - `resolutionMode === "override"` → radio-style single-pick.
//     `resolutionMode === "accumulate"` → checkbox-style multi-pick
//     bounded by `minItems` / `maxItems`.
//
// Output value shape:
//   {
//     selectedRefs: ResolvedContextRef[],
//   }
// ---------------------------------------------------------------------------

// Condition: registered from the context-selection agent's manifest binding
// (kind "context-selector") with strict ID + bare-alias matching — see
// register-default-renderers.ts. The canonical ID is extension-owned data;
// this module names no extension.

// ---------------------------------------------------------------------------
// Value shape
// ---------------------------------------------------------------------------

export type ContextSelectorSourceScope =
  | "user"
  | "team"
  | "organization"
  | "workspace"
  | "project";

export type ContextSelectorCandidate = {
  artifactId: string;
  representationRevisionId: string;
  semanticAssertionId: string;
  extension: string;
  sourceScope: ContextSelectorSourceScope;
  ownerId: string;
  /** Display fields: `/api/context-resolve` fills the name with the
   *  artifact's title, and the description of an item the run cannot use with
   *  the reason (cinatra#7126). */
  displayName?: string;
  description?: string;
  /** UTF-8 bytes of a usable item's text when the step asks a person. */
  textBytes?: number;
};

export type ContextSelectorValue = {
  /** What the runtime resolved before opening this gate.
   *  Provided by the parent surface (context-agent or HITL host). */
  candidates: ContextSelectorCandidate[];
  /** The user's selection. Subset of `candidates`. */
  selectedRefs: ContextSelectorCandidate[];
  /** Manifest data echoed from the slot — drives display only. */
  slotMeta?: {
    slotId: string;
    resolutionMode: "override" | "accumulate";
    selectionMode: "interactive" | "autonomous";
    minItems?: number;
    maxItems?: number;
    readableOnly?: boolean;
    acceptedArtifactExtensions: string[];
    /** Items the run cannot use, each with the reason in `description`: shown
     *  in the list as rows that cannot be picked (cinatra#7126). */
    unusableItems?: ContextSelectorCandidate[];
    /** Items that are offered and not picked to begin with: shown in the list
     *  as any other row (cinatra#7126). */
    moreItems?: ContextSelectorCandidate[];
    /** Maximum combined text bytes for an interactive selection. */
    textRoomBytes?: number;
  };
};

function toContextSelectorValue(value: unknown): ContextSelectorValue {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    return {
      candidates: Array.isArray(v.candidates)
        ? (v.candidates as ContextSelectorCandidate[])
        : [],
      selectedRefs: Array.isArray(v.selectedRefs)
        ? (v.selectedRefs as ContextSelectorCandidate[])
        : [],
      slotMeta: (v.slotMeta && typeof v.slotMeta === "object"
        ? (v.slotMeta as ContextSelectorValue["slotMeta"])
        : undefined),
    };
  }
  return { candidates: [], selectedRefs: [] };
}

// ---------------------------------------------------------------------------
// Source-scope display helpers
// ---------------------------------------------------------------------------

const SCOPE_LABELS: Record<ContextSelectorSourceScope, string> = {
  project: "Project",
  user: "Personal",
  team: "Team",
  organization: "Organization",
  workspace: "Workspace",
};

const SCOPE_ORDER: ContextSelectorSourceScope[] = [
  "project",
  "user",
  "team",
  "organization",
  "workspace",
];

function scopeBadgeVariant(
  scope: ContextSelectorSourceScope,
): "default" | "secondary" | "outline" {
  // ScopeBadge palette would be ideal here, but the agents package
  // cannot easily import it (cross-package edge). Use the shadcn Badge
  // variant set as a near-substitute; the parent surface can override
  // by wrapping if needed.
  if (scope === "project") return "default";
  if (scope === "user") return "secondary";
  return "outline";
}

/** Group candidates by source scope, ordered narrow→broad. */
export function groupCandidatesByScope(
  candidates: ContextSelectorCandidate[],
): Array<{
  scope: ContextSelectorSourceScope;
  refs: ContextSelectorCandidate[];
}> {
  const byScope = new Map<
    ContextSelectorSourceScope,
    ContextSelectorCandidate[]
  >();
  for (const c of candidates) {
    if (!byScope.has(c.sourceScope)) byScope.set(c.sourceScope, []);
    byScope.get(c.sourceScope)!.push(c);
  }
  return SCOPE_ORDER.filter((s) => byScope.has(s)).map((s) => ({
    scope: s,
    refs: byScope.get(s)!,
  }));
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

export function ContextSelectorRenderer({
  value,
  onChange,
  disabled,
  fieldName,
}: FieldRendererProps) {
  const v = toContextSelectorValue(value);
  // Use the replay-safe composite identity (artifactId +
  // representationRevisionId + semanticAssertionId) for selection equality.
  // Keying on artifactId alone would collapse multiple eligible assertions
  // on the same artifact (different extensions) into one row.
  const refKey = (r: ContextSelectorCandidate): string =>
    `${r.artifactId}|${r.representationRevisionId}|${r.semanticAssertionId}`;

  const unusableItems = v.slotMeta?.unusableItems;
  const moreItems = v.slotMeta?.moreItems;
  // One row an item: a flow may hand over an item as a candidate and again
  // among `moreItems`.
  const listed = useMemo(() => {
    const rows = [...v.candidates, ...(moreItems ?? []), ...(unusableItems ?? [])];
    return [...new Map(rows.map((r) => [refKey(r), r])).values()];
  }, [v.candidates, moreItems, unusableItems]);
  const grouped = useMemo(() => groupCandidatesByScope(listed), [listed]);

  // Human-facing card title: humanize the slotId/fieldName the same way
  // #815 humanizes setup/HITL field labels (schema-field-renderer.tsx,
  // grouped-setup-form-renderer.tsx). slotMeta carries no authored display
  // label today, so the raw id/fieldName is the only source — mirror
  // resolveFieldLabel's fallback shape rather than showing it verbatim.
  // The inline <code> copy below intentionally stays raw (it's describing
  // the literal slot id, not labeling the card).
  const rawTitleSource = v.slotMeta?.slotId ?? fieldName;
  const humanizedTitle = rawTitleSource
    ? humanizeFieldName(rawTitleSource)
    : "Context";

  const mode = v.slotMeta?.resolutionMode ?? "accumulate";
  const maxItems = v.slotMeta?.maxItems;
  const minItems = v.slotMeta?.minItems ?? 0;
  const readableOnly = v.slotMeta?.readableOnly === true;
  const isOverride = mode === "override";

  // `selectedKeys` is derived from the same composite-key helper used by
  // toggles, avoiding two sources of truth for selection identity.

  const selectedKeys = new Set(v.selectedRefs.map(refKey));
  const unusableKeys = new Set((unusableItems ?? []).map(refKey));
  const isAtCap =
    typeof maxItems === "number" && v.selectedRefs.length >= maxItems;

  const room = v.slotMeta?.textRoomBytes;
  const remaining = !isOverride && room !== undefined
    ? room - v.selectedRefs.reduce((sum, ref) => sum + (ref.textBytes ?? 0), 0)
    : undefined;
  const exceedsRoom = (ref: ContextSelectorCandidate) =>
    remaining !== undefined && ref.textBytes !== undefined && ref.textBytes > remaining;

  const missing = minItems - v.selectedRefs.length;
  let roomPreventsMinimum = false;
  if (missing > 0 && remaining !== undefined) {
    const freeSizes = listed
      .filter((ref) => !selectedKeys.has(refKey(ref)) && !unusableKeys.has(refKey(ref)))
      .map((ref) => ref.textBytes ?? 0);
    if (freeSizes.length >= missing) {
      const smallest = freeSizes.sort((a, b) => a - b).slice(0, missing);
      roomPreventsMinimum = smallest.reduce((sum, size) => sum + size, 0) > remaining;
    }
  }

  // Centralize the userResponse envelope emit so toggle AND clear (and any
  // future caller) both produce a fresh JSON envelope. Without this, the
  // Clear button at the footer emitted `{ ...v, selectedRefs: [] }` WITHOUT
  // updating userResponse; the parent's bufferedHitlValue then merged the
  // new selectedRefs over a STALE userResponse string, and userResponse-wins
  // precedence sent the obsolete payload to WayFlow.
  const emit = (nextSelected: ContextSelectorCandidate[]) => {
    const userResponse = JSON.stringify({
      slotId: v.slotMeta?.slotId,
      resolutionMode: v.slotMeta?.resolutionMode,
      selectedRefs: nextSelected,
    });
    onChange?.({
      ...v,
      selectedRefs: nextSelected,
      userResponse,
    });
  };

  const handleToggle = (ref: ContextSelectorCandidate) => {
    const key = refKey(ref);
    if (disabled || unusableKeys.has(key)) return;
    let nextSelected: ContextSelectorCandidate[];
    if (isOverride) {
      // Single-pick: replace selection with the clicked ref.
      nextSelected = [ref];
    } else {
      const already = selectedKeys.has(key);
      if (already) {
        nextSelected = v.selectedRefs.filter((r) => refKey(r) !== key);
      } else {
        // Cap at maxItems when defined. The UI also disables unchecked
        // checkboxes at-cap (see render below) — this is a defense-in
        // -depth guard for keyboard / programmatic toggles.
        if (isAtCap || exceedsRoom(ref)) return;
        nextSelected = [...v.selectedRefs, ref];
      }
    }
    emit(nextSelected);
  };

  if (listed.length === 0) {
    // When minItems > 0 the slot is REQUIRED; the parent agent must block
    // advancing in that case (the renderer cannot enforce, but the UI copy
    // reflects the reality). minItems === 0 (optional) is the case where the
    // agent runs without context.
    const isRequired = minItems > 0;
    return (
      <Card className="border-line bg-surface backdrop-blur-none">
        <CardHeader>
          <CardTitle className="text-base/6">
            {humanizedTitle}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {isRequired ? (
            <p className="text-sm text-destructive">
              This slot requires at least {minItems} context{" "}
              {minItems === 1 ? "artifact" : "artifacts"}, but no
              eligible artifacts are available for{" "}
              <code className="text-xs">
                {v.slotMeta?.slotId ?? "this slot"}
              </code>
              . Add a matching artifact in your library before
              continuing — the agent cannot proceed.
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">
              No eligible context artifacts available for this slot. The
              agent will run without context for{" "}
              <code className="text-xs">
                {v.slotMeta?.slotId ?? "this slot"}
              </code>
              .
            </p>
          )}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-line bg-surface backdrop-blur-none">
      <CardHeader className="flex flex-col gap-2">
        <CardTitle className="text-base/6">
          {humanizedTitle}
        </CardTitle>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="outline">
            {isOverride ? "Pick one (override)" : "Combine (accumulate)"}
          </Badge>
          {typeof maxItems === "number" && (
            <span>up to {maxItems}</span>
          )}
          {minItems > 0 && <span>at least {minItems}</span>}
          {readableOnly && (
            <Badge variant="outline">readable-only</Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {grouped.map((group, idx) => (
          <div key={group.scope} className="flex flex-col gap-2">
            {idx > 0 && <Separator />}
            <div className="flex items-center gap-2">
              <Badge variant={scopeBadgeVariant(group.scope)}>
                {SCOPE_LABELS[group.scope]}
              </Badge>
              <span className="text-xs text-muted-foreground">
                ({group.refs.length}{" "}
                {group.refs.length === 1 ? "match" : "matches"})
              </span>
            </div>
            <div className="flex flex-col gap-2">
              {group.refs.map((ref) => {
                const key = refKey(ref);
                const isSelected = selectedKeys.has(key);
                // When accumulate mode is at the maxItems cap, DISABLE
                // unchecked checkboxes so the cap is visible at the UI
                // surface instead of a silent no-op on click.
                const capBlocked = !isOverride && isAtCap && !isSelected;
                const roomBlocked = !capBlocked && !isSelected && exceedsRoom(ref);
                const description = roomBlocked
                  ? "Cannot be used here: no room left beside the selected items."
                  : ref.description;
                return (
                  <Label
                    key={key}
                    className="flex items-start gap-2 rounded-control border border-line bg-surface-strong p-2"
                  >
                    <Checkbox
                      checked={isSelected}
                      disabled={disabled === true || capBlocked || roomBlocked || unusableKeys.has(key)}
                      onCheckedChange={() => handleToggle(ref)}
                      aria-label={`Select ${ref.displayName ?? ref.artifactId}`}
                    />
                    <div className="flex flex-1 flex-col gap-1">
                      <span className="text-sm font-medium text-foreground">
                        {ref.displayName ?? ref.artifactId}
                      </span>
                      {description && (
                        <span className="text-xs text-muted-foreground">
                          {description}
                        </span>
                      )}
                      <span className="text-xs text-muted-foreground">
                        {ref.extension}
                      </span>
                    </div>
                  </Label>
                );
              })}
            </div>
          </div>
        ))}
        <div className="flex items-center justify-between border-t border-line pt-2 text-xs text-muted-foreground">
          <span>
            {v.selectedRefs.length} selected
            {typeof maxItems === "number" && ` / ${maxItems}`}
            {isAtCap && !isOverride && (
              <span className="ml-2 text-destructive">
                — maximum selected
              </span>
            )}
            {missing > 0 && (
              <span className="ml-2 text-destructive">
                — need at least {minItems}
                {roomPreventsMinimum && ". The items are too long together: one step takes at most 1 MB of text. Choose shorter items."}
              </span>
            )}
          </span>
          {(!isOverride || minItems === 0) && v.selectedRefs.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled === true}
              onClick={() => emit([])}
            >
              Clear
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
