// ---------------------------------------------------------------------------
// STANDALONE agent `contextSlots` reader.
//
// Returns the agent's declared `contextSlots: AgentContextSlot[]` from an
// already-loaded OAS blob (the agent's `cinatra/oas.json`). Mirrors the
// produces reader pattern: pure, no I/O, no registry/db imports, no
// cross-package edges. Caller passes the parsed OAS object; the reader extracts
// and validates only the `metadata.cinatra.contextSlots` slice.
//
// The slot schema is contract-only in this reader. Resolver / MCP primitives,
// the interactive HITL renderer, and context-selection-agent invocation are
// wired outside this module.
//
// RUNTIME CONSUMER (cinatra#1194): the WayFlow loader
// (docker/wayflow/context_subflow_injection.py) reads this declaration at
// mount time and INJECTS the canonical context-resolution subflow for every
// declared slot not already carried by an author-placed subflow — the slim
// authoring format. The loader and this reader both refuse a declaration that is
// wrong. The two take the same entries and fields (a slot id used twice is refused
// by the loader, by the package check and the install gate, and by the readers that
// look a slot up): the loader's
// _validate_declared_slots, and contextSlotsProblem in
// ../check/src/context-slots.mjs, are tested on one table,
// docker/wayflow/tests/fixtures/context_slot_entries.json.
// See https://docs.cinatra.ai/guides/developer/context-slots/.
//
// Why is this in `packages/extensions/` (not `packages/agents/`)? Same reason
// as the produces reader: keeps the agents-barrel dep-direction clean
// (extensions does NOT import agents).
// ---------------------------------------------------------------------------

import { z } from "zod";

import { contextSlotsProblem } from "../check/src/context-slots.mjs";

/** The selection-time UX channel: "interactive" surfaces a HITL picker;
 *  "autonomous" lets the context-agent pick without a gate. */
export type AgentContextSlotSelectionMode = "interactive" | "autonomous";

/** Multi-scope resolution semantics — the ownership chain walks
 *  User → Team → Organization → Workspace, with `projectId` an OPTIONAL
 *  refinement on top.
 *    - "override"   = narrowest scope wins (project refinement ▶ user ▶ team ▶ org ▶ workspace).
 *      The LLM sees ONE ref. Used for "ideal customer profile" where
 *      specificity trumps generality.
 *    - "accumulate" = walk the ownership chain and return all matches
 *      ordered narrow→broad, with a manifest tagging each ref by its
 *      source scope. The LLM sees them as separate attached artifacts
 *      and reconciles itself. Used for "brand voice" where broader
 *      context layers under narrower refinement. */
export type AgentContextSlotResolutionMode = "override" | "accumulate";

/** One alternative of what a slot accepts: every item of a package, or items
 *  whose stored file has one of these forms, of one package or of any. A form
 *  is `application/pdf`, or a family such as `image/*`. */
export type AgentContextSlotEntry = string | { artifact?: string; mimeTypes: string[] };

/** A single context-slot declaration on an agent OAS. */
export type AgentContextSlot = {
  slotId: string;
  acceptedArtifactExtensions: AgentContextSlotEntry[];
  selectionMode: AgentContextSlotSelectionMode;
  resolutionMode: AgentContextSlotResolutionMode;
  minItems?: number;
  maxItems?: number;
  readableOnly?: boolean;
};

/**
 * The `contextSlots` an agent's flow declares; `[]` when it declares none.
 *
 * A list that is wrong is refused: this throws, and the message names the slot.
 * An agent whose context slots cannot be read must never look like an agent
 * without context slots.
 *
 * Two slots with one id are not refused here: the readers that look a slot up
 * by its id refuse them.
 */
export function readAgentContextSlotsFromOas(oas: unknown): AgentContextSlot[] {
  const slots = (oas as { metadata?: { cinatra?: { contextSlots?: unknown } | null } | null } | null | undefined)
    ?.metadata?.cinatra?.contextSlots;
  if (slots === undefined || slots === null) return [];
  const problem = contextSlotsProblem(slots);
  if (problem) throw new Error(problem);
  return (slots as DeclaredSlot[]).map((s) => ({
    slotId: s.slotId,
    acceptedArtifactExtensions: s.acceptedArtifactExtensions.map(readEntry),
    selectionMode: s.selectionMode,
    resolutionMode: s.resolutionMode,
    ...(typeof s.minItems === "number" ? { minItems: s.minItems } : {}),
    ...(typeof s.maxItems === "number" ? { maxItems: s.maxItems } : {}),
    ...(typeof s.readableOnly === "boolean" ? { readableOnly: s.readableOnly } : {}),
  }));
}

type DeclaredEntry = string | { artifact?: string; mimeTypes?: string[] };
type DeclaredSlot = Omit<AgentContextSlot, "acceptedArtifactExtensions"> & {
  acceptedArtifactExtensions: DeclaredEntry[];
};

/** An object that names only a package is that package's name. */
function readEntry(entry: DeclaredEntry): AgentContextSlotEntry {
  if (typeof entry === "string") return entry;
  const { artifact, mimeTypes } = entry;
  if (!mimeTypes) return artifact as string;
  return { ...(artifact === undefined ? {} : { artifact }), mimeTypes: [...mimeTypes] };
}

// ---------------------------------------------------------------------------
// PARENT-SATISFIED CONTEXT SLOTS (plan (C) item 0.29, cinatra#3032).
//
//   item 0.29: "a composite agent declares in its manifest which of its own
//   context slots satisfy which slots of the agents it embeds, one line per
//   child slot; the runtime resolves the parent's pick once and hands it down,
//   and the child's pause never fires."
//
// The declaration lives beside `contextSlots` on the composite agent's OWN
// metadata, as `metadata.cinatra.parentSatisfiedContextSlots`. It is static: it
// names ids, never values, so nothing a caller sends can reach it — the
// selection is still made through the context-selection road and finalized
// server-side, which is why the conformance rule forbidding the inert top-level
// slot-bindings bypass stays exactly as it is.
//
// RUNTIME CONSUMER: the same WayFlow loader that injects the context subflow
// (docker/wayflow/context_subflow_injection.py) reads this declaration at mount
// time and, for every child slot a line names, injects NO subflow into the
// child and wires the parent's resolved selection into the child instead. The
// loader validates it STRICTLY (a present-but-malformed declaration fails the
// agent's mount); this reader keeps its fail-quiet [] posture for read-only
// discovery, exactly as the slot reader above does. The two schemas must stay
// field-mirrored — see the loader's _validate_parent_satisfied_slots.
//
// INSTALL-TIME CONSUMER: src/lib/extension-host-compat.ts,
// which checks each line against the child's own slot declaration and refuses
// the install on a conflict.
// ---------------------------------------------------------------------------

/** One line: which slot of the parent satisfies which slot of which child. */
export type ParentSatisfiedContextSlot = {
  /** A slot the parent itself declares in `contextSlots`. */
  parentSlotId: string;
  /** The embedded agent's package name. */
  childPackage: string;
  /** A slot that embedded agent declares in ITS `contextSlots`. */
  childSlotId: string;
};

const parentSatisfiedSlotSchema: z.ZodType<ParentSatisfiedContextSlot> = z
  .object({
    parentSlotId: z.string().min(1),
    childPackage: z.string().min(1),
    childSlotId: z.string().min(1),
  })
  .strict() as z.ZodType<ParentSatisfiedContextSlot>;

const parentSatisfiedSlotsArraySchema = z.array(parentSatisfiedSlotSchema);

/**
 * Parse a composite agent's OAS and return its declared
 * `parentSatisfiedContextSlots` lines. Returns `[]` for legacy / absent /
 * malformed declarations — quietly empty, never throws (the same fail-quiet
 * posture, and the same reasons, as the slot reader above).
 *
 * ONE LINE PER CHILD SLOT is the declaration's own shape and is enforced by the
 * consumers, not here: a duplicate line is a CONFLICT the install refuses with a
 * named reason, which is more useful than a silently emptied declaration.
 */
export function readParentSatisfiedContextSlotsFromOas(
  oas: unknown,
): ParentSatisfiedContextSlot[] {
  try {
    if (!oas || typeof oas !== "object") return [];
    const metadata = (oas as { metadata?: unknown }).metadata;
    if (!metadata || typeof metadata !== "object") return [];
    const cinatra = (metadata as { cinatra?: unknown }).cinatra;
    if (!cinatra || typeof cinatra !== "object") return [];
    const lines = (cinatra as { parentSatisfiedContextSlots?: unknown })
      .parentSatisfiedContextSlots;
    if (lines === undefined || lines === null) return [];
    const parsed = parentSatisfiedSlotsArraySchema.safeParse(lines);
    if (!parsed.success) return [];
    return parsed.data.map((l) => ({
      parentSlotId: l.parentSlotId,
      childPackage: l.childPackage,
      childSlotId: l.childSlotId,
    }));
  } catch {
    return [];
  }
}

/**
 * The INSTALL-TIME read of the same declaration: strict, and it says WHY.
 *
 * The fail-quiet reader above empties the WHOLE declaration on a single
 * malformed line, which at the install gate reads as "this package declares
 * nothing to check" — so an incompatible declaration carrying one stray key
 * would be INSTALLED and fail later at mount. The install gate must be able to
 * tell an ABSENT declaration from an INVALID one, so it reads through this.
 */
export function readParentSatisfiedContextSlotsStrictFromOas(
  oas: unknown,
):
  | { ok: true; lines: ParentSatisfiedContextSlot[] }
  | { ok: false; error: string } {
  try {
    if (!oas || typeof oas !== "object") return { ok: true, lines: [] };
    const metadata = (oas as { metadata?: unknown }).metadata;
    if (!metadata || typeof metadata !== "object") return { ok: true, lines: [] };
    const cinatra = (metadata as { cinatra?: unknown }).cinatra;
    if (!cinatra || typeof cinatra !== "object") return { ok: true, lines: [] };
    const lines = (cinatra as { parentSatisfiedContextSlots?: unknown })
      .parentSatisfiedContextSlots;
    if (lines === undefined || lines === null) return { ok: true, lines: [] };
    const parsed = parentSatisfiedSlotsArraySchema.safeParse(lines);
    if (!parsed.success) {
      return {
        ok: false,
        error: `parentSatisfiedContextSlots is malformed: ${parsed.error.message}`,
      };
    }
    return {
      ok: true,
      lines: parsed.data.map((l) => ({
        parentSlotId: l.parentSlotId,
        childPackage: l.childPackage,
        childSlotId: l.childSlotId,
      })),
    };
  } catch (err) {
    return {
      ok: false,
      error: `parentSatisfiedContextSlots could not be read: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

/**
 * Test-only export of the inner schema for byte-mirror tests against any
 * future canonical schema location. When the resolver wires the schema as a
 * registry-side write-time check, a mirror test can load both schemas against
 * the same fixtures and assert identical parse outcomes.
 */
export const __test = {
  parentSatisfiedSlotSchema,
  parentSatisfiedSlotsArraySchema,
};
