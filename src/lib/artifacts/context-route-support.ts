import { createHash } from "node:crypto";
import { readContextMarker, type ContextMarker } from "@cinatra-ai/agents/artifact-binding";
import {
  readAgentContextSlotsFromOas,
  readParentSatisfiedContextSlotsFromOas,
  type AgentContextSlot,
} from "@cinatra-ai/extensions/agent-context-slots-reader";
import type { ResolvedContextRef } from "./context-resolver";

// ---------------------------------------------------------------------------
// Pure support logic for /api/context-resolve and /api/context-finalize.
//
// The heavy IO (auth, run, actor, resolver,
// installed-extension discovery, OAS load) lives in `context-route-io.ts`.
//
// Per the frozen contract:
//   - candidates  = resolveContextSlot() refs (display meta optional)
//   - slotMeta    = the trusted slot definition (maxItems OMITTED if unbounded)
//   - selectedRefs = route-computed pre-selection
//       interactive            → []
//       autonomous + override   → [candidates[0]]  (single-ref collapse)
//       autonomous + accumulate → candidates (sliced to maxItems if set)
//   - projectId "" is normalized to undefined (resolver fail-closes on a
//     defined-but-non-member projectId)
//   - idempotency = content-addressed selectionKey (no schema change)
// ---------------------------------------------------------------------------

/** A resolved/selectable candidate. Superset of ResolvedContextRef with
 *  optional display meta (the resolver does not currently emit display
 *  fields, so candidates == refs today). */
export type ContextCandidate = ResolvedContextRef & {
  displayName?: string;
  description?: string;
};

/**
 * THE ONE narrow-to-broad ORDER, and the tiebreak that makes it TOTAL
 * (cinatra#2815 S3 part 3).
 *
 * The resolver sorts what it read; the manifest-wide planner orders what it was
 * given. Two statements of one ordering rule drift, and a drifted order here is
 * not a cosmetic difference: the allocation is content-addressed into the token
 * that finalize compares, so two readers that order differently report drift
 * against data nobody touched.
 *
 * THE TIEBREAK IS A UNIQUE COLUMN. Scope and artifact id alone leave rows tied:
 * one artifact can carry two eligible assertions from two accepted extensions,
 * at the same tier, under the same artifact id. The semantic assertion is the
 * row's own identity, and the representation revision finishes it, so no two
 * distinct refs can compare equal.
 */
export function contextScopeWeight(
  scope: "user" | "team" | "organization" | "workspace" | "project",
): number {
  switch (scope) {
    case "project":
      return 0;
    case "user":
      return 1;
    case "team":
      return 2;
    case "organization":
      return 3;
    case "workspace":
      return 4;
  }
}

/** A TOTAL order over resolved refs: narrowest scope first, then the ref's own
 *  unique triple. Never returns 0 for two distinct refs. */
export function compareContextRefs(a: ResolvedContextRef, b: ResolvedContextRef): number {
  const w = contextScopeWeight(a.sourceScope) - contextScopeWeight(b.sourceScope);
  if (w !== 0) return w;
  const byArtifact = a.artifactId.localeCompare(b.artifactId);
  if (byArtifact !== 0) return byArtifact;
  const byAssertion = a.semanticAssertionId.localeCompare(b.semanticAssertionId);
  if (byAssertion !== 0) return byAssertion;
  return a.representationRevisionId.localeCompare(b.representationRevisionId);
}

export type ContextSlotMeta = {
  slotId: string;
  resolutionMode: "override" | "accumulate";
  selectionMode: "interactive" | "autonomous";
  minItems: number;
  maxItems?: number;
  readableOnly: boolean;
  acceptedArtifactExtensions: string[];
};

export class ContextRouteError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Normalize the empty-string projectId to undefined. resolveContextSlot
 *  treats a *defined* projectId as a strict membership gate and returns []
 *  when the actor lacks it — so a defaulted "" must become undefined. */
export function normalizeProjectId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim();
  return t.length > 0 ? t : undefined;
}

/** Build the frozen slotMeta envelope from a trusted slot. `maxItems` is
 *  OMITTED when unbounded (the renderer treats any numeric maxItems as a
 *  hard cap, so 0 would disable all selection). */
export function buildSlotMeta(slot: AgentContextSlot): ContextSlotMeta {
  return {
    slotId: slot.slotId,
    resolutionMode: slot.resolutionMode,
    selectionMode: slot.selectionMode,
    minItems: typeof slot.minItems === "number" ? slot.minItems : 0,
    ...(typeof slot.maxItems === "number" ? { maxItems: slot.maxItems } : {}),
    readableOnly: slot.readableOnly === true,
    acceptedArtifactExtensions: [...slot.acceptedArtifactExtensions],
  };
}

/** Route-side autonomous pre-selection. The resolver returns the full
 *  candidate set (override → all refs of the narrowest tier); the single-ref
 *  collapse for autonomous happens HERE (per context-resolver.ts:315 doc). */
export function computeAutonomousSelectedRefs(
  candidates: ContextCandidate[],
  slot: AgentContextSlot,
): ContextCandidate[] {
  if (candidates.length === 0) return [];
  if (slot.resolutionMode === "override") {
    return [candidates[0]];
  }
  if (typeof slot.maxItems === "number" && candidates.length > slot.maxItems) {
    return candidates.slice(0, slot.maxItems);
  }
  return candidates;
}

/** Pre-selection for the resolve route, per the frozen contract. */
export function computeRouteSelectedRefs(
  candidates: ContextCandidate[],
  slot: AgentContextSlot,
): ContextCandidate[] {
  return slot.selectionMode === "autonomous"
    ? computeAutonomousSelectedRefs(candidates, slot)
    : [];
}

/** Canonical triple key for a single ref (selection-identity primitive). */
export function refTripleKey(r: {
  artifactId: string;
  representationRevisionId: string;
  semanticAssertionId: string;
}): string {
  return `${r.artifactId}|${r.representationRevisionId}|${r.semanticAssertionId}`;
}

/** Canonicalize (dedupe + sort) a ref list into stable triple keys. */
export function canonicalizeTriples(
  refs: ReadonlyArray<{
    artifactId: string;
    representationRevisionId: string;
    semanticAssertionId: string;
  }>,
): string[] {
  const set = new Set<string>();
  for (const r of refs) set.add(refTripleKey(r));
  return [...set].sort();
}

/** Content-addressed selection key. A replay of the same selection yields
 *  the same key (deterministic, dedup + sort applied first). */
export function computeSelectionKey(input: {
  parentRunId: string;
  parentPackageName: string;
  slotId: string;
  selectionMode: "interactive" | "autonomous";
  refs: ReadonlyArray<{
    artifactId: string;
    representationRevisionId: string;
    semanticAssertionId: string;
  }>;
}): string {
  // Structured, injective material (JSON tuples — not a delimiter-joined
  // string) so the key is collision-free independent of ref-id shape. Triples
  // are deduped + sorted for replay-stability.
  const tuples = [
    ...new Map(
      input.refs.map((r) => [
        refTripleKey(r),
        [r.artifactId, r.representationRevisionId, r.semanticAssertionId] as const,
      ]),
    ).values(),
  ].sort((a, b) =>
    refTripleKey({
      artifactId: a[0],
      representationRevisionId: a[1],
      semanticAssertionId: a[2],
    }).localeCompare(
      refTripleKey({
        artifactId: b[0],
        representationRevisionId: b[1],
        semanticAssertionId: b[2],
      }),
    ),
  );
  const material = JSON.stringify({
    parentRunId: input.parentRunId,
    parentPackageName: input.parentPackageName,
    slotId: input.slotId,
    selectionMode: input.selectionMode,
    triples: tuples,
  });
  return createHash("sha256").update(material).digest("hex");
}

export type SelectionEnvelope = {
  slotId: string;
  resolutionMode: "override" | "accumulate";
  selectedRefs: Array<{
    artifactId: string;
    representationRevisionId: string;
    semanticAssertionId: string;
  }>;
};

/** Parse the JSON envelope string emitted by the renderer (interactive) or
 *  synthesized in the autonomous finalize ApiNode. Throws ContextRouteError
 *  (422) on malformed input. */
export function parseUserResponseEnvelope(userResponse: string): SelectionEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(userResponse);
  } catch {
    throw new ContextRouteError(422, "bad_envelope", "userResponse is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new ContextRouteError(422, "bad_envelope", "userResponse is not an object");
  }
  const o = parsed as Record<string, unknown>;
  const slotId = typeof o.slotId === "string" ? o.slotId : "";
  const resolutionMode = o.resolutionMode === "override" ? "override" : "accumulate";
  const rawRefs = Array.isArray(o.selectedRefs) ? o.selectedRefs : [];
  const selectedRefs = rawRefs.map((r) => {
    const x = (r ?? {}) as Record<string, unknown>;
    return {
      artifactId: String(x.artifactId ?? ""),
      representationRevisionId: String(x.representationRevisionId ?? ""),
      semanticAssertionId: String(x.semanticAssertionId ?? ""),
    };
  });
  if (!slotId) {
    throw new ContextRouteError(422, "bad_envelope", "userResponse missing slotId");
  }
  return { slotId, resolutionMode, selectedRefs };
}

/** Revalidate submitted refs against the TRUSTED candidate set. Returns the
 *  matched trusted candidates (NOT the body-supplied refs — extension /
 *  sourceScope / ownerId come from the resolver, not the client). Throws
 *  ContextRouteError(422) on any membership / min / max / mode violation. */
export function revalidateSelectedRefs(input: {
  submitted: SelectionEnvelope["selectedRefs"];
  candidates: ContextCandidate[];
  slot: AgentContextSlot;
}): ContextCandidate[] {
  const { submitted, candidates, slot } = input;
  const byTriple = new Map<string, ContextCandidate>();
  for (const c of candidates) byTriple.set(refTripleKey(c), c);

  const seen = new Set<string>();
  const trusted: ContextCandidate[] = [];
  for (const ref of submitted) {
    const key = refTripleKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    const match = byTriple.get(key);
    if (!match) {
      throw new ContextRouteError(
        422,
        "ref_not_in_candidates",
        `selected ref ${key} is not in the trusted candidate set`,
      );
    }
    trusted.push(match);
  }

  const minItems = typeof slot.minItems === "number" ? slot.minItems : 0;
  if (trusted.length < minItems) {
    throw new ContextRouteError(
      422,
      "below_min_items",
      `selected ${trusted.length} refs < minItems ${minItems}`,
    );
  }
  if (typeof slot.maxItems === "number" && trusted.length > slot.maxItems) {
    throw new ContextRouteError(
      422,
      "above_max_items",
      `selected ${trusted.length} refs > maxItems ${slot.maxItems}`,
    );
  }
  if (slot.resolutionMode === "override" && trusted.length > 1) {
    throw new ContextRouteError(
      422,
      "override_multi_select",
      `override slot cannot have ${trusted.length} selected refs`,
    );
  }
  return trusted;
}

/** Build the append-only audit rows from trusted candidates. */
export function buildSelectionRows(input: {
  orgId: string;
  parentRunId: string;
  parentPackageName: string;
  slotId: string;
  selectionMode: "interactive" | "autonomous";
  trusted: ContextCandidate[];
  /** Who chose these refs, when that is not what `selectionMode` implies
   *  (cinatra#3080). A repair that inherits its producing run's answered
   *  screen runs the slot with NO person in it — `autonomous` — but the pick
   *  itself was made on the producing run, so the audit row repeats what that
   *  run's own row said (`user`, `agent` or `autonomous`) rather than deriving
   *  a new claim from the mode. Omitted everywhere else, where the mode is the
   *  answer. */
  selectedBy?: "user" | "agent" | "autonomous";
}): Array<{
  orgId: string;
  parentRunId: string;
  parentPackageName: string;
  slotId: string;
  artifactId: string;
  representationRevisionId: string;
  semanticAssertionId: string;
  extension: string;
  sourceScope: ResolvedContextRef["sourceScope"];
  selectedBy: "user" | "agent" | "autonomous";
  selectionMode: "interactive" | "autonomous";
}> {
  const selectedBy =
    input.selectedBy ?? (input.selectionMode === "autonomous" ? "autonomous" : "user");
  return input.trusted.map((c) => ({
    orgId: input.orgId,
    parentRunId: input.parentRunId,
    parentPackageName: input.parentPackageName,
    slotId: input.slotId,
    artifactId: c.artifactId,
    representationRevisionId: c.representationRevisionId,
    semanticAssertionId: c.semanticAssertionId,
    extension: c.extension,
    sourceScope: c.sourceScope,
    selectedBy,
    selectionMode: input.selectionMode,
  }));
}

// ---------------------------------------------------------------------------
// #822/#825 — compiled-workflow slot binding.
//
// An orchestrator agent composes context-using child agents. At
// /api/context-resolve callback time there is no execution-state signal for
// WHICH child is active (children run inside the parent's WayFlow on a
// shared, run-scoped auth), so the trusted slot source is derived from the
// STRUCTURE of the run package's own installed OAS instead.
//
// A child can name its package on the flow, on its callers, or both.
// ---------------------------------------------------------------------------

type Flow = Record<string, unknown>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function metadataCinatra({ metadata }: Flow) {
  return isPlainObject(metadata) && isPlainObject(metadata.cinatra) ? metadata.cinatra : null;
}

/** Matches the loader's _is_flow_definition. */
export function isFlowDefinition(rec: Record<string, unknown>): boolean {
  return (
    typeof rec["id"] === "string" &&
    (isPlainObject(rec["$referenced_components"]) ||
      typeof rec["start_node"] === "string" ||
      isPlainObject(rec["start_node"]) ||
      Array.isArray(rec["nodes"]))
  );
}

function indexFlowDefinitions(oas: Flow) {
  const declarations = new Map<Flow, string[]>();
  const markers = new Map<Flow, ContextMarker[]>();
  const callers: { node: Flow; subflow: Flow }[] = [];

  function walk(value: unknown, enclosing: Flow) {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, enclosing);
      return;
    }
    if (!isPlainObject(value)) return;
    const node = value;
    // A flow's own marker belongs to it, just like those on its nodes.
    const flow = node === oas || isFlowDefinition(node) ? node : enclosing;
    if (flow === node) {
      const slots = metadataCinatra(flow)?.contextSlots;
      if (Array.isArray(slots)) {
        const slotIds = slots.flatMap((slot) =>
          isPlainObject(slot) && typeof slot.slotId === "string" ? [slot.slotId] : [],
        );
        if (slotIds.length) declarations.set(flow, slotIds);
      }
    }
    const marker = readContextMarker(node);
    if (marker) {
      const local = markers.get(flow) ?? [];
      local.push(marker);
      markers.set(flow, local);
    }
    if (isPlainObject(node.subflow)) callers.push({ node, subflow: node.subflow });
    for (const child of Object.values(node)) walk(child, flow);
  }
  walk(oas, oas);

  function ownerNames(flow: Flow) {
    const names = new Set<string>();
    function add(node: Flow) {
      const name = metadataCinatra(node)?.packageName;
      if (typeof name === "string" && name) names.add(name);
    }
    add(flow);
    if (typeof flow.id === "string") {
      for (const { node, subflow } of callers) {
        if (subflow === flow || subflow.$component_ref === flow.id) add(node);
      }
    }
    return names;
  }

  const carriers = Array.from(declarations, ([flow, slotIds]) => ({ flow, slotIds }));
  function hasDuplicateId(flow: Flow) {
    return flow.id === oas.id || (declarations.has(flow) &&
      carriers.some((other) => other.flow !== flow && other.flow.id === flow.id));
  }

  return { carriers, markers, ownerNames, hasDuplicateId };
}

// A flow asks for the slots it declares, except those another flow supplies
// through parentSatisfiedContextSlots. Slots are allocated per declaring flow.
export function readContextSlotsOfRunFlow(
  oas: Record<string, unknown>,
  { runPackageName, slotPackageName, slotId }: {
    runPackageName: string;
    slotPackageName: string;
    slotId: string;
  },
): AgentContextSlot[] {
  const { carriers, markers, ownerNames, hasDuplicateId } = indexFlowDefinitions(oas);
  const asked = runPackageName === slotPackageName ? [oas] : carriers
    .filter(({ flow, slotIds }) => {
      if (flow === oas || !slotIds.includes(slotId) || hasDuplicateId(flow)) return false;
      const names = ownerNames(flow);
      return names.size === 1 && names.has(slotPackageName);
    })
    .map(({ flow }) => flow);

  return asked.flatMap((flow) => {
    const slots = readAgentContextSlotsFromOas(flow);
    const ownPackage = metadataCinatra(flow)?.packageName;
    if (!ownPackage) return slots;
    // A line supplies the first other flow that names the package and declares the slot.
    const supplied = new Set(carriers.flatMap((parent) =>
      readParentSatisfiedContextSlotsFromOas(parent.flow)
        .filter(({ childPackage, childSlotId }) => childPackage === ownPackage && flow ===
          carriers.find((child) => child.flow !== parent.flow && child.slotIds.includes(childSlotId) &&
            metadataCinatra(child.flow)?.packageName === childPackage)?.flow)
        .map((line) => line.childSlotId),
    ));
    return slots.filter((slot) => !supplied.has(slot.slotId) ||
      markers.get(flow)?.some((marker) => marker.slotId === slot.slotId));
  });
}

/** Only one distinct package may own a marked or declaring child flow. */
export function findBoundChildPackageForSlot(
  oas: Record<string, unknown>,
  slotId: string,
  opts?: {
    /** Allow an unmarked declaration on the run-token path. */
    allowDeclarationBinding?: boolean;
  },
): string | null {
  const { carriers, markers, ownerNames, hasDuplicateId } = indexFlowDefinitions(oas);
  // Either marker family blocks declaration binding. Only author steps bind a child.
  let marked = false;
  const owners = new Set<string>();
  for (const [flow, local] of markers) {
    for (const marker of local) {
      if (marker.slotId !== slotId) continue;
      marked = true;
      if (flow === oas || marker.family !== "author-placed") continue;
      if (hasDuplicateId(flow)) return null;
      for (const name of ownerNames(flow)) owners.add(name);
    }
  }
  if (!marked) {
    if (!opts?.allowDeclarationBinding) return null;
    const matches = carriers.flatMap(({ flow, slotIds }) =>
      slotIds.filter((id) => id === slotId).map(() => flow),
    );
    const [flow] = matches;
    if (matches.length !== 1 || flow === oas || hasDuplicateId(flow)) return null;
    for (const name of ownerNames(flow)) owners.add(name);
  }
  return owners.size === 1 ? [...owners][0] : null;
}
