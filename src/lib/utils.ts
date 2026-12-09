import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * The design package's type-scale utilities that tailwind-merge must know
 * by their class group. Its default config classifies an unknown `text-*`
 * class as a text COLOR, so a plain `twMerge("text-badge-xs", "text-foreground")`
 * keeps only the color and silently drops the size (cinatra#886, hazard 1).
 * Registered as a font size, `text-badge-xs` survives next to a color and
 * still yields to a later font size, as a Tailwind size does.
 *
 * SOURCE OF TRUTH: packages/sdk-ui/src/lib/utils.ts registers the same
 * groups. This file is a design-registry source (registry.json, item `utils`)
 * that external consumers copy, so it cannot import from the SDK package; the
 * table is duplicated here and src/lib/__tests__/cn-type-token-class-groups.test.ts
 * asserts the two tables stay equal. Add a token in both files, and in the
 * `@theme` mapping of packages/design/src/theme.css.
 */
export const TYPE_TOKEN_CLASS_GROUPS = {
  "font-size": [
    "text-page-title-sm",
    "text-page-title-md",
    "text-page-title-lg",
    "text-listing-title",
    "text-badge-xs",
    "text-badge-2xs",
    "text-hero-title",
    "text-message",
    "text-micro",
    "text-code-inline",
    "text-row-title",
    "text-reading",
    "text-fact-line",
    "text-confirm-title",
    "text-confirm-body",
    "text-modal-title",
    "text-rating-average",
    "text-scope-caption",
    "text-scope-empty-title",
    "text-scope-empty-help",
  ],
  tracking: [
    "tracking-title-tight",
    "tracking-kicker",
    "tracking-kicker-wide",
    "tracking-page-label",
    "tracking-badge",
    "tracking-picker-prefix",
  ],
};

const twMerge = extendTailwindMerge({
  extend: { classGroups: TYPE_TOKEN_CLASS_GROUPS },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function slugify(value: string) {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function formatCurrencyMillions(value?: number | null) {
  if (value === undefined || value === null || Number.isNaN(value)) {
    return "Undisclosed";
  }

  return `$${value.toFixed(2)}M`;
}

export function firstName(fullName?: string) {
  if (!fullName) {
    return undefined;
  }

  return fullName.split(/\s+/)[0];
}

export function quarterLabel(quarterId: string) {
  return quarterId.replace("-", " ");
}

export function asArray(value: string | string[] | undefined) {
  if (value === undefined) {
    return [];
  }

  return Array.isArray(value) ? value : [value];
}

export function compareValues(a: string | number | null | undefined, b: string | number | null | undefined) {
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }

  return String(a ?? "").localeCompare(String(b ?? ""), undefined, { sensitivity: "base" });
}

export function getPageNumbers(
  currentPage: number,
  totalPages: number
): (number | '...')[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  if (currentPage <= 4) {
    return [1, 2, 3, 4, 5, '...', totalPages];
  }
  if (currentPage >= totalPages - 3) {
    return [1, '...', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages];
  }
  return [1, '...', currentPage - 1, currentPage, currentPage + 1, '...', totalPages];
}
