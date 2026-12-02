"use client";

// The legacy root classes, kept in step with the mode (cinatra#4727). The
// token blocks in the design package and the structural rules in globals.css
// still key on `.cinatra` and `.dark`; #4728 migrates them to `data-mode` and
// removes this component. Two halves, one rule (`applyLegacyModeClasses`):
//
//   1. an inline script, rendered AFTER next-themes' own script inside the
//      provider, paints the class before first paint from the `data-mode` that
//      script just wrote;
//   2. an effect repaints it whenever the mode changes after hydration.
//
// The effect reads the root attribute itself rather than the hook's value, so
// its first run after hydration paints what the root already says, never the
// server snapshot.

import { useEffect } from "react";
import { useMode, modeOfRoot } from "@cinatra-ai/sdk-ui/use-mode";
import { LEGACY_MODE_CLASS_SYNC_SCRIPT, applyLegacyModeClasses } from "@/lib/mode";

export function LegacyModeClasses() {
  const mode = useMode();
  useEffect(() => {
    const root = document.documentElement;
    applyLegacyModeClasses(root, modeOfRoot(root));
  }, [mode]);
  return (
    <script
      suppressHydrationWarning
      data-legacy-mode-classes=""
      dangerouslySetInnerHTML={{ __html: LEGACY_MODE_CLASS_SYNC_SCRIPT }}
    />
  );
}
