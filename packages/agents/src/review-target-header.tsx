import type { ReactElement } from "react";

import {
  reviewTargetRevisionMarker,
  type LifecycleTargetHeader,
} from "@cinatra-ai/agent-ui-protocol/renderable-views";
import { Badge } from "@/components/ui/badge";

/**
 * The header for ONE target. Drawn above the island, inside the gate's frame.
 *
 * `inPanel` (cinatra#3441): drawn as the first child of the target's one panel
 * (`ReviewTargetFrame`), whose border is the frame — the header then draws only
 * the rule that separates it from the work beneath it, as §IV's markup does.
 */
export function ReviewTargetHeader({
  header,
  inPanel = false,
}: {
  header: LifecycleTargetHeader;
  inPanel?: boolean;
}): ReactElement {
  const revision = reviewTargetRevisionMarker(header.revisionId);
  return (
    <div
      data-conformance-id="review-target-header"
      data-slot="review-target-header"
      className={
        inPanel
          ? "border-b border-line px-3.5 py-2.75"
          : "rounded-2xl border border-line bg-surface-strong px-3.5 py-2.75"
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <span data-slot="review-target-title" className="font-sans text-sm font-medium text-foreground">{header.title}</span>
        <Badge variant="secondary" data-review-target-type={header.typeLabel}>
          {header.typeLabel}
        </Badge>
      </div>
      <p className="mt-1 font-mono text-xs text-muted-foreground">
        {header.objectType ? <span>{header.objectType} · </span> : null}
        {/* THE RENDERER, where the display names itself (cinatra#3092,
            lifecycle-cards §XIII.7): right after the type, as the artifact's
            own page draws it. A pack's text, drawn as text, and a long name
            breaks inside the line rather than widening the card. */}
        {header.drawnBy ? (
          <span data-review-target-drawn-by={header.drawnBy} className="break-words">
            drawn by {header.drawnBy} ·{" "}
          </span>
        ) : null}
        <span data-review-target-revision={revision.full} title={revision.full}>
          revision {revision.short}
        </span>
        {/* The one fact the drawing highlights on an otherwise muted line. */}
        <span data-slot="review-target-pinned" className="text-foreground"> · pinned</span>
        {header.facts.length > 0 ? <>{` · ${header.facts.join(" · ")}`}</> : null}
      </p>
    </div>
  );
}
