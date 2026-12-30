import { createHash, createHmac } from "node:crypto";
import { readContextMarker } from "@cinatra-ai/agents/artifact-binding";
import {
  constantTimeHexEqual,
  contextExpiryFailure,
  parseContextAttestationHeader,
  parseInjectedContextNodeId,
  type ContextNodeKind,
} from "./context-attestation";
import { readAgentContextSlotsFromOas, type AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";
import type { ResolvedContextRef } from "./context-resolver";

// ---------------------------------------------------------------------------
// Pure support logic for /api/context-resolve and /api/context-finalize.
//
// Verification uses the shared marker reader and slot schema.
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
  acceptedArtifactExtensions: AgentContextSlot["acceptedArtifactExtensions"];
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
// Author-placed steps use the marker in the flow stored with the run to bind their package.
// Ground truth (verified against blog-pipeline-agent's compiled cinatra/oas.json):
// an orchestrator's flow inlines each composed child's context-resolution
// FlowNode, whose `metadata.cinatra.purpose` is the context marker for the slot
// (author-placed, or injected by the loader at mount), INSIDE the child's subflow
// DEFINITION (a Flow with an `id`), while the child's package identity lives on
// the REFERENCING FlowNode (`subflow.$component_ref === <definition id>` plus
// `metadata.cinatra.packageName`). Ownership therefore needs a two-pass join
// over `$component_ref`, not a nearest-enclosing-metadata walk (which would
// silently mis-resolve on the real shape).
// ---------------------------------------------------------------------------

function metadataCinatra(
  node: Record<string, unknown>,
): Record<string, unknown> | null {
  const meta = node["metadata"];
  if (typeof meta !== "object" || meta === null) return null;
  const cin = (meta as Record<string, unknown>)["cinatra"];
  return typeof cin === "object" && cin !== null
    ? (cin as Record<string, unknown>)
    : null;
}

/** A Flow definition owns child components — it carries an `id` plus flow
 *  structure. The walk tracks the nearest enclosing one so a marker can be
 *  attributed to the subflow DEFINITION that contains it. */
function isFlowDefinition(node: Record<string, unknown>): boolean {
  return (
    typeof node["id"] === "string" &&
    (typeof node["$referenced_components"] === "object" ||
      typeof node["start_node"] === "string" ||
      Array.isArray(node["nodes"]))
  );
}

/** Which child package does the flow of an ORCHESTRATOR'S run bind to a
 *  context slot?
 *
 *  Single recursive pass that collects both halves of a join:
 *   - the Flow definition ids whose subtree carries a
 *     context-resolution marker (of either family) for `slotId`, and
 *   - the `metadata.cinatra.packageName` of every FlowNode that references a
 *     definition via `subflow.$component_ref`.
 *  The slot's owner is the package that references a marked definition.
 *
 *  Fail-closed contract — returns null when the slot is unbound in this
 *  workflow, the enclosing definition has no package-named referencer (e.g. a
 *  marker sitting in the orchestrator's own root flow), or more than one
 *  DISTINCT package ends up bound to the same slotId (ambiguity is never
 *  trusted). Only an EXACT, unambiguous single owner is returned. */
export function findBoundChildPackageForSlot(
  oas: Record<string, unknown>,
  slotId: string,
): string | null {
  const markedDefinitionIds = new Set<string>();
  const packageByDefinitionId = new Map<string, Set<string>>();

  const walk = (node: unknown, enclosingDefinitionId: string | null): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, enclosingDefinitionId);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const rec = node as Record<string, unknown>;
    const cin = metadataCinatra(rec);

    // Core's one reader of the marker (cinatra#5996).
    if (enclosingDefinitionId && readContextMarker(rec)?.slotId === slotId) {
      markedDefinitionIds.add(enclosingDefinitionId);
    }

    const subflow = rec["subflow"];
    const componentRef =
      typeof subflow === "object" && subflow !== null
        ? (subflow as Record<string, unknown>)["$component_ref"]
        : null;
    if (
      typeof componentRef === "string" &&
      typeof cin?.["packageName"] === "string"
    ) {
      const set = packageByDefinitionId.get(componentRef) ?? new Set<string>();
      set.add(cin["packageName"] as string);
      packageByDefinitionId.set(componentRef, set);
    }

    const nextDefinitionId = isFlowDefinition(rec)
      ? (rec["id"] as string)
      : enclosingDefinitionId;
    for (const value of Object.values(rec)) walk(value, nextDefinitionId);
  };

  walk(oas, null);

  const owners = new Set<string>();
  for (const defId of markedDefinitionIds) {
    for (const pkg of packageByDefinitionId.get(defId) ?? []) owners.add(pkg);
  }
  return owners.size === 1 ? [...owners][0] : null;
}

/** Verify the executing mount's embedded slot declarations before using them. */
export function verifyContextRecord(input: {
  key: string | undefined | null;
  contextId: string | null;
  nodeIdHeader: string | null;
  attestationHeader: string | null;
  record: string | null;
  packageName: string;
  slotId: string;
  expectedKind: ContextNodeKind;
  nowMs?: number;
}): { ok: true; slots: AgentContextSlot[] } | { ok: false; code: string; message: string } {
  const { key, contextId, nodeIdHeader: node, record: encoded, slotId } = input;
  if (!contextId) {
    return { ok: false, code: "attestation_context_required", message: "missing context id" };
  }
  if (!key) {
    return { ok: false, code: "attestation_unconfigured", message: "missing context attestation key" };
  }
  const proof = parseContextAttestationHeader(input.attestationHeader);
  if (!node || !encoded || proof?.version !== "v3") {
    return { ok: false, code: "attestation_missing", message: "missing v3 context record or proof" };
  }
  const signature = createHmac("sha256", key)
    .update(["v3", contextId, node, proof.expiryEpochSeconds, encoded].join("\n"))
    .digest("hex");
  if (!constantTimeHexEqual(proof.sigHex, signature)) {
    return { ok: false, code: "attestation_invalid", message: "context attestation signature did not verify" };
  }
  const failure = contextExpiryFailure(proof.expiryEpochSeconds, input.nowMs ?? Date.now());
  if (failure) return failure;

  const parsed = parseInjectedContextNodeId(node);
  if (!parsed) {
    return { ok: false, code: "attestation_node_unrecognized", message: "unknown context node" };
  }
  if (parsed.slotId !== slotId) {
    return { ok: false, code: "attestation_slot_mismatch", message: "context node owns a different slot" };
  }
  if (parsed.kind !== input.expectedKind) {
    return { ok: false, code: "attestation_kind_mismatch", message: "wrong context endpoint" };
  }

  const invalid = { ok: false, code: "context_record_invalid", message: "invalid context record" } as const;
  let record: Record<string, unknown>;
  try {
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) return invalid;
    record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return invalid;
  }
  if (
    !record || typeof record !== "object" || Array.isArray(record) ||
    Object.keys(record).length !== 3 ||
    !["packageName", "slotId", "slots"].every((key) => Object.hasOwn(record, key))
  ) {
    return invalid;
  }
  if (record.packageName !== input.packageName) {
    return { ok: false, code: "package_mismatch", message: "context record names a different package" };
  }
  if (record.slotId !== slotId) {
    return { ok: false, code: "attestation_slot_mismatch", message: "context record names a different slot" };
  }
  // The reader throws for a wrong list: a signed record with one is refused like any other.
  let slots: AgentContextSlot[];
  try {
    slots = readAgentContextSlotsFromOas({
      metadata: { cinatra: { contextSlots: record.slots } },
    });
  } catch {
    return invalid;
  }
  const ids = new Set(slots.map((slot) => slot.slotId));
  if (ids.size !== slots.length || !ids.has(slotId)) return invalid;
  return { ok: true, slots };
}
