import * as React from "react";
import { cva } from "class-variance-authority";
import { cn } from "@/lib/utils";

// The visibility levels read the semantic tokens (cinatra#5613 item 3): the
// success tint for public, the action colour for private, the same pairs the
// ScopeBadge draws for team and user. Every call site consumes
// <VisibilityBadge>; no call site re-applies these classes.
// Sibling component to ScopeBadge (src/components/scope-badge.tsx).
export const visibilityBadgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs label-weight-600 label-case tracking-badge",
  {
    variants: {
      visibility: {
        public:  "border-success/30 bg-success/10 text-success",
        private: "border-primary/30 bg-primary/10 text-primary",
      },
    },
    defaultVariants: { visibility: "public" },
  }
);

export type VisibilityLevel = "public" | "private";

export type VisibilityBadgeProps = {
  visibility: VisibilityLevel;
  className?: string;
  children?: React.ReactNode;
} & Omit<React.ComponentProps<"span">, "children" | "className">;

export function VisibilityBadge({ visibility, className, children, ...props }: VisibilityBadgeProps) {
  return (
    <span
      data-slot="visibility-badge"
      data-visibility={visibility}
      aria-label={`Visibility: ${visibility}`}
      className={cn(visibilityBadgeVariants({ visibility }), className)}
      {...props}
    >
      {children ?? visibility}
    </span>
  );
}
