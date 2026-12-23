"use client";

// THE BRANDING SLOT (cinatra#4730).
//
// The product name, the mark and the wordmark are not part of any theme. They
// sit in one slot with the Cinatra marks as the default. The root layout reads
// the instance's branding on the server and publishes it to the client tree
// through `BrandingProvider`, the way `ViewerAdminProvider` publishes the
// viewer's standing; `BrandingSlot` then replaces the Cinatra lockup wherever
// it renders (the sidebar head, the sign-in page). When no branding is set the
// slot renders its children unchanged, so nothing a person sees changes.
//
// The fixed line. When the operator fills the slot, a small line "built with
// Cinatra" renders under the operator's mark, with the Cinatra mark. It has no
// switch and no override (decided for #4725 on 2026-11-17).
//
// The dark mode. The slot may hold a second mark and a second wordmark for the
// dark mode. The slot then renders the light and the dark logo, each with
// `data-branding-mode`, and one rule in globals.css shows the logo of the mode
// on the root (`data-mode`). CSS makes the choice, so the first paint already
// shows the correct logo. Where the dark logo is not set, the slot renders one
// logo for both modes. The favicon of the slot goes into the page head
// (src/app/layout.tsx), not here.

import { createContext, useContext, type ReactNode } from "react";

import { CinatraLogo } from "@/app/cinatra-logo";
import type { OperatorBranding } from "@/lib/theme/operator-theme";
import { cn } from "@/lib/utils";

const BrandingContext = createContext<OperatorBranding>({});

export function BrandingProvider({ value, children }: { value: OperatorBranding; children: ReactNode }) {
  return <BrandingContext.Provider value={value}>{children}</BrandingContext.Provider>;
}

/** The instance's branding, `{}` when the operator has not filled the slot. */
export function useBranding(): OperatorBranding {
  return useContext(BrandingContext);
}

/** True when the slot replaces the lockup. The favicon alone does not: it is not part of the lockup. */
export function brandingIsCustomised(branding: OperatorBranding): boolean {
  return Boolean(
    branding.name || branding.markUrl || branding.wordmarkUrl || branding.darkMarkUrl || branding.darkWordmarkUrl,
  );
}

/**
 * The logo for each mode. `wordmark` takes the wordmark of the mode, then the
 * light wordmark, then the mark of the mode, then the light mark. `mark` takes
 * the mark of the mode, then the light mark. The light mode never shows a dark
 * logo: a logo for a dark ground can be invisible on a light ground.
 */
export function brandingImages(
  branding: OperatorBranding,
  prefer: "wordmark" | "mark" = "wordmark",
): { light?: string; dark?: string } {
  if (prefer === "mark") {
    return { light: branding.markUrl, dark: branding.darkMarkUrl ?? branding.markUrl };
  }
  return {
    light: branding.wordmarkUrl ?? branding.markUrl,
    dark: branding.darkWordmarkUrl ?? branding.wordmarkUrl ?? branding.darkMarkUrl ?? branding.markUrl,
  };
}

/** The fixed line. Not overridable; rendered whenever the slot is customised. */
export function BuiltWithCinatra({ className }: { className?: string }) {
  return (
    <span
      data-slot="built-with-cinatra"
      className={cn("inline-flex items-center gap-1 text-xs leading-none text-muted-foreground", className)}
    >
      <CinatraLogo className="size-3 shrink-0" />
      built with Cinatra
    </span>
  );
}

export type BrandingSlotProps = {
  /** The Cinatra marks, rendered unchanged when no branding is set. */
  children: ReactNode;
  /** Pixel height of the operator's mark. */
  size?: number;
  /** `wordmark` prefers the wide logo and falls back to the mark; `mark` takes the square mark only. */
  prefer?: "wordmark" | "mark";
  className?: string;
};

/**
 * Replaces the Cinatra lockup with the operator's mark and name. Renders
 * `children` when the slot is empty.
 */
export function BrandingSlot({ children, size = 28, prefer = "wordmark", className }: BrandingSlotProps) {
  const branding = useBranding();
  if (!brandingIsCustomised(branding)) return <>{children}</>;

  const { light, dark } = brandingImages(branding, prefer);
  const name = branding.name ?? "";
  const alt = name || "Logo";
  const imageClass = "w-auto max-w-[180px] object-contain";
  // The name shows beside the mark, and in a mode that has no logo. The dark
  // mode always has a logo when the light mode has one (the fallback above).
  const showName = Boolean(name) && (prefer === "mark" || !light || !dark);
  const nameOnlyInLight = prefer !== "mark" && !light && Boolean(dark);

  return (
    <span data-slot="branding-slot" className={cn("inline-flex flex-col items-start gap-0.5", className)}>
      <span className="inline-flex items-center gap-2">
        {/* A plain <img>: the URL is operator-provided and validated (https or a
            path on this instance); next/image would need the host allow-listed. */}
        {light && light === dark ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={light} alt={alt} style={{ height: size }} className={imageClass} />
        ) : (
          <>
            {light ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={light} alt={alt} data-branding-mode="light" style={{ height: size }} className={imageClass} />
            ) : null}
            {dark ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={dark} alt={alt} data-branding-mode="dark" style={{ height: size }} className={imageClass} />
            ) : null}
          </>
        )}
        {showName ? (
          <span
            data-branding-mode={nameOnlyInLight ? "light" : undefined}
            className="truncate text-sm font-semibold text-foreground"
          >
            {name}
          </span>
        ) : null}
      </span>
      <BuiltWithCinatra />
    </span>
  );
}
