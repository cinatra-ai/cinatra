import * as React from "react";
import { cva } from "class-variance-authority";
// cn: intentionally the EXTENDED tailwind-merge from sdk-ui, not "@/lib/utils".
// The default app cn strips the custom design-token size utilities
// (`text-page-title-*` / `text-listing-title` / `text-badge-*`) whenever a
// text-COLOR class follows in the same merge (tailwind-merge classifies
// unknown `text-*` classes as colors). The app-wide cn fix requires the
// vendored-primitive refresh cascade (src/lib/utils.ts is a registry source
// vendored into extension repos), tracked with the arbitrary-value lint gate.
import { cn } from "@cinatra-ai/sdk-ui/lib/utils";

// The ownership levels read the semantic tokens (cinatra#5613 item 3): the
// action colour for the person, the success tint for the team, the fourth
// categorical chart colour for the organization and the warning tint with its
// ink for the workspace; the project stands on the surface. Every call site
// consumes <ScopeBadge>; no call site re-applies these classes.
export const scopeBadgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-badge-xs label-weight-600 label-case tracking-badge",
  {
    variants: {
      level: {
        user:         "border-primary/30 bg-primary/10 text-primary",
        team:         "border-success/30 bg-success/10 text-success",
        organization: "border-chart-4/30 bg-chart-4/10 text-chart-4",
        workspace:    "border-warning/40 bg-warning/15 text-mustard-ink",
        project:      "border-line bg-surface-strong text-foreground",
      },
    },
    defaultVariants: { level: "user" },
  }
);

export type ScopeLevel = "user" | "team" | "organization" | "workspace" | "project";

export type ScopeBadgeProps = {
  level: ScopeLevel;
  /**
   * Resolved display name of the OWNING entity (cinatra#1905): renders
   * "LEVEL — Name" inside the pill, the name in normal case. Ownership
   * encoding stays in this one component — call sites resolve the name
   * (see `@/lib/owner-display-names`) and pass it, never re-compose.
   * Whitespace-only names are treated as absent (level-only badge).
   */
  ownerName?: string;
  className?: string;
  children?: React.ReactNode;
} & Omit<React.ComponentProps<"span">, "children" | "className">;

export function ScopeBadge({ level, ownerName, className, children, ...props }: ScopeBadgeProps) {
  const name = ownerName?.trim();
  return (
    <span
      data-slot="scope-badge"
      data-level={level}
      className={cn(scopeBadgeVariants({ level }), className)}
      {...props}
    >
      {children ??
        (name ? (
          <>
            {level}
            <span className="normal-case tracking-normal">— {name}</span>
          </>
        ) : (
          level
        ))}
    </span>
  );
}
