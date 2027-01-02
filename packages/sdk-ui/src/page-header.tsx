import type { ReactNode } from "react";
import { cva } from "class-variance-authority";
import { cn } from "./lib/utils";

export type PageHeaderSize = "sm" | "md" | "lg";
export type PageHeaderTone = "ink" | "mustard";

interface PageHeaderProps {
  title: string;
  /** Small contextual label rendered above the h1. */
  label?: string;
  description?: string;
  /** Right-side action buttons / controls. */
  actions?: ReactNode;
  /**
   * Page-title display scale.
   *  - "lg" (default) — 28px. Brand-y top-level pages.
   *  - "md" — 24px. Action-heavy admin / settings / detail subpages.
   *  - "sm" — 20px. Nested sub-screens.
   */
  size?: PageHeaderSize;
  /**
   * Page-title color tone.
   *  - "ink" (default) — `text-foreground` navy.
   *  - "mustard" — `text-brand-mustard`. Brand-y top-level pages only.
   */
  tone?: PageHeaderTone;
  /**
   * The line beneath the header in the retro theme. Default ON there; pass
   * `divider={false}` where a toolbar or a tab row draws its own. The default
   * theme has no line under the title of a page.
   */
  divider?: boolean;
  className?: string;
}

/**
 * Page-title typography — the spec h1 ramp as named design tokens.
 *
 * `text-page-title-{sm,md,lg}` carry their paired line-height (1.05) and
 * tight display tracking (-0.018em) via the design package's @theme mapping,
 * so no bracket literals are needed here. A future scale change is a
 * one-line token edit in `@cinatra-ai/design/tokens.css`.
 */
export const pageTitleVariants = cva(
  // The default theme draws the page header of its design: the sans face,
  // upright, weight 600. The retro theme draws the display face, italic 800:
  // retro.css holds that rule on the `page-title` slot (cinatra#6724). The
  // text-page-title-* sizes give both themes the tight title tracking.
  "font-sans font-semibold text-balance",
  {
    variants: {
      size: {
        sm: "text-page-title-sm",
        md: "text-page-title-md",
        lg: "text-page-title-lg",
      },
    },
    defaultVariants: {
      size: "lg",
    },
  },
);

/**
 * PageHeader — canonical page chrome h1 for Cinatra-design-strict surfaces.
 *
 * Owns the spec h1 typography (`-0.018em` tracking, `text-balance`; default
 * theme: sans 600, upright; retro theme: Archivo italic 800, from retro.css)
 * end-to-end so consumer pages never roll their own. Use the `tone` prop to opt into the brand-mustard treatment on top-level pages.
 *
 * The line of the retro theme is the `.divider-etched` utility class shipped by
 * `@cinatra-ai/design/utilities.css`, and `retro.css` shows it.
 */
export function PageHeader({
  title,
  label,
  description,
  actions,
  size = "lg",
  tone = "ink",
  divider = true,
  className,
}: PageHeaderProps) {
  return (
    <header
      className={cn(
        "mx-auto mb-6 w-full max-w-7xl px-5 sm:px-8 lg:px-0",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          {label && (
            <p className="font-mono text-xs uppercase tracking-page-label text-muted-foreground">
              {label}
            </p>
          )}
          <h1
            data-slot="page-title"
            // The neutral title has no top margin. The retro display face takes
            // an 8px optical lift on a lg title with no label above it; retro.css
            // reads this attribute for that lift (cinatra#6724).
            data-optical-lift={size === "lg" && !label ? "" : undefined}
            className={cn(
              pageTitleVariants({ size }),
              tone === "mustard" && "text-brand-mustard",
              tone === "ink" && "text-foreground",
              label && "mt-2",
            )}
          >
            {title}
          </h1>
          {description && (
            <p className="mt-1 max-w-[64ch] text-sm text-pretty leading-[1.55] text-muted-foreground">
              {description}
            </p>
          )}
        </div>
        {actions && (
          <div className="flex shrink-0 items-center gap-3 pt-1">{actions}</div>
        )}
      </div>
      {divider && (
        <div data-slot="page-header-rule" className="mt-6 hidden">
          <hr className="divider-etched" />
        </div>
      )}
    </header>
  );
}
