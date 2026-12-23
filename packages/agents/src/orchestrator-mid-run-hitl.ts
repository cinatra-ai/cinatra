/**
 * Mid-run HITL renderer classifier.
 *
 * Renderer classification lives outside orchestrator-stepper-panel.tsx
 * because suffix-based matches can false-positive on any future agent whose
 * renderer ID shared the same suffix. The STRICT slice is no longer a
 * hand-maintained ID list (cinatra#151 Stage 5): it consults the live
 * field-renderer registry, whose entries carry the manifest-declared
 * `midRunHitl: true` classification (each agent's `cinatra.fieldRenderers`
 * declaration — build-time generated bindings AND runtime-installed packages
 * both flow through the same registration path). A new mid-run HITL renderer
 * declares `midRunHitl: true` in its owning agent's manifest; this module
 * needs no edit.
 */

import {
  fieldRendererRegistry,
  hasSetupFormBinding,
  type FieldRendererEntry,
} from "./field-renderer-registry";

/**
 * Manifest-declared strict classification: does a registered binding flag
 * this exact renderer ID as a mid-run HITL gate? Strict ID equality only —
 * the bare/alias forms are deliberately NOT consulted here (matching the
 * retired strict-ID-set semantics).
 */
export function hasMidRunHitlBinding(xRenderer: string): boolean {
  return registeredBinding(xRenderer)?.midRunHitl === true;
}

/** The registered entry with this exact renderer ID (the registry replaces by
 *  id, so there is at most one). */
function registeredBinding(xRenderer: string): FieldRendererEntry | undefined {
  return fieldRendererRegistry.list().find((e) => e.id === xRenderer);
}

/**
 * Declared mid-run OUTPUT step (cinatra#5444): does a registered binding with
 * this exact renderer ID declare an A2UI mid-run translator (`a2uiTranslator`
 * in its `cinatra.fieldRenderers` entry)? This replaces the retired id-suffix
 * tests (`:output`, `-output`): an id suffix is a name chosen by one family of
 * extensions, while the declaration travels with the binding of any package.
 */
export function hasMidRunOutputBinding(xRenderer: string): boolean {
  return registeredBinding(xRenderer)?.a2uiTranslator !== undefined;
}

/**
 * Classify a renderer ID as a mid-run HITL gate.
 *
 * The current implementation is a hybrid:
 *   - manifest-flagged renderer IDs use strict-equality matching via the
 *     registry (hasMidRunHitlBinding) to close the namespace-collision
 *     hazard, and so do bindings that declare an A2UI mid-run translator
 *     (hasMidRunOutputBinding, cinatra#5444);
 *   - a step whose binding declares the setup form kind is found by that
 *     declaration (cinatra#5445);
 *   - some renderer families still use the `endsWith(...)` fallback until
 *     they can be narrowed by a dedicated audit.
 */
export function classifyMidRunHitl(xRenderer: string): boolean {
  if (hasMidRunHitlBinding(xRenderer) || hasMidRunOutputBinding(xRenderer)) return true;
  if (hasSetupFormBinding(xRenderer)) return true;
  return (
    xRenderer.endsWith(":list-picker") || // list-based recipient selection
    xRenderer.endsWith(":scrape-schema-review") || // Gate 1 - list-curator
    xRenderer.endsWith(":final-list-review") // Gate 2 - list-curator
  );
}
