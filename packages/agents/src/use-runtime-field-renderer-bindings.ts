"use client";

// useRuntimeFieldRendererBindings (cinatra#151 Stage 5) — SOURCE B client
// trigger of the two-source field-renderer binding registration.
//
// The HITL panel surfaces (AgenticRunPanel, OrchestratorStepperPanel) and the
// step card on a cookie-session host (AgentHitlScreenCard, cinatra#5849: the
// review page and a chat turn draw it without a panel) call this hook on
// mount: it fetches the bindings declared by RUNTIME-installed agent packages
// (getRuntimeFieldRendererBindingsAction — enumeration-only, session-guarded,
// public renderer metadata) and registers them into the client registry
// idempotently (replace-by-id; the same declaration again keeps the mounted
// entry). Callers that mount together share one request. The internal state
// bump re-renders the calling surface so renderer resolution picks up the new
// entries — on a prod image where an agent is not bundled, its gate shows
// the schema-field fallback for at most one fetch round-trip and then the
// bespoke renderer.
//
// Build-time (generated) bindings are NOT fetched here — they are compiled
// into the registry synchronously at module init
// (ensureDefaultFieldRenderersRegistered), preserving the retired hand map's
// timing for every bundled agent.
//
// Both imports are DELIBERATELY lazy: the action module and the registration
// module (which owns the full renderer component table) only load when
// runtime bindings actually exist, so panel test graphs and first-paint
// bundles stay unchanged. Every failure path degrades silently — resolution
// falls back to the schema-field path.

import { useEffect, useState } from "react";
import { noteFieldRendererBindingKinds } from "./field-renderer-registry";

// The request every caller mounted at the same time waits on (cinatra#5849).
let inFlight: Promise<boolean> | null = null;

function loadRuntimeBindings(): Promise<boolean> {
  inFlight ??= (async () => {
    try {
      const { getRuntimeFieldRendererBindingsAction } = await import(
        "./server-actions"
      );
      const bindings = await getRuntimeFieldRendererBindingsAction();
      if (!Array.isArray(bindings) || bindings.length === 0) return false;
      // The declared kinds, so a runtime agent's step is found by what it
      // declares, not by the end of its id (cinatra#5445).
      noteFieldRendererBindingKinds(bindings);
      const { registerFieldRendererBindings } = await import(
        "./register-default-renderers"
      );
      registerFieldRendererBindings(bindings);
      return true;
    } catch {
      // Degrade silently: resolution falls back to the schema-field path.
      return false;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** `enabled: false` loads nothing (a host without a cookie session). */
export function useRuntimeFieldRendererBindings(enabled: boolean = true): void {
  const [, setVersion] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void loadRuntimeBindings().then((registered) => {
      if (registered && !cancelled) setVersion((v) => v + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
}
