"use client";

import * as React from "react";
import { useRouter } from "next/navigation";

import { SegmentedToggleGroup } from "@/components/segmented-toggle-group";
import { ToggleGroupItem } from "@/components/ui/toggle-group";
import { Toolbar, ToolbarGroup } from "@/components/ui/toolbar";
import { submissionsHref } from "@/lib/submission-kinds";

const ALL = "all";
const FILTER_ITEM = "h-8 text-foreground data-[state=on]:bg-background";

/**
 * The filter by kind of the page Submissions. It stands in the address of the
 * page, so every link to one kind opens the page with that filter on.
 */
export function SubmissionsKindFilter({
  kinds,
  value,
}: {
  kinds: readonly { kind: string; plural: string }[];
  /** The kind in the address, or null for all kinds. */
  value: string | null;
}) {
  const router = useRouter();
  const [, startTransition] = React.useTransition();
  // The chosen item stays pressed until the server has drawn the new list.
  const [chosen, setChosen] = React.useOptimistic(value ?? ALL);
  return (
    <Toolbar aria-label="Submissions toolbar" className="min-h-12 rounded-2xl border-0 bg-toolbar p-2">
      <ToolbarGroup>
        <SegmentedToggleGroup
          type="single"
          spacing={1}
          value={chosen}
          onValueChange={(next) => {
            if (!next) return;
            startTransition(() => {
              setChosen(next);
              router.push(submissionsHref(next === ALL ? undefined : next));
            });
          }}
          aria-label="Filter submissions by kind"
          data-conformance-id="submissions-kind-filter"
          data-action="filter-kind -> filtered"
        >
          <ToggleGroupItem value={ALL} className={FILTER_ITEM}>
            All
          </ToggleGroupItem>
          {kinds.map(({ kind, plural }) => (
            <ToggleGroupItem key={kind} value={kind} className={FILTER_ITEM}>
              {plural}
            </ToggleGroupItem>
          ))}
        </SegmentedToggleGroup>
      </ToolbarGroup>
    </Toolbar>
  );
}
