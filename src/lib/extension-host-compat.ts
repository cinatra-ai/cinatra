import "server-only";

// Extension → host/SDK compatibility — the install/update half of the contract.
//
// An extension declares the host/SDK ABI range it was built against in its
// manifest (`cinatra.sdkAbiRange`, see the frozen contract in
// `@cinatra-ai/sdk-extensions` manifest.ts). BOTH loaders already gate
// ACTIVATION on that declaration (`abiCompatible` in runtime-loader /
// static-bundle-loader) — but gating only at activation means an incompatible
// package can still INSTALL or UPDATE fine, finalize durable state (journal,
// grant, provenance, store dir), and then silently refuse to load at boot.
//
// This module gives the install + update paths the SAME verdict the loaders
// use, so a mismatch is refused BEFORE any durable state mutates, with an
// actionable error: which range the extension requires vs. which ABI this host
// provides. The verdict function is the SDK's own `isSdkAbiRangeSatisfied`
// (absent/"*" → unpinned/compatible; malformed or unsatisfied → fail closed),
// imported — never re-implemented — so the install gate can NEVER drift from
// the loaders' activation gate.
//
// Dependency direction stays extension → host/SDK (true IoC): the host only
// CONSUMES the SDK's frozen checker + ABI version constant and reads the
// MATERIALIZED package's own manifest. No extension package is imported.

import {
  isSdkAbiRangeSatisfied,
  SDK_EXTENSIONS_ABI_VERSION,
} from "@cinatra-ai/sdk-extensions";
import type {
  AgentContextSlot,
  ParentSatisfiedContextSlot,
} from "@cinatra-ai/extensions/agent-context-slots-reader";
import {
  checkParentSatisfiedContextSlots as checkFit,
  readContextSlotComposition as readComposition,
} from "../../packages/extensions/check/src/context-slots.mjs";

export type DeclaredHostCompat = {
  /** `cinatra.sdkAbiRange` from the package manifest, or null when undeclared. */
  sdkAbiRange: string | null;
};

/**
 * Read the declared host/SDK compatibility range from a MATERIALIZED package
 * dir (the SRI-verified bytes — the same trust basis the pipeline's
 * `readRequestedPorts` uses). A missing/unparseable package.json reads as
 * undeclared (the loaders treat the package as unpinned; install matches).
 */
export async function readDeclaredHostCompatFromStore(storeDir: string): Promise<DeclaredHostCompat> {
  const { readFile } = await import("node:fs/promises");
  const path = await import("node:path");
  let raw: string;
  try {
    raw = await readFile(path.join(storeDir, "package.json"), "utf8");
  } catch {
    return { sdkAbiRange: null };
  }
  let manifest: { cinatra?: { sdkAbiRange?: unknown } };
  try {
    manifest = JSON.parse(raw) as typeof manifest;
  } catch {
    return { sdkAbiRange: null };
  }
  const range = manifest.cinatra?.sdkAbiRange;
  return { sdkAbiRange: typeof range === "string" ? range : null };
}

/**
 * The loaders' ABI verdict, surfaced for the install/update gates: does this
 * host's frozen `@cinatra-ai/sdk-extensions` ABI satisfy the extension's
 * declared range? `compatible:true` for an undeclared/"*" range (unpinned);
 * fail closed (`compatible:false`) for a malformed range or a host outside the
 * declared bounds.
 */
export function evaluateHostSdkCompat(sdkAbiRange: string | null | undefined): {
  compatible: boolean;
  hostAbiVersion: string;
} {
  return {
    compatible: isSdkAbiRangeSatisfied(SDK_EXTENSIONS_ABI_VERSION, sdkAbiRange),
    hostAbiVersion: SDK_EXTENSIONS_ABI_VERSION,
  };
}

/**
 * One actionable refusal message for every install/update surface (pipeline +
 * workflow saga), so the operator always learns: WHAT was refused, WHICH range
 * the extension requires, WHAT this host provides, and HOW to fix it.
 */
export function formatHostSdkCompatRefusal(input: {
  op: "install" | "update";
  packageName: string;
  version: string;
  sdkAbiRange: string | null;
}): string {
  const declared = input.sdkAbiRange === null ? "(undeclared)" : `"${input.sdkAbiRange}"`;
  return (
    `${input.op} of ${input.packageName}@${input.version} refused: the extension declares ` +
    `cinatra.sdkAbiRange ${declared} — the host/SDK ABI range it was built against — but this ` +
    `host provides @cinatra-ai/sdk-extensions ABI ${SDK_EXTENSIONS_ABI_VERSION}, which does not ` +
    `satisfy that range (a malformed range fails closed). Install a release of ` +
    `${input.packageName} whose sdkAbiRange admits ABI ${SDK_EXTENSIONS_ABI_VERSION}, or upgrade ` +
    `the host. Nothing was installed; the previously installed version (if any) is untouched.`
  );
}

// ===========================================================================
// The SECOND install/update compatibility gate this module carries: a composite
// agent's parent-satisfied context slots against the agents it embeds. It sits
// BESIDE the host/SDK gate above -- the same install seam, the same
// pre-mutation refusal shape -- rather than in a module of its own, because the
// locked routes' reachable first-party module graph is ratcheted
// (scripts/audit/route-graph-ratchet.mjs) and a new module on the install
// pipeline's edge grows every one of them.
// ===========================================================================

// ---------------------------------------------------------------------------
// PARENT-SATISFIED CONTEXT SLOTS, CHECKED AT INSTALL (plan (C) item 0.29,
// cinatra#3032, epic #3023 W8).
//
// The rule itself stands in the check package
// (packages/extensions/check/src/context-slots.mjs), so the check of a package
// gives the same answer as the installation (cinatra#7704). It is a refusal
// before anything is installed, in the same seam and with the same inertness
// contract as the host/SDK compatibility gate the pipeline already runs.
//
// PURE. No I/O, no registry, no database — it is fed an already-read composed
// document, so the install pipeline's own seam owns the reading.
// ---------------------------------------------------------------------------
/** One carrier of a slot declaration inside a composed document: the agent that
 *  owns the slots, named by its package. */
export type ContextSlotCarrier = {
  packageName: string | null;
  slots: AgentContextSlot[];
  /** The lines THIS carrier declares. Every carrier may declare them — the
   *  loader reads them off every declaration carrier, not only the root — so a
   *  nested composite's declaration is checked at install too. */
  lines?: ParentSatisfiedContextSlot[];
};

/** Everything the check needs, read off ONE composed document. */
export type ContextSlotComposition = {
  /** The composite agent's own package name, as the document declares it. */
  packageName: string | null;
  /** The composite agent's own slots. */
  parentSlots: AgentContextSlot[];
  /** The lines the composite agent declared. */
  lines: ParentSatisfiedContextSlot[];
  /** Every embedded agent's slots, by package name. */
  children: ContextSlotCarrier[];
  /** EVERY declaration carrier in the document, the composite agent itself
   *  first — the same set the loader walks. A nested composite declares lines
   *  of its own and the runtime enforces them, so the install gate checks each
   *  carrier's lines against the agents that carrier embeds. */
  carriers?: ContextSlotCarrier[];
  /** A declaration that is PRESENT and INVALID, per carrier. Distinct from an
   *  absent one: an unreadable declaration may never read as "nothing to
   *  check", or one stray key would turn a refusal into an install. */
  malformed?: string[];
};

/**
 * Read a composed agent document into the shape the check consumes.
 */
export function readContextSlotComposition(oas: unknown): ContextSlotComposition {
  return readComposition(oas);
}

export type ContextSlotCompatVerdict =
  | { compatible: true }
  | { compatible: false; conflicts: string[] };

/**
 * Check every declared line against the children's own slots.
 */
export function checkParentSatisfiedContextSlots(
  composition: ContextSlotComposition,
): ContextSlotCompatVerdict {
  return checkFit(composition);
}

/**
 * The refusal sentence an install/update throws with — the same shape and the
 * same actionability as the host/SDK compatibility refusal beside it.
 */
export function formatContextSlotCompatRefusal(input: {
  op: "install" | "update";
  packageName: string;
  version: string;
  conflicts: string[];
}): string {
  const lines = input.conflicts.map((c) => `  - ${c}`).join("\n");
  return (
    `[install-pipeline] ${input.packageName}@${input.version}: ${input.op} refused — its ` +
    "declared context slots are wrong, or its parent-satisfied context slots do not fit the agents it embeds " +
    `(cinatra#3032, plan (C) item 0.29). ${input.conflicts.length} conflict(s):\n${lines}`
  );
}
