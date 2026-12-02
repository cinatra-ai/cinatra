"use client";

// THE MODE HOOK (cinatra#4727, epic #4725). Light or dark is one setting, the
// MODE; which theme pack paints it is another. The application's theme provider
// writes the resolved mode on the document root as `data-mode="light|dark"`,
// and this hook is the one place a component reads it back. Third-party
// surfaces (the chat code highlight, Mermaid, the toaster) ask this hook and
// never the palette's name, so a pack with any name renders in both modes.
//
// The hook reads the ROOT ATTRIBUTE, not the provider's state: the attribute is
// the document's declaration of its mode, whoever wrote it (the provider on a
// first-party page, the inline anti-flicker script before hydration, a host
// that sets it directly), and `@cinatra-ai/sdk-ui` takes no dependency on the
// provider library for it. A root that declares no mode reads as light, which
// is the application's default.

import { useSyncExternalStore } from "react";

/** The two modes the application paints in. */
export type Mode = "light" | "dark";

/** The root attribute that carries the resolved mode. */
export const MODE_ATTRIBUTE = "data-mode";

/** The root attribute that names the theme pack (`retro` is the current look). */
export const THEME_ATTRIBUTE = "data-theme";

/**
 * The mode a document root declares. Pure: `"dark"` when the root carries
 * `data-mode="dark"`, `"light"` for every other value and for no root at all.
 */
export function modeOfRoot(
  root: { getAttribute(name: string): string | null } | null | undefined,
): Mode {
  return root?.getAttribute(MODE_ATTRIBUTE) === "dark" ? "dark" : "light";
}

function subscribeToRootMode(onChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [MODE_ATTRIBUTE],
  });
  return () => observer.disconnect();
}

function readRootMode(): Mode {
  return typeof document === "undefined" ? "light" : modeOfRoot(document.documentElement);
}

function serverMode(): Mode {
  return "light";
}

/**
 * The resolved mode of the document this component is mounted in: `"light"`
 * or `"dark"`, never the stored preference (`system` resolves before it
 * reaches the root). The server snapshot is light; the first client render
 * reads the root, so a dark page corrects itself before paint.
 */
export function useMode(): Mode {
  return useSyncExternalStore(subscribeToRootMode, readRootMode, serverMode);
}
