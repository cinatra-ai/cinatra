import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import {
  ARTIFACT_IMAGE_TOOL,
  ARTIFACT_MATERIALIZE_TOOL,
  collectArtifactBindingsFromOasDocument,
  parseArtifactBindingDeclaration,
  producesObjectTypeIdForExtension,
  readArtifactReviewTargetsInput,
  readFlowControlTopology,
  type CollectedArtifactBinding,
  type PersistedArtifactBindingDeclaration,
  type SemanticArtifactProducesRef,
} from "@cinatra-ai/agents/artifact-binding";
import {
  deriveScopeOwnership,
  type ScopeDerivedOwnership,
} from "@cinatra-ai/mcp-server/obo-ceiling";
import { resolveBoundArtifactTarget } from "./resolve-bound-artifact-type";
import { registerAllObjectTypes } from "@/lib/register-all-object-types";
import { getPooledDb } from "@/lib/db/pooled";
import {
  getPostgresConnectionString,
  postgresSchema,
} from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";
import { createSemanticArtifact } from "./artifact-creation";
import { isPublishCallInFlightAbort, PUBLISH_CALL_IN_FLIGHT_CODE } from "@/lib/lifecycle/lifecycle-emit";
import {
  MAX_AUTHORED_CONTENT_BYTES,
  TEXT_AUTHORING_COMPATIBLE_MIMES,
} from "./artifact-authoring";
import { isArtifactExtensionWriteAllowed } from "./artifact-extension-access";
import { declaredJsonContentRefusal, isDeclaredJsonAuthoringMime } from "./declared-json-authoring";
import { isJsonDocumentMime } from "./artifact-content-channel";
import { holdArtifactWriteGuard, type ArtifactWriteGuard } from "./artifact-write-guard";
import {
  claimMaterialization,
  buildFinalizeMaterializationQuery,
  isMaterializationFinalizeConflict,
  readFinalizedMaterialization,
  findFinalizedFanoutMessageMaterialization,
  findFinalizedMidRunMaterialization,
  recordFanoutReuseMaterialization,
  restampReusedRevision,
  type MaterializationDetection,
} from "./materialization-ledger";

// ---------------------------------------------------------------------------
// Run-completion artifact materializer (cinatra#923).
//
// Called from the WayFlow terminal-success branch
// (`packages/agents/src/execution.ts:handleWayflowTaskState`) BEFORE the one
// `transitionRunStatus(..., "completed")` call, so the per-output refs (or
// failures) splice into the SAME `stepResults` payload — no second
// transition, no second write path.
//
// For every `outputs[].cinatra.artifact` binding the run's template package
// declares (grammar: @cinatra-ai/agents/artifact-binding), resolve
// content/title/mime from the EndNode-declared outputs the WayFlow sentinel
// surfaced, validate against the artifact extension's accepts, and write
// through `createSemanticArtifact` — the ONLY artifact write path — under
// the idempotency ledger (claim → write+finalize atomically → re-drives
// return the finalized refs).
//
// Failure posture: `materializeRunArtifacts` NEVER throws. Every failure is a
// per-output `ok:false` outcome the caller records into stepResults, and that
// outcome is LOAD-BEARING (cinatra#2486): BOTH terminal branches — WayFlow
// (`handleWayflowTaskState`) and external-A2A (`finalizeExternalA2ARun`,
// cinatra#2497) — land the run `failed` with the reason in `agent_runs.error`
// and the full outcome list in the same stepResults payload, instead of
// reporting a clean success for a run that produced nothing. `[]` (no package,
// or a package declaring no bindings) stays a clean success; only a real
// `ok:false` fails the run. ONE documented asymmetry: the external-A2A branch
// does not treat the WHOLESALE `(binding-resolution)` outcome as fatal, because
// an external template's package name is a connector-derived routing key that
// resolves only when the remote peer really is a published cinatra package —
// see that function for the full rationale.
//
// Registry-outage narrowing (cinatra#2498): #2486 fails closed on a wholesale
// binding-resolution failure (registry unreachable) because it cannot prove
// the run owed no artifact. That fail-closed posture used to cover EVERY run,
// including ones whose packages declare no bindings at all. This module now
// consults `agent_templates.has_artifact_bindings` — the locally-persisted
// fact the OAS compiler derives at install/recompile time — BEFORE ever
// calling the registry; a locally-provable `false` returns `[]` straight
// away, so a registry outage only fails runs whose packages actually declare
// a binding (or predate the column, where the prior fail-closed behavior is
// preserved exactly). It runs BEFORE the wholesale-failure classification
// above, and BOTH terminal branches inherit it through this one function: an
// external-A2A run whose pinned template provably owes nothing now completes
// cleanly during an outage instead of failing on `unavailable`, and every path
// the flag cannot prove keeps #2497's classification untouched.
//
// Executed-declaration authority (cinatra#3208): the two paragraphs above
// describe a module that re-derived a run's bindings by re-reading the PACKAGE
// REGISTRY for the run's (packageName, packageVersion) pair — while execution
// itself was bound to the immutable template-version snapshot on
// `agent_templates`. Two authorities, nothing binding them together: a registry
// copy that had drifted from the copy the template was compiled from failed the
// run on a binding it never declared, after all of the model work was done (the
// measured symptom named a RETIRED scalar `titleFrom` output on a run whose
// executed declaration is the fan-out one). The compile that produces a template
// version now PERSISTS the declaration it found, in `agent_templates
// .artifact_bindings`, and this module reads that instead — under the same
// version-pin guard `has_artifact_bindings` already uses. When it resolves, the
// registry is not called at all. The registry read survives ONLY as the fallback
// for a row whose declaration reads as unknown (compiled before the column, or
// by a compile with no readable sibling manifest), where everything the two
// paragraphs above describe still applies unchanged.
//
// The declarative path requires NO `skills.authoring` on the extension
// (`authorArtifact` stays the LLM-judgment path); title and MIME come from
// the binding — never prompt-invented.
//
// The deterministic `artifact_materialize` passthrough tool (cinatra#925,
// `materializeToolArtifact` below) shares the same write core
// (`writeClaimedArtifact`) and the same ledger with `path:'materialize_tool'`
// and the calling node's id as the output identity.
// ---------------------------------------------------------------------------

export type RunArtifactMaterializationOutcome =
  | {
      ok: true;
      outputId: string;
      nodeId: string;
      extension: string;
      artifactId: string;
      representationRevisionId: string;
      /** true when the idempotency ledger already held finalized refs. */
      deduped: boolean;
    }
  | {
      ok: false;
      outputId: string;
      nodeId: string | null;
      extension: string | null;
      error: string;
      /**
       * cinatra#2497 — set ONLY on the WHOLESALE binding-resolution outcome
       * (the run's package could not be read at all), and then always. A
       * POSITIVE classification, so a caller never has to infer intent from an
       * error string or from the synthetic `outputId`:
       *
       *   "package-not-found" — the registry answered a DEFINITIVE 404: this
       *     package does not exist, therefore the run demonstrably declared no
       *     artifact binding. The only outcome a caller may treat as "nothing
       *     was owed".
       *   "unavailable" — anything else (registry outage, auth/config failure,
       *     5xx, a failed template read). EVIDENCE-FREE: the package may well
       *     declare bindings, so a caller must NOT read this as "nothing was
       *     owed" — that is exactly the #2486 silent success.
       */
      bindingResolution?: "package-not-found" | "unavailable";
    };

/** pacote reports a registry 404 as `code: "E404"` / `statusCode: 404`. */
function isRegistryNotFound(err: unknown): boolean {
  const candidate = err as { code?: unknown; statusCode?: unknown } | null;
  return candidate?.code === "E404" || candidate?.statusCode === 404;
}

/**
 * cinatra#2497 — positively classify a wholesale binding-resolution failure.
 *
 * Fail-closed by default: `unavailable` unless absence is PROVEN. A connection
 * refusal, a 5xx, an auth or config failure, a failed template read — all stay
 * `unavailable`, because a caller must never read them as "this run declared no
 * artifact binding".
 *
 * A 404 out of `getAgentPackage` is NOT proof on its own: that call does a
 * packument read AND a tarball extraction, so a PRESENT package whose tarball
 * 404s is indistinguishable from an absent one. Absence is therefore confirmed
 * with a NAME-level, metadata-only packument probe — the only read that can
 * prove it. Runs on the FAILURE path only, never on the hot path.
 */
async function classifyBindingResolutionFailure(
  err: unknown,
  packageName: string | null,
): Promise<"package-not-found" | "unavailable"> {
  if (packageName === null || !isRegistryNotFound(err)) return "unavailable";
  try {
    const [{ getPublishedExtensionSummary }, { loadVerdaccioConfigForReads }] =
      await Promise.all([
        import("@cinatra-ai/registries"),
        import("@/lib/verdaccio-config"),
      ]);
    await getPublishedExtensionSummary(
      { packageName },
      await loadVerdaccioConfigForReads(),
    );
    // The packument resolves: the package EXISTS, so the 404 came from the
    // tarball (or a moved dist) — evidence-free, fail closed.
    return "unavailable";
  } catch (probeErr) {
    return isRegistryNotFound(probeErr) ? "package-not-found" : "unavailable";
  }
}

/**
 * Resolve a binding's MIME from `declaredMime` or the named `mimeFrom` output,
 * then gate it on the text-authorable universe. Shared by the scalar and the
 * fan-out roads so both report the same sentence.
 */
function resolveBindingMime(
  binding: CollectedArtifactBinding["binding"],
  outputs: Record<string, unknown>,
): { ok: true; mime: string } | { ok: false; error: string } {
  let mime: string;
  if (binding.declaredMime !== undefined) {
    mime = binding.declaredMime;
  } else {
    const mimeRaw = outputs[binding.mimeFrom as string];
    if (typeof mimeRaw !== "string" || mimeRaw.length === 0) {
      return {
        ok: false,
        error: `mimeFrom output "${binding.mimeFrom}" did not resolve to a non-empty string`,
      };
    }
    mime = mimeRaw;
  }
  if (!TEXT_AUTHORING_COMPATIBLE_MIMES.has(mime)) {
    return {
      ok: false,
      error: `resolved MIME "${mime}" is not text-authorable — declarative bindings are v1-scoped to ${[...TEXT_AUTHORING_COMPATIBLE_MIMES].join(", ")}`,
    };
  }
  return { ok: true, mime };
}

/**
 * Fan-out write-amplification caps (cinatra#3034). The scalar path writes ONE
 * row per binding; a fan-out writes one per MEMBER and the member list arrives
 * from a model's answer, so the list itself is bounded BEFORE any member is
 * written. Both caps are fail-closed on the whole binding: an over-long list is
 * refused, never silently trimmed to the cap.
 */
export const MAX_FAN_OUT_MEMBERS = 50;
export const MAX_FAN_OUT_TOTAL_BYTES = MAX_AUTHORED_CONTENT_BYTES;

/**
 * Read a fanned-out member's own title: its FIRST line, behind the declared
 * prefix. Fail-closed on both counts — an unmarked first line and an empty
 * title are refused rather than invented, and the member's bytes are written
 * verbatim (the marker line stays part of the artifact's text).
 */
function readFanOutMemberTitle(
  member: string,
  titlePrefix: string,
): { ok: true; title: string } | { ok: false; error: string } {
  const firstLine = member.split("\n", 1)[0] ?? "";
  if (!firstLine.startsWith(titlePrefix)) {
    return {
      ok: false,
      error: `its first line does not open with the declared title prefix "${titlePrefix}"`,
    };
  }
  const title = firstLine.slice(titlePrefix.length).trim();
  if (title.length === 0) {
    return {
      ok: false,
      error: `its first line carries no non-empty title behind "${titlePrefix}"`,
    };
  }
  return { ok: true, title };
}

/**
 * A plain JSON object member — not an array, not null, not a class instance.
 * The member-field fan-out (cinatra#3732) files exactly such a member.
 */
function isPlainObjectMember(member: unknown): member is Record<string, unknown> {
  if (typeof member !== "object" || member === null || Array.isArray(member)) return false;
  const proto = Object.getPrototypeOf(member);
  return proto === Object.prototype || proto === null;
}

/**
 * Read a member-field fan-out member (cinatra#3732): the member ITSELF is the
 * body, serialized as JSON unchanged, and its title is the value of the member's
 * OWN field the binding names — trimmed, non-empty, never invented and never
 * read from outside the member. Fail-closed on each count, for this member only.
 */
function readFanOutObjectMember(
  member: unknown,
  titleField: string,
): { ok: true; title: string; body: string } | { ok: false; error: string } {
  if (!isPlainObjectMember(member)) {
    return {
      ok: false,
      error:
        `it is not a plain object (got ${
          member === null ? "null" : Array.isArray(member) ? "array" : typeof member
        }) — a member-field fan-out files each object member as itself`,
    };
  }
  const raw = Object.prototype.hasOwnProperty.call(member, titleField)
    ? member[titleField]
    : undefined;
  if (typeof raw !== "string") {
    return {
      ok: false,
      error:
        raw === undefined
          ? `its title field "${titleField}" is missing`
          : `its title field "${titleField}" is not a string (got ${
              raw === null ? "null" : Array.isArray(raw) ? "array" : typeof raw
            })`,
    };
  }
  const title = raw.trim();
  if (title.length === 0) {
    return { ok: false, error: `its title field "${titleField}" carries no non-empty title` };
  }
  let body: string;
  try {
    body = JSON.stringify(member);
  } catch (err) {
    return {
      ok: false,
      error: `it could not be serialized as JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true, title, body };
}

function pool(): Pool {
  return getPooledDb({
    name: "run-artifact-materializer",
    connectionString: () => getPostgresConnectionString(),
  });
}

// Published package versions are immutable, so bindings for a PINNED
// (packageName, packageVersion) pair are cacheable for the process lifetime.
// Unpinned lookups (null version → dist-tag default, which can move) are
// never cached.
const pinnedBindingsCache = new Map<
  string,
  {
    bindings: CollectedArtifactBinding[];
    errors: string[];
    produces: string[];
    producesRefs: SemanticArtifactProducesRef[];
    reviewedWriteNodeIds: ReadonlySet<string>;
  }
>();

/**
 * cinatra#3035: the ids of the nodes whose write a marked review gate THAT
 * EXECUTES reviews. Read with the compiler's own topology and marker reading
 * (`readFlowControlTopology`, `readArtifactReviewTargetsInput`), so only what
 * compiles to a marked step counts: a top-level InputMessageNode reachable from
 * the start node (the compiler propagates no marker out of a nested subflow).
 * Such a gate reviews a write only when its marker names one of its own declared
 * inputs (not blank once trimmed) and all of these hold, read the fail-closed
 * way (when in doubt, unreviewed, so the core default review stays):
 * - the writer is a top-level artifact-writing passthrough ApiNode
 *   (`artifact_materialize` or `artifact_image_generate`) reachable from start;
 * - a DATA path carries THAT writer's output into the targets input: a direct
 *   edge, or through executed non-writing ApiNodes (collectors) only. The walk
 *   never passes through another writer (its inputs feed a different artifact),
 *   a FlowNode or any other node, and each edge it follows runs from a node
 *   that control-reaches the node it feeds;
 * - the gate POST-DOMINATES the writer and every collector on that path: every
 *   control path from it to the end passes the gate (all branches counted).
 * A write inside a FlowNode's subflow reads unreviewed, and so does a node id
 * that also stands in a subflow or in an unreviewed place.
 */
function readReviewedWriteNodeIds(doc: Record<string, unknown>): ReadonlySet<string> {
  const refs: Record<string, unknown> = isRecord(doc.$referenced_components)
    ? doc.$referenced_components
    : {};
  const { adjacency, reachable } = readFlowControlTopology(doc);
  const executed = new Set(reachable);
  const edges = Array.isArray(doc.data_flow_connections) ? doc.data_flow_connections : [];
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const queue = [...(adjacency.get(from) ?? [])];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      queue.push(...(adjacency.get(id) ?? []));
    }
    return false;
  };
  // The gate post-dominates `from` when `from` reaches the gate and no node
  // without a successor (the end, or a dead end) is reachable from `from`
  // without passing the gate. Every edge counts, whatever its branch.
  const postDominates = (gateId: string, from: string): boolean => {
    if (from === gateId || !reaches(from, gateId)) return false;
    const seen = new Set<string>([from]);
    const queue = [from];
    while (queue.length > 0) {
      const id = queue.shift()!;
      const next = adjacency.get(id) ?? [];
      if (next.length === 0) return false;
      for (const n of next) {
        if (n === gateId || seen.has(n)) continue;
        seen.add(n);
        queue.push(n);
      }
    }
    return true;
  };
  const apiTool = (id: string): string | undefined | null => {
    const node = refs[id];
    if (!isRecord(node) || node.component_type !== "ApiNode") return null;
    const tool = isRecord(node.data) ? node.data.tool : undefined;
    return typeof tool === "string" ? tool : undefined;
  };
  const isWriter = (id: string): boolean => {
    const tool = apiTool(id);
    return tool === ARTIFACT_MATERIALIZE_TOOL || tool === ARTIFACT_IMAGE_TOOL;
  };
  // Data edges by destination: each node -> the nodes that feed any of its inputs.
  const feeders = new Map<string, string[]>();
  for (const edge of edges) {
    if (!isRecord(edge)) continue;
    const from = refOf(edge.source_node);
    const to = refOf(edge.destination_node);
    if (from === undefined || to === undefined) continue;
    if (!feeders.has(to)) feeders.set(to, []);
    feeders.get(to)!.push(from);
  }
  const reviewedPlaces = new Set<string>();
  for (const gateId of reachable) {
    const gate = refs[gateId];
    if (!isRecord(gate) || gate.component_type !== "InputMessageNode") continue;
    const targetsInput = readArtifactReviewTargetsInput(gate);
    if (targetsInput === undefined || targetsInput.trim().length === 0) continue;
    const inputs = Array.isArray(gate.inputs) ? gate.inputs : [];
    if (!inputs.some((port) => isRecord(port) && port.title === targetsInput)) continue;
    // Backwards from the gate's targets input: writers end the walk, executed
    // collectors the gate post-dominates pass it on, every other node stops it.
    const visited = new Set<string>();
    const pending: string[] = [];
    for (const edge of edges) {
      if (!isRecord(edge) || refOf(edge.destination_node) !== gateId) continue;
      if (edge.destination_input !== targetsInput) continue;
      const source = refOf(edge.source_node);
      if (source !== undefined && reaches(source, gateId)) pending.push(source);
    }
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (visited.has(id) || id === gateId) continue;
      visited.add(id);
      if (!executed.has(id) || !postDominates(gateId, id)) continue;
      if (isWriter(id)) {
        reviewedPlaces.add(id);
        continue;
      }
      if (apiTool(id) === null) continue;
      for (const from of feeders.get(id) ?? []) {
        if (reaches(from, id)) pending.push(from);
      }
    }
  }
  // Each node id -> the places it stands in. Anything inside a called
  // FlowNode's subflow stands in NESTED, a place no gate reviews.
  const NESTED = "\u0000nested";
  const places = new Map<string, Set<string>>();
  const place = (id: unknown, at: string): void => {
    if (typeof id !== "string" || id.length === 0) return;
    if (!places.has(id)) places.set(id, new Set());
    places.get(id)!.add(at);
  };
  for (const top of reachable) {
    place(top, top);
    const component = refs[top];
    if (!isRecord(component)) continue;
    place(component.id, top);
    if (component.component_type !== "FlowNode") continue;
    const seen = new Set<object>();
    const pending: unknown[] = [component.subflow];
    while (pending.length > 0) {
      const value = pending.pop();
      if (value === null || typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      if (Array.isArray(value)) {
        for (const item of value) pending.push(item);
        continue;
      }
      const record = value as Record<string, unknown>;
      if (typeof record.component_type === "string") place(record.id, NESTED);
      const ref = record.$component_ref;
      if (typeof ref === "string") {
        place(ref, NESTED);
        pending.push(refs[ref]);
      }
      for (const item of Object.values(record)) pending.push(item);
    }
  }
  const reviewed = new Set<string>();
  for (const [id, at] of places) {
    if ([...at].every((p) => reviewedPlaces.has(p))) reviewed.add(id);
  }
  return reviewed;
}

function refOf(value: unknown): string | undefined {
  const ref = isRecord(value) ? value.$component_ref : undefined;
  return typeof ref === "string" ? ref : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type RunPackageBindings = {
  bindings: CollectedArtifactBinding[];
  errors: string[];
  produces: string[];
  /** The FULL typed produces entries (cinatra#1454) — carries per-entry
   *  objectTypeId so the materializer resolves the declared target type. */
  producesRefs: SemanticArtifactProducesRef[];
  /** cinatra#3035: the nodes whose write an executed marked gate reviews. */
  reviewedWriteNodeIds: ReadonlySet<string>;
};

async function loadRunPackageBindings(input: {
  packageName: string;
  packageVersion: string | null;
}): Promise<RunPackageBindings> {
  const cacheKey =
    input.packageVersion !== null
      ? `${input.packageName}@${input.packageVersion}`
      : null;
  if (cacheKey !== null) {
    const cached = pinnedBindingsCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  // Dynamic imports keep the registries surface out of this module's static
  // graph (same posture as resolveProducerAssertionPlan).
  const [{ getAgentPackage }, { loadVerdaccioConfigForReads }] = await Promise.all([
    import("@cinatra-ai/registries"),
    import("@/lib/verdaccio-config"),
  ]);
  // getAgentPackage's fail-fast DI guard requires an explicit VerdaccioConfig
  // (cinatra#1454). This is a package-manifest READ, so use the READ-side
  // wrapper: it routes the consumer read token on consumer-attached instances
  // (where run completion happens) and falls through to the vendor loader
  // otherwise — the server-write loader would fail-closed on a consumer-only
  // instance lacking publish creds. Loaded only on a cache miss
  // (pinnedBindingsCache wraps the whole resolution above).
  const config = await loadVerdaccioConfigForReads();
  const pkg = await getAgentPackage(
    {
      packageName: input.packageName,
      packageVersion: input.packageVersion ?? undefined,
    },
    config,
  );
  const result = await readPackageBindings(pkg.manifest, pkg.payload);
  if (cacheKey !== null) pinnedBindingsCache.set(cacheKey, result);
  return result;
}

/** What a package's manifest and flow declare: one reading, wherever the two
 *  came from (the registry, or an uploaded agent's installed copy). */
async function readPackageBindings(manifest: unknown, payload: unknown): Promise<RunPackageBindings> {
  const producesReader = await import("@cinatra-ai/extensions/agent-produces-reader");
  // Defensive re-validation of binding↔produces parity at run time (the
  // compile/install gate already enforced it for fresh publishes). The
  // reader's quietly-[] result for an absent/malformed manifest block is
  // passed through AS the (empty) parity set — FAIL-CLOSED: a binding whose
  // package declares no produces yields a visible per-output failure, never
  // a skipped check (codex round 0). The produces set is also the runtime
  // authority for the `artifact_materialize` tool path (cinatra#925), so it
  // is computed (and cached) even when the OAS payload is absent/malformed.
  const producesRefs = producesReader.readAgentProducesFromPackageManifest(manifest);
  const produces = producesRefs.map((r) => r.extension);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { bindings: [], errors: [], produces, producesRefs, reviewedWriteNodeIds: new Set<string>() };
  }
  const collected = collectArtifactBindingsFromOasDocument(
    payload as Record<string, unknown>,
    { produces, producesRefs },
  );
  return {
    ...collected,
    produces,
    producesRefs,
    reviewedWriteNodeIds: readReviewedWriteNodeIds(payload as Record<string, unknown>),
  };
}

type InstalledCopy = { manifest: Uint8Array; flow: Uint8Array };

/**
 * cinatra#5559: the verified readings of ONE tool call. The whole package is read
 * and hashed to verify it, and one call asks more than once (per list member, and
 * again for the producer assertion), so those share a reading. A reading is named
 * by the content hash the install recorded and holds bytes that matched it; it
 * ends with the call, so the next call meets a missing or changed copy again.
 */
const installedCopyReadsOfThisCall = new AsyncLocalStorage<Map<string, Promise<InstalledCopy | null>>>();

/** The two files of an installed copy; `null` when the copy is missing or does
 *  not match the hash its install recorded. */
async function readVerifiedInstalledCopy(input: {
  packageName: string;
  digest: string;
  contentHash: string | null | undefined;
}): Promise<InstalledCopy | null> {
  const [{ resolveExtensionDataRoot }, { collectFileEntries }, storeCore] = await Promise.all([
    import("@/lib/extension-data-root"),
    import("@/lib/extension-package-store"),
    import("@/lib/extension-package-store-core"),
  ]);
  // The files are hashed and then read from the same bytes, so nothing changes
  // between the check and the read. The collector refuses a symbolic link.
  const entries = await collectFileEntries(
    storeCore.storeDigestDirV2(resolveExtensionDataRoot(), "agent", input.packageName, input.digest),
    [storeCore.STORE_SIDECAR_FILENAME],
  ).catch(() => null);
  if (entries === null || storeCore.contentHashOfEntries(entries) !== input.contentHash) return null;
  const bytesOf = (relPath: string) => entries.find((entry) => entry.relPath === relPath)?.bytes ?? new Uint8Array();
  return { manifest: bytesOf("package.json"), flow: bytesOf("cinatra/oas.json") };
}

/** The refusal of a type the installed manifest does not declare for an extension
 *  whose type it pins; `null` when it declares it, pins none, or none is named. */
function undeclaredTypeRefusal(
  packageName: string,
  producesRefs: readonly SemanticArtifactProducesRef[],
  write: { extension: string; objectTypeId?: string },
): string | null {
  const pinnedTypes = producesRefs
    .filter((r) => r.extension === write.extension && r.objectTypeId !== undefined)
    .map((r) => r.objectTypeId);
  if (write.objectTypeId === undefined || pinnedTypes.length === 0 || pinnedTypes.includes(write.objectTypeId)) {
    return null;
  }
  return (
    `object type "${write.objectTypeId}" is not declared in ${packageName}'s ` +
    `cinatra.produces ([${pinnedTypes.join(", ")}])`
  );
}

/**
 * cinatra#5559: the manifest and flow of an agent an administrator UPLOADED,
 * read from the copy its install put in the package store. That agent is in no
 * registry; the install row holds its copy's content hash, outside the store.
 *
 * Fail-closed. Once a live row that serves the organization says so, this copy
 * is the only answer: a registry package of the same name is not the one this
 * instance installed. It is refused when the organization has no single
 * finalized install of it, when the copy is missing or does not match the
 * recorded hash, when its manifest names another package or another version than
 * the run pins, and when its flow is not, byte for byte, the one this run was
 * dispatched with (it was installed again since, or the run recorded none).
 *
 * `null`: no live agent install row that serves this organization is an upload;
 * the package is read as before.
 *
 * Every road that stores an output while the run works asks here: the text tool,
 * its list form and its revisions, the image tool, and the producer assertion
 * written with the artifact.
 */
export async function readUploadedAgentPackage(input: {
  packageName: string;
  packageVersion: string | null;
  orgId: string;
  runId?: string;
}): Promise<
  | null
  | { ok: false; error: string }
  | { ok: true; manifest: Record<string, unknown>; payload: Record<string, unknown> }
> {
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  const live = (await readInstalledExtensionsByPackageName(input.packageName)).filter(
    (row) => row.kind === "agent" && (row.status === "active" || row.status === "locked"),
  );
  // Only the rows that serve this organization: its own and the instance-wide ones.
  // Another organization's upload never decides. An agent can run without an install
  // row, and an upload of that name elsewhere would take its writes away.
  const serving = live.filter((row) => row.organizationId == null || row.organizationId === input.orgId);
  const isUpload = ({ source }: (typeof live)[number]): boolean =>
    (source?.type === "local" || source?.type === "git") && Boolean(source.contentDigest);
  if (!serving.some(isUpload)) return null;

  const refuse = (why: string) => ({
    ok: false as const,
    error: `the installed copy of the uploaded agent ${input.packageName} cannot be used: ${why}`,
  });
  const { makeDefaultInstallAnchorResolver } = await import("@/lib/extension-install-anchor");
  const anchor = await (await makeDefaultInstallAnchorResolver(input.orgId, "org-then-workspace"))(input.packageName);
  if (!anchor || anchor.operatorSuppliedOrigin !== true || anchor.kind !== "agent" || !anchor.digest) {
    return refuse("this organization has no single finalized install of it");
  }
  const { digest, contentHash } = anchor;
  const reads = installedCopyReadsOfThisCall.getStore();
  const key = JSON.stringify([input.packageName, digest, contentHash]);
  const read = reads?.get(key) ?? readVerifiedInstalledCopy({ packageName: input.packageName, digest, contentHash });
  reads?.set(key, read);
  const copy = await read;
  if (copy === null) return refuse("it is missing or was changed after the install");
  const { flow } = copy;
  let manifest: unknown;
  let payload: unknown;
  try {
    manifest = JSON.parse(Buffer.from(copy.manifest).toString("utf8"));
    payload = JSON.parse(Buffer.from(flow).toString("utf8"));
  } catch {
    return refuse("its package.json or cinatra/oas.json cannot be read");
  }
  if (!isRecord(manifest) || !isRecord(payload) || manifest.name !== input.packageName) {
    return refuse("its package.json or cinatra/oas.json is not this agent's");
  }
  if (input.packageVersion !== null && manifest.version !== input.packageVersion) {
    return refuse(`it is not the version this run pins (${input.packageVersion})`);
  }
  if (input.runId === undefined) return refuse("the write names no run to check it against");
  const s = postgresSchema.replaceAll('"', '""');
  const bound = await pool().query(
    `SELECT policy->>'sourceSha256' AS flow_sha256 FROM "${s}"."agent_run_outward_action_policies" WHERE run_id = $1 AND org_id = $2 LIMIT 1`,
    [input.runId, input.orgId],
  );
  const dispatched = (bound.rows[0] as { flow_sha256?: string | null } | undefined)?.flow_sha256;
  if (dispatched !== createHash("sha256").update(flow).digest("hex")) {
    return refuse("its flow is not the one this run was started with");
  }
  return { ok: true, manifest, payload };
}

/** @visibleForTesting */
export function __resetRunPackageBindingsCacheForTests(): void {
  pinnedBindingsCache.clear();
}

/**
 * cinatra#1893 (epic #1883 A5): the run-derivation context the post-terminal
 * unbound-output job needs — the run agent's validated typed `produces` refs and
 * whether the package declared ANY artifact binding. Reuses the cached binding
 * loader (a pinned re-load is a cache hit). `packageName===null` (a template with
 * no package) yields an empty-produces / no-binding context, which the job
 * settles as `no_produces`.
 */
export async function loadRunDerivationContext(input: {
  templateId: string;
  packageVersion: string | null;
  /** cinatra#5629: the run, so its stored dispatch fact can answer for its
   *  bindings when it pins no package version. Omitted: read as before. */
  run?: { runId: string; orgId: string };
}): Promise<{
  producesRefs: SemanticArtifactProducesRef[];
  hasBindings: boolean;
  /** The package's collected bindings (cinatra#3030). The FILE-sourced ones are
   *  resolved by the pickup, which is the only process that can see the run
   *  folder; the caller filters. Additive — every earlier caller reads the two
   *  fields above and is untouched. */
  bindings: CollectedArtifactBinding[];
  /**
   * cinatra#5629 — set (true) only for a run that pins no package version and
   * binds nothing by its stored dispatch fact, when the registry DEFINITIVELY
   * cannot answer for the package's `produces`: this instance has no registry
   * identity, or the package is confirmed absent from the registry. The default
   * road then writes nothing for the run (see `runDefaultRoadPickup`). Absent on
   * every other answer.
   */
  declarationUnknown?: true;
}> {
  // cinatra#3208, applied here in the cinatra#3030 convergence round: when the
  // template version this run is pinned to persisted the declaration its own
  // compile found, THAT is the declaration the run executed and the one the
  // file pickup resolves against — the registry is not read at all. Reading the
  // registry instead would let a drifted (or unreachable) copy decide which
  // files this run promised, which is exactly the two-authorities defect #3208
  // removed from the materializer.
  const { packageName, executedDeclaration, runBindsNothing } =
    await resolveTemplatePackageAndBindingsFlag(input.templateId, input.packageVersion, input.run);
  if (packageName === null) return { producesRefs: [], hasBindings: false, bindings: [] };
  if (executedDeclaration !== null) {
    return {
      producesRefs: executedDeclaration.producesRefs,
      hasBindings: executedDeclaration.bindings.length > 0,
      bindings: executedDeclaration.bindings,
    };
  }
  if (runBindsNothing) {
    // cinatra#5629 — the run's stored dispatch fact: the source it executed
    // binds no output (and so no file) to an artifact, so the bindings are known
    // without the registry. The package's `produces` is NOT part of that fact,
    // and it decides the default road's write target (the agent's one declared
    // kind before the form's base). It is read from the registry as before, so a
    // target is never chosen without the registry's answer: an answer is used as
    // before, a transient failure stops the road as before, and a DEFINITIVE "no
    // answer" (no registry identity on this instance, or a package the registry
    // confirms it does not hold) makes the road write nothing for this run.
    try {
      const { producesRefs } = await loadRunPackageBindings({ packageName, packageVersion: null });
      return { producesRefs, hasBindings: false, bindings: [] };
    } catch (err) {
      if (
        (err as { code?: unknown } | null)?.code === "INSTANCE_NAMESPACE_NOT_CONFIGURED" ||
        (await classifyBindingResolutionFailure(err, packageName)) === "package-not-found"
      ) {
        return { producesRefs: [], hasBindings: false, bindings: [], declarationUnknown: true };
      }
      throw err;
    }
  }
  const loaded = await loadRunPackageBindings({
    packageName,
    packageVersion: input.packageVersion,
  });
  return {
    producesRefs: loaded.producesRefs,
    hasBindings: loaded.bindings.length > 0,
    bindings: loaded.bindings,
  };
}

/**
 * cinatra#3035: the image road's write facts from ONE reading of the run's
 * package — the typed produces refs and whether an executed marked gate reviews
 * the write `nodeId` makes. An unpinned run (a dist-tag that can move) reads the
 * registry once here and takes both answers from that one result. A pinned run
 * whose template persisted its executed declaration takes the produces refs from
 * it (as `loadRunDerivationContext` does) and the review answer from the
 * registry copy of that SAME immutable version; that read failing leaves the
 * write with the core default review rather than refusing it.
 *
 * cinatra#5559: an uploaded agent's picture is decided as its text write is
 * (`authorizeToolMaterializeWrite`): both answers come from its installed copy,
 * and `refused` says why that copy does not allow the write.
 */
export async function loadRunImageWriteFacts(input: {
  runId: string;
  orgId: string;
  templateId: string;
  packageVersion: string | null;
  nodeId: string;
  extension: string;
  objectTypeId?: string;
}): Promise<{ producesRefs: SemanticArtifactProducesRef[]; reviewed: boolean; refused?: string }> {
  const { packageName, executedDeclaration } = await resolveTemplatePackageAndBindingsFlag(
    input.templateId,
    input.packageVersion,
  );
  if (packageName === null) return { producesRefs: [], reviewed: false };
  const uploaded = await readUploadedAgentPackage({ ...input, packageName });
  if (uploaded?.ok === false) return { producesRefs: [], reviewed: false, refused: uploaded.error };
  if (uploaded) {
    const { producesRefs, reviewedWriteNodeIds } = await readPackageBindings(uploaded.manifest, uploaded.payload);
    const undeclaredType = undeclaredTypeRefusal(packageName, producesRefs, input);
    return {
      producesRefs,
      reviewed: reviewedWriteNodeIds.has(input.nodeId),
      ...(undeclaredType !== null ? { refused: undeclaredType } : {}),
    };
  }
  if (executedDeclaration !== null) {
    let reviewed = false;
    try {
      reviewed = (
        await loadRunPackageBindings({ packageName, packageVersion: input.packageVersion })
      ).reviewedWriteNodeIds.has(input.nodeId);
    } catch {
      reviewed = false;
    }
    return { producesRefs: executedDeclaration.producesRefs, reviewed };
  }
  const loaded = await loadRunPackageBindings({
    packageName,
    packageVersion: input.packageVersion,
  });
  return {
    producesRefs: loaded.producesRefs,
    reviewed: loaded.reviewedWriteNodeIds.has(input.nodeId),
  };
}

async function resolveTemplatePackageName(
  templateId: string,
): Promise<string | null> {
  ensurePostgresSchema();
  const s = postgresSchema.replaceAll('"', '""');
  const res = await pool().query(
    `SELECT package_name FROM "${s}"."agent_templates" WHERE id = $1 LIMIT 1`,
    [templateId],
  );
  const row = res.rows[0] as { package_name?: string | null } | undefined;
  return typeof row?.package_name === "string" && row.package_name.length > 0
    ? row.package_name
    : null;
}

/**
 * cinatra#2498 — the run-completion terminal edge's read of the
 * locally-persisted binding-presence authority
 * (`agent_templates.has_artifact_bindings`), alongside the package name a
 * registry read still needs when that authority does not rule the registry
 * out. Kept separate from `resolveTemplatePackageName` (used by
 * `loadRunDerivationContext` and `materializeToolArtifact`, neither of which
 * benefits from the flag: the derivation job's own settlement already treats
 * "no binding" as a legitimate outcome, and the mid-flow tool call always
 * needs live produces data regardless) so this materializer's own terminal
 * gate stays the only caller that special-cases `false`.
 *
 * VERSION-PINNED, not template-scoped (codex round-1 finding). `agent_templates`
 * is a MUTABLE row a reinstall/recompile overwrites in place, but a run is
 * PINNED to the `packageVersion` it was created against. Trusting the
 * template's CURRENT `has_artifact_bindings` unconditionally would let an
 * in-flight run silently under-materialize the moment a concurrent reinstall
 * moves the template on to a different version: v1 declares a binding
 * (`true`), a run starts pinned to v1, a reinstall to v2 (no binding) flips
 * the row to `false` before the v1 run completes, and the v1 run would wrongly
 * skip a binding it still owes. So the flag is trusted ONLY when the row's
 * CURRENT `package_version` still equals `forPackageVersion` — otherwise the
 * template has moved on since the run started and the flag describes a
 * different version, so this returns `null` (unknown) and the caller falls
 * through to the registry, exactly as it did before this column existed. An
 * unpinned run (`forPackageVersion === null`, the floating dist-tag case)
 * always falls through too — mirrors `loadRunPackageBindings`'s own "never
 * cache an unpinned lookup" rule (the floating tag can move, so nothing
 * associated with "the template's current row" is safe to trust for it).
 */
async function resolveTemplatePackageAndBindingsFlag(
  templateId: string,
  forPackageVersion: string | null,
  run?: { runId: string; orgId: string },
): Promise<{
  packageName: string | null;
  hasArtifactBindings: boolean | null;
  executedDeclaration: PersistedArtifactBindingDeclaration | null;
  /**
   * cinatra#5629 — true ONLY for a run that pins no package version, when the
   * caller named the run and that run's own dispatch stored that the source it
   * executed binds no output to an artifact (`readRunBoundArtifactBindings`
   * answered exactly `false`). Both terminal roads — the binding materializer and
   * the default road's derivation context — read it, so they answer from the one
   * stored fact. A pinned run never reads it: the version pin above decides.
   */
  runBindsNothing: boolean;
}> {
  ensurePostgresSchema();
  const s = postgresSchema.replaceAll('"', '""');
  const res = await pool().query(
    `SELECT package_name, package_version, has_artifact_bindings, artifact_bindings FROM "${s}"."agent_templates" WHERE id = $1 LIMIT 1`,
    [templateId],
  );
  const row = res.rows[0] as
    | {
        package_name?: string | null;
        package_version?: string | null;
        has_artifact_bindings?: boolean | null;
        artifact_bindings?: string | null;
      }
    | undefined;
  const versionPinMatches =
    forPackageVersion !== null &&
    typeof row?.package_version === "string" &&
    row.package_version === forPackageVersion;
  // cinatra#5629 / cinatra#5630 — what the run's OWN dispatch bound, read only
  // for a run that pins no package version (a pinned run is decided by the pin).
  const runBound =
    forPackageVersion === null &&
    run !== undefined &&
    typeof row?.package_name === "string" &&
    row.package_name.length > 0
      ? await readRunBoundArtifactBindings(run.runId, run.orgId)
      : null;
  return {
    packageName:
      typeof row?.package_name === "string" && row.package_name.length > 0
        ? row.package_name
        : null,
    hasArtifactBindings:
      versionPinMatches && typeof row?.has_artifact_bindings === "boolean"
        ? row.has_artifact_bindings
        : null,
    // cinatra#3208 — the declaration the run ACTUALLY executed, read back from
    // the immutable template-version snapshot it is bound to. Guarded by the
    // SAME version pin as the presence flag and for the same reason: a template
    // row is mutable and a concurrent reinstall can move it to another version
    // while this run is still in flight, so a declaration that no longer
    // describes this run's pin is treated as unknown (null), never as the
    // executed one. `parseArtifactBindingDeclaration` is fail-closed: anything
    // that is not a well-formed declaration of the current grammar also reads
    // as unknown, and the caller keeps the pre-#3208 registry read.
    //
    // cinatra#5630 — an unpinned run takes instead the declaration its own
    // dispatch bound: the compile of the source the runtime mounted for this
    // run, checked against the manifest mounted with it. It describes the graph
    // this run executed, so it needs no version pin, and it answers without the
    // registry (which holds no uploaded, never-published package). None bound
    // (an older loader, a manifest that does not name the package): null, and
    // the callers read as before.
    executedDeclaration: versionPinMatches
      ? parseArtifactBindingDeclaration(row?.artifact_bindings ?? null)
      : (runBound?.declaration ?? null),
    runBindsNothing: runBound?.presence === false,
  };
}

/**
 * cinatra#5629 — the binding presence the run's OWN dispatch bound. At first
 * dispatch the installer's compile is applied to the source the loader mounted
 * for this run, and whether that source binds an end output to an artifact is
 * stored beside the pause steps, in the run's one binding row (written once; a
 * retry may only re-bind the same source — packages/agents agent-run-serde.ts
 * `bindRunStepToolPolicy`, key `pauseSteps`). That record describes the graph
 * this run executed, whatever happened to the template row since, so it needs no
 * version pin. `null` (unknown) for no row, a row bound before the presence was
 * recorded, or anything that is not exactly a boolean.
 */
async function readRunBoundArtifactBindings(
  runId: string,
  orgId: string,
): Promise<{
  presence: boolean | null;
  /** cinatra#5630: the full declaration bound beside the presence, or null. */
  declaration: PersistedArtifactBindingDeclaration | null;
}> {
  ensurePostgresSchema();
  const s = postgresSchema.replaceAll('"', '""');
  const res = await pool().query(
    `SELECT policy FROM "${s}"."agent_run_outward_action_policies" WHERE run_id = $1 AND org_id = $2 LIMIT 1`,
    [runId, orgId],
  );
  const unknown = { presence: null, declaration: null };
  const policy = (res.rows[0] as { policy?: unknown } | undefined)?.policy;
  if (!policy || typeof policy !== "object") return unknown;
  const record = (policy as Record<string, unknown>).pauseSteps;
  if (!record || typeof record !== "object") return unknown;
  const { version, hasArtifactBindings, artifactBindings } = record as Record<string, unknown>;
  if (version !== 1) return unknown;
  return {
    presence: typeof hasArtifactBindings === "boolean" ? hasArtifactBindings : null,
    declaration:
      typeof artifactBindings === "string"
        ? parseArtifactBindingDeclaration(artifactBindings)
        : null,
  };
}

// ---------------------------------------------------------------------------
// Write-time scope-derived ownership (#1885 C1 / D10).
//
// The run-completion materializer previously stamped EVERY output
// organization-wide (`ownerLevel: "organization"`), so an agent's outputs were
// visible far wider than the agent's own anchored reach. Now the row ownership
// is derived from the run's LOCKED template anchor + org + (optional) project
// launch, through the single shared derivation (`deriveScopeOwnership`) — the
// sibling projection of the OBO ceiling chain. A run is by definition an
// agent_run delegation, so this seam always derives from the anchor (no
// delegation gate is needed here — unlike objects_save, which serves chat +
// human callers too).
// ---------------------------------------------------------------------------
export async function resolveRunScopeOwnership(input: {
  templateId: string;
  runId: string;
  orgId: string;
}): Promise<ScopeDerivedOwnership> {
  ensurePostgresSchema();
  const s = postgresSchema.replaceAll('"', '""');
  const [tmplRes, runRes] = await Promise.all([
    pool().query(
      `SELECT owner_level, owner_id FROM "${s}"."agent_templates" WHERE id = $1 LIMIT 1`,
      [input.templateId],
    ),
    pool().query(
      `SELECT project_id FROM "${s}"."agent_runs" WHERE id = $1 LIMIT 1`,
      [input.runId],
    ),
  ]);
  const tmpl = tmplRes.rows[0] as
    | { owner_level?: string | null; owner_id?: string | null }
    | undefined;
  const run = runRes.rows[0] as { project_id?: string | null } | undefined;
  const derived = deriveScopeOwnership({
    ownerLevel: tmpl?.owner_level ?? null,
    ownerId: tmpl?.owner_id ?? null,
    orgId: input.orgId,
    projectId: run?.project_id ?? null,
  });
  // A corrupt partial anchor (known non-org owner tier with a missing id) fails
  // closed at ceiling derivation and never reaches a successful terminal run,
  // so `derived` is non-null here; the org-owned fallback preserves the
  // never-throw materializer contract if a raw-SQL fixture violates that.
  return (
    derived ?? {
      ownerLevel: "organization",
      ownerId: input.orgId,
      visibility: "organization",
      projectId: null,
    }
  );
}

async function* asUtf8Stream(s: string): AsyncIterable<Uint8Array> {
  yield new TextEncoder().encode(s);
}

/**
 * cinatra#4762 — THE ONE RESULT of a write that hands back a finalized revision it did not write (a ledger hit, the
 * winner of a concurrent drive, a fan-out message's own or bound mid-run body). Every such return goes through here,
 * so none can skip the restamp: the revision's existing event records the attempt this write runs in
 * (materialization-ledger restampReusedRevision), and an approval of these bytes counts for it.
 */
async function reusedArtifact(
  run: { runId: string; orgId: string },
  filed: { artifactId: string; representationRevisionId: string },
): Promise<{ ok: true; artifactId: string; representationRevisionId: string; deduped: true }> {
  await restampReusedRevision({
    runId: run.runId,
    orgId: run.orgId,
    artifactId: filed.artifactId,
    representationRevisionId: filed.representationRevisionId,
  });
  return { ok: true, artifactId: filed.artifactId, representationRevisionId: filed.representationRevisionId, deduped: true };
}

/**
 * Shared write core for both materialization paths (cinatra#923 EndNode
 * bindings, cinatra#925 `artifact_materialize` tool): registry/accepts/
 * write-gate validation on an ALREADY-RESOLVED {extension, title, mime,
 * content}, then sha256 → ledger claim → write-through with the tx-composed
 * finalize → concurrent-loser recovery. Throws only on infra failure (both
 * callers wrap); every validation failure is a returned error string.
 */
export async function writeClaimedArtifact(input: {
  runId: string;
  orgId: string;
  createdBy: string | null;
  /** Ledger identity: the EndNode output name (bindings), the node id (tool), or
   *  the reserved `derived_output` sentinel (cinatra#1893 unbound-output job). */
  outputId: string;
  /** The calling node id, or null on the `derived_output` / `default_road`
   *  paths (no node). */
  nodeId: string | null;
  path:
    | "end_node_binding"
    | "materialize_tool"
    | "derived_output"
    | "default_road"
    | "email_fanout";
  /** The detection ladder's recorded verdict (cinatra#3029, the `default_road`
   *  path only) — journalled on the ledger row this write claims, so the
   *  DECIDING RUNG of every default-road artifact is auditable. */
  detection?: MaterializationDetection | null;
  /** cinatra#4264: the runtime's signed step of the call (the tool path only);
   *  recorded on the ledger row only when it equals `nodeId`. */
  verifiedStepId?: string;
  extension: string;
  title: string;
  mime: string;
  content: string;
  /** Scope-derived row ownership (#1885 C1 / D10) — replaces the hard-coded
   *  organization ownership; derived from the run's LOCKED template anchor. */
  ownership: ScopeDerivedOwnership;
  /** The declared object type + its accepted representation forms, ALREADY
   *  resolved by `resolveBoundArtifactTarget` (cinatra#1454) — replaces the
   *  retired `${extension}:artifact` umbrella lookup (#1824). */
  resolvedTarget: { objectTypeId: string; acceptedFileMimeTypes: string[] };
  /** Per-path wording for the accepts-mismatch error message. */
  mimeDescription: string;
  /** OPTIONAL physical origin of the revision (cinatra#3089). Absent ⇒
   *  `agent_generated`, every pre-existing caller's origin; the email fan-out
   *  passes `live_generator`, the origin the same-artifact revision already
   *  carries. The creation path's produced event is emitted under it. */
  originKind?: "agent_generated" | "live_generator";
  /** OPTIONAL typed data for the object's own declared fields (cinatra#3089),
   *  passed to the creation path's `typedData`; absent for every other caller. */
  typedData?: Record<string, unknown>;
  /** OPTIONAL extra Tx2 queries composed into the SAME transaction as the
   *  artifact write + the ledger finalize (cinatra#1893). The derived_output
   *  path passes its token-guarded outbox `done`-settle here so the settle and
   *  the artifact commit atomically — a stale lease aborts the whole write. Runs
   *  ONLY on a fresh create (not on a dedupe short-circuit, where no Tx2 runs).
   *  Other callers omit it (behaviour unchanged). */
  extraTx2Queries?: (ids: {
    artifactId: string;
    representationRevisionId: string;
  }) => Array<{ text: string; values: unknown[] }>;
  /** cinatra#5983: the write lands only while this guard holds. It is checked, and its lock held, before anything is
   *  stored (holdArtifactWriteGuard), and checked again in the artifact's own transaction; a failed guard throws and
   *  leaves nothing stored. */
  writeGuard?: ArtifactWriteGuard;
}): Promise<
  | {
      ok: true;
      artifactId: string;
      representationRevisionId: string;
      deduped: boolean;
    }
  | { ok: false; error: string }
> {
  const acceptedMimes = input.resolvedTarget.acceptedFileMimeTypes;
  if (!acceptedMimes.includes(input.mime)) {
    return {
      ok: false,
      error:
        `object type "${input.resolvedTarget.objectTypeId}" (extension "${input.extension}") accepts ` +
        `[${acceptedMimes.join(", ")}]; ${input.mimeDescription} "${input.mime}"`,
    };
  }
  if (!(await isArtifactExtensionWriteAllowed(input.extension, input.orgId))) {
    return {
      ok: false,
      error: `artifact extension "${input.extension}" is not write-allowed for this org (archived/ungoverned-denied install state)`,
    };
  }

  const written = input.writeGuard
    ? await holdArtifactWriteGuard(input.writeGuard, () => claimAndCreateArtifact(input))
    : await claimAndCreateArtifact(input);
  // A refusal or a reused revision wrote nothing new to match.
  if (!written.ok || written.deduped) return written;

  // cinatra#1891 scope 7: enqueue the MEANING-matcher after agent-emit
  // materialization. The create above set `skipFallbackClassification: true` so
  // the matcher did NOT race the producer assertion — that assertion is now
  // committed (atomic in the create's Tx2), so we enqueue EXPLICITLY here,
  // post-commit. The matcher layers a meaning DRAFT on top of the producer's
  // structural type (a suggestion chip below the producer's classic assertion,
  // or an auto-surface if it out-confidences at/above threshold on a DIFFERENT
  // meaning extension). Best-effort — never fails the materialized write.
  const { enqueueArtifactMatchRun } = await import("./matcher-enqueue");
  await enqueueArtifactMatchRun({
    orgId: input.orgId,
    artifactId: written.artifactId,
    representationRevisionId: written.representationRevisionId,
    createdByRunId: input.runId,
  });

  return written;
}

/** The storing half of `writeClaimedArtifact`: the ledger claim, the artifact and its finalize. */
async function claimAndCreateArtifact(
  input: Parameters<typeof writeClaimedArtifact>[0],
): Promise<Awaited<ReturnType<typeof writeClaimedArtifact>>> {
  // ------------------------------------------------------------------
  // Ledger claim → write-through (finalize atomic with the write).
  // ------------------------------------------------------------------
  const contentHash = createHash("sha256").update(input.content, "utf8").digest("hex");
  const claim = await claimMaterialization({
    orgId: input.orgId,
    runId: input.runId,
    outputId: input.outputId,
    nodeId: input.nodeId,
    path: input.path,
    extension: input.extension,
    contentHash,
    detection: input.detection ?? null,
    ...(input.verifiedStepId !== undefined ? { verifiedStepId: input.verifiedStepId } : {}),
  });
  // cinatra#1893 Q3: the 4-part unique key (run, output_id, extension,
  // content_hash) excludes `path`. A same-key row whose `path` DIFFERS from this
  // write's path is a FOREIGN row (a different materialization intent that
  // aliased the key) — reusing/aliasing it could hand back or finalize a
  // different-typed artifact. Fail closed rather than alias. This covers BOTH a
  // finalized hit AND a re-used unfinalized claim (a fresh insert carries no
  // path — always this write's own — so the guard skips it). The reserved
  // `derived_output` sentinel output id makes a real collision practically
  // unreachable; this is the belt-and-suspenders codex asked for.
  if (claim.path !== undefined && claim.path !== input.path) {
    return {
      ok: false,
      error:
        `materialization ledger identity collided with a different path ` +
        `("${claim.path}" vs "${input.path}") for run ${input.runId} ` +
        `output "${input.outputId}" extension "${input.extension}" — refusing to alias`,
    };
  }
  if (claim.kind === "finalized") {
    // cinatra#4762: a retry of identical bytes writes nothing.
    return reusedArtifact(input, claim);
  }

  let created: { artifactId: string; representationRevisionId: string };
  try {
    created = await createSemanticArtifact({
      orgId: input.orgId,
      // The EXACT declared object type resolved from the binding/produces
      // discriminator (cinatra#1454) — no longer discarded (epic #1785 wave A3).
      objectType: input.resolvedTarget.objectTypeId,
      // The resolved accepts so the writer enforces the MIME even for a
      // claim-backed host type that carries no `isArtifact.accepts` on its def.
      expectedAcceptMimes: input.resolvedTarget.acceptedFileMimeTypes,
      createdBy: input.createdBy,
      // Scope-derived ownership (#1885 C1 / D10) — the run's anchor tuple,
      // no longer hard-coded organization-wide.
      ownerLevel: input.ownership.ownerLevel,
      ownerId: input.ownership.ownerId,
      visibility: input.ownership.visibility,
      title: input.title,
      declaredMime: input.mime,
      originKind: input.originKind ?? "agent_generated",
      ...(input.typedData ? { typedData: input.typedData } : {}),
      stream: asUtf8Stream(input.content),
      // Server-side provenance: the actually-executing run id. The
      // existing cross-org validation inside the creation path yields
      // validatedRunId:null on any mismatch — never a caller-smuggled id.
      createdByRunId: input.runId,
      // The producer assertion is the deterministic classification;
      // scoped to THIS extension (multi-produce agents must not stamp
      // every declared type onto every output).
      producerAssertionExtension: input.extension,
      skipFallbackClassification: true,
      additionalTx2Queries: (ids) => [
        buildFinalizeMaterializationQuery({
          ledgerId: claim.ledgerId,
          orgId: input.orgId,
          artifactId: ids.artifactId,
          representationRevisionId: ids.representationRevisionId,
        }),
        // cinatra#1893: the derived_output path's token-guarded outbox settle,
        // committed atomically with the artifact + finalize (a stale lease aborts
        // the whole Tx). Empty for every other caller.
        ...(input.extraTx2Queries?.(ids) ?? []),
        // cinatra#5983: the guard once more, in the transaction that commits the artifact.
        ...(input.writeGuard ? [input.writeGuard] : []),
      ],
    });
  } catch (err) {
    // Concurrent-double-drive loser (codex round 0): a parallel drive
    // finalized this claim first; OUR Tx2 (artifact included) rolled
    // back atomically. Recover the winner's refs — the output IS
    // materialized, exactly once.
    if (isMaterializationFinalizeConflict(err)) {
      const winner = await readFinalizedMaterialization({
        orgId: input.orgId,
        ledgerId: claim.ledgerId,
      });
      if (winner) {
        // cinatra#4762: the winner's revision is this write's.
        return reusedArtifact(input, winner);
      }
    }
    throw err;
  }

  return {
    ok: true,
    artifactId: created.artifactId,
    representationRevisionId: created.representationRevisionId,
    deduped: false,
  };
}

/**
 * Materialize every declared artifact binding of a terminally-successful
 * run. Never throws; returns one outcome per binding (plus one synthetic
 * failed outcome per binding-collection error). Empty array when the run's
 * package declares no bindings.
 *
 * cinatra#3208 — FIRST this function reads the executed declaration persisted
 * on the run's pinned template version and, when it resolves, materializes
 * against THAT and never touches the registry. Everything below describes the
 * fallback the unknown case still takes.
 *
 * cinatra#2498 — the registry read below (`loadRunPackageBindings`) is the
 * ONLY way a registry outage can reach this function; its wholesale-failure
 * catch turns that outage into a synthetic `(binding-resolution)` failure
 * that fails the run (materialization-honesty gate, cinatra#2486). Before
 * that read, this function first consults the locally-persisted
 * `agent_templates.has_artifact_bindings` authority (compiled at
 * install/recompile time — see oas-compiler.ts step 10b). When it is
 * PROVABLY `false`, the run owes no artifact regardless of registry
 * reachability, so the function returns `[]` WITHOUT ever calling the
 * registry — a registry outage can no longer fail a binding-less run. `true`
 * and `null` (unknown — a legacy row with no backfill, cinatra#2498
 * acceptance item 3) both cannot be locally proven safe and fall through to
 * the registry read, preserving the exact pre-#2498 fail-closed behavior. The
 * flag is trusted ONLY when it still describes THIS run's pinned
 * `packageVersion` (`resolveTemplatePackageAndBindingsFlag`'s version-pin
 * guard) — a template row is mutable and a concurrent reinstall can move it
 * to a different version while this run is still in flight, so a flag that no
 * longer matches the pin is treated as unknown, never as a stale `false`.
 */
export async function materializeRunArtifacts(input: {
  runId: string;
  orgId: string;
  templateId: string;
  packageVersion: string | null;
  /** The run's runBy principal — persisted as the artifact's createdBy. */
  createdBy: string | null;
  /**
   * The run's structured declared output values — WayFlow's sentinel-surfaced
   * EndNode outputs, or (cinatra#2497, external-A2A) the merged artifact DATA
   * parts the proxy captured, which are the same channel by another name.
   * `null`: the run surfaced none.
   */
  endNodeOutputs: Record<string, unknown> | null;
  /** cinatra#5983: the guard of every artifact write of this pass (a sender's reply: a write lands only while the run
   *  still holds that sender's token, else nothing of it is stored; see writeClaimedArtifact). */
  writeGuard?: ArtifactWriteGuard;
}): Promise<RunArtifactMaterializationOutcome[]> {
  let bindings: CollectedArtifactBinding[];
  let producesRefs: SemanticArtifactProducesRef[] = [];
  const outcomes: RunArtifactMaterializationOutcome[] = [];
  // Hoisted so the catch below can run its name-level absence probe. `null` in
  // the catch means we never got as far as a registry read (the template read
  // itself failed) — evidence-free by construction.
  let resolvedPackageName: string | null = null;
  try {
    const { packageName, hasArtifactBindings, executedDeclaration, runBindsNothing } =
      await resolveTemplatePackageAndBindingsFlag(input.templateId, input.packageVersion, {
        runId: input.runId,
        orgId: input.orgId,
      });
    if (packageName === null) return [];
    // cinatra#3208 — THE AUTHORITY. When the template version this run is
    // pinned to persisted the declaration its own compile found, that IS the
    // declaration the run executed, and materialization resolves against it
    // without touching the package registry at all. Before #3208 this function
    // re-derived the bindings by re-reading the registry for the same
    // (packageName, packageVersion) pair; execution and materialization
    // therefore answered to two different authorities, and a registry copy that
    // had drifted from the copy the template was compiled from failed the run
    // on a binding it never declared, after all the model work was done.
    //
    // Chosen enforcement rule (issue acceptance item 4, first branch): the
    // registry read is REMOVED from every run that carries a persisted
    // declaration — no digest comparison is built, because with one authority
    // there is nothing left to compare. The registry read survives ONLY as the
    // fallback below for a row that predates the column, or whose compile could
    // not see its sibling manifest, where the declaration reads as unknown.
    //
    // The fail-closed posture is untouched: these bindings run through the SAME
    // loop, and a run that owed an artifact and produced none still returns an
    // `ok:false` outcome and still lands `failed` with the same sentence. Only
    // WHICH declaration is resolved changes.
    if (executedDeclaration !== null) {
      bindings = executedDeclaration.bindings;
      producesRefs = executedDeclaration.producesRefs;
      if (bindings.length === 0) return [];
      // Binding <-> `produces` parity was enforced at compile time against this
      // same manifest (the compile refuses to persist a declaration otherwise),
      // so it is not re-derived here — the persisted pair is parity-checked by
      // construction, which is precisely what the registry re-read could not
      // promise.
    } else if (hasArtifactBindings === false) {
      // Locally-provable "no bindings" (cinatra#2498) — skip the registry
      // entirely. Kept below the persisted declaration because a declaration
      // that resolved is strictly more specific than its presence flag.
      return [];
    } else if (runBindsNothing) {
      // cinatra#5629 — a run that pins no package version (the Run link) cannot
      // use the template's flag, but its own dispatch bound whether the source
      // it executed binds any output to an artifact. It binds none, so the run
      // owes none: no registry read (which fails for an uploaded, never
      // published package). `true` and unknown keep the registry read below.
      return [];
    } else {
      // The pre-#3208 fallback, byte for byte: a template row with no
      // persisted declaration (compiled before the column existed, or by a
      // compile without a readable sibling manifest) still re-derives its
      // bindings from the registry, and `hasArtifactBindings === null` still
      // cannot be locally proven safe, so #2497's wholesale classification and
      // #2486's fail-closed posture below are preserved exactly.
      //
      // The `resolvedPackageName` hoist is deliberately INSIDE this branch: the
      // two short-circuits above can never reach the catch's classifier because
      // neither performs a read that can fail, so no outage, 404 or probe is
      // even observable for them.
      resolvedPackageName = packageName;
      const loaded = await loadRunPackageBindings({
        packageName,
        packageVersion: input.packageVersion,
      });
      bindings = loaded.bindings;
      producesRefs = loaded.producesRefs;
      for (const error of loaded.errors) {
        outcomes.push({
          ok: false,
          outputId: "(binding-validation)",
          nodeId: null,
          extension: null,
          error,
        });
      }
    }
  } catch (err) {
    // Package/binding resolution failed wholesale (registry unreachable,
    // template gone). One synthetic failure outcome, carrying the POSITIVE
    // classification (cinatra#2497) callers need to tell "this package does not
    // exist" apart from "the registry did not answer".
    return [
      {
        ok: false,
        outputId: "(binding-resolution)",
        nodeId: null,
        extension: null,
        bindingResolution: await classifyBindingResolutionFailure(
          err,
          resolvedPackageName,
        ),
        error: `failed to load the run package's artifact bindings: ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
    ];
  }
  if (bindings.length === 0) return outcomes;

  // Warm the registry once so the declared-type resolution below sees every
  // installed type (the resolver reads `objectTypeRegistry.resolve`).
  registerAllObjectTypes();

  // Scope-derived ownership for every output of this run (#1885 C1 / D10) —
  // resolved once from the run's anchor, applied to each materialized row.
  const ownership = await resolveRunScopeOwnership({
    templateId: input.templateId,
    runId: input.runId,
    orgId: input.orgId,
  });

  for (const { nodeId, outputId, binding } of bindings) {
    // A FILE-SOURCED BINDING IS NOT THIS ROAD'S WORK (cinatra#3030, item 0.22).
    // Its content is a file in the run's outputs folder, which only the process
    // the folder lives with can see, so the PICKUP resolves it (the file half of
    // `default-road-pickup`). Skipping it here is deliberate and load-bearing:
    // failing it would make a declared file binding a broken promise under the
    // #2486 materialization-honesty gate and fail an otherwise-good run.
    if (binding.fileFrom !== undefined || binding.filePattern !== undefined) continue;
    const contentFrom = binding.contentFrom;
    if (contentFrom === undefined) {
      // Unreachable through the grammar (exactly one content source, and the
      // file sources left above). Refused rather than assumed.
      outcomes.push({
        ok: false,
        outputId,
        nodeId,
        extension: binding.extension,
        error: "the binding names no output content source",
      });
      continue;
    }
    const fail = (error: string): void => {
      outcomes.push({
        ok: false,
        outputId,
        nodeId,
        extension: binding.extension,
        error,
      });
    };
    try {
      // ------------------------------------------------------------------
      // Resolve content / title / mime from the sentinel-declared outputs.
      // ------------------------------------------------------------------
      const outputs = input.endNodeOutputs;
      if (outputs === null) {
        fail(
          "run surfaced no structured declared outputs (no WayFlow EndNode sentinel / no external-A2A data part) — cannot resolve the binding",
        );
        continue;
      }
      // ------------------------------------------------------------------
      // FAN-OUT (cinatra#3034, plan item 0.27): the bound output is a list and
      // each member becomes ITS OWN artifact. On the first-line road a member
      // is plain text, titled from its own first line behind the declared
      // prefix; on the member-field road (cinatra#3732) a member is an object,
      // filed unchanged as its own JSON body and titled from the field the
      // binding names. One ledger identity, one outcome and one row per member
      // — never a batch.
      // ------------------------------------------------------------------
      if (binding.fanOut !== undefined) {
        const fanMime = resolveBindingMime(binding, outputs);
        if (!fanMime.ok) {
          fail(fanMime.error);
          continue;
        }
        const members = outputs[contentFrom];
        if (!Array.isArray(members)) {
          fail(
            `fan-out output "${contentFrom}" did not resolve to an array` +
              (members === undefined || members === null
                ? " (output missing from the run's declared outputs)"
                : ` (got ${typeof members})`),
          );
          continue;
        }
        if (members.length === 0 && binding.fanOut.titleFrom === "member-field") {
          // An empty list is a normal result for a feed (cinatra#3732): the run
          // listed nothing new, so nothing is written and nothing fails.
          continue;
        }
        if (members.length === 0) {
          fail(
            `fan-out output "${contentFrom}" resolved to an empty array — ` +
              "the run declared a produced artifact per member and produced none",
          );
          continue;
        }
        if (members.length > MAX_FAN_OUT_MEMBERS) {
          fail(
            `fan-out output "${contentFrom}" carries ${members.length} members, ` +
              `over the ${MAX_FAN_OUT_MEMBERS}-member cap — the whole list is refused, never trimmed`,
          );
          continue;
        }
        let fanOutTotalBytes = 0;
        for (const candidate of members) {
          if (typeof candidate === "string") {
            fanOutTotalBytes += new TextEncoder().encode(candidate).byteLength;
          } else if (
            binding.fanOut.titleFrom === "member-field" &&
            isPlainObjectMember(candidate)
          ) {
            // The member-field road writes each object member serialized, so
            // the list cap counts those serialized bytes. A member that cannot
            // be serialized is never written: it fails alone in the member loop.
            try {
              fanOutTotalBytes += new TextEncoder().encode(JSON.stringify(candidate)).byteLength;
            } catch {
              // counted as nothing; readFanOutObjectMember fails this member alone
            }
          }
        }
        if (fanOutTotalBytes > MAX_FAN_OUT_TOTAL_BYTES) {
          fail(
            `fan-out output "${contentFrom}" carries ${fanOutTotalBytes} bytes across ` +
              `${members.length} members, over the ${MAX_FAN_OUT_TOTAL_BYTES}-byte list cap`,
          );
          continue;
        }
        const resolvedFan = await resolveBoundArtifactTarget({
          orgId: input.orgId,
          extension: binding.extension,
          bindingObjectTypeId: binding.objectTypeId,
          producesObjectTypeId:
            producesObjectTypeIdForExtension(producesRefs, binding.extension) ?? undefined,
        });
        if (!resolvedFan.ok) {
          fail(resolvedFan.error);
          continue;
        }
        for (let index = 0; index < members.length; index += 1) {
          const memberOutputId = `${outputId}[${index}]`;
          const failMember = (error: string): void => {
            outcomes.push({
              ok: false,
              outputId: memberOutputId,
              nodeId,
              extension: binding.extension,
              error,
            });
          };
          const member = members[index];
          let memberBody: string;
          let memberTitleText: string;
          if (binding.fanOut.titleFrom === "member-field") {
            const objectMember = readFanOutObjectMember(member, binding.fanOut.titleField);
            if (!objectMember.ok) {
              failMember(`member ${index} of "${contentFrom}": ${objectMember.error}`);
              continue;
            }
            memberBody = objectMember.body;
            memberTitleText = objectMember.title;
          } else {
            if (typeof member !== "string") {
              failMember(
                `member ${index} of "${contentFrom}" is not a plain string ` +
                  `(got ${Array.isArray(member) ? "array" : typeof member}) — a fanned-out list carries plain text`,
              );
              continue;
            }
            const memberTitle = readFanOutMemberTitle(member, binding.fanOut.titlePrefix);
            if (!memberTitle.ok) {
              failMember(`member ${index} of "${contentFrom}": ${memberTitle.error}`);
              continue;
            }
            memberBody = member;
            memberTitleText = memberTitle.title;
          }
          const memberBytes = new TextEncoder().encode(memberBody).byteLength;
          if (memberBytes > MAX_AUTHORED_CONTENT_BYTES) {
            failMember(
              `member ${index} of "${contentFrom}" (${memberBytes} bytes) exceeds the ${MAX_AUTHORED_CONTENT_BYTES}-byte cap`,
            );
            continue;
          }
          const memberResult = await writeClaimedArtifact({
            ...(input.writeGuard ? { writeGuard: input.writeGuard } : {}),
            runId: input.runId,
            orgId: input.orgId,
            createdBy: input.createdBy,
            outputId: memberOutputId,
            nodeId,
            path: "end_node_binding",
            extension: binding.extension,
            title: memberTitleText,
            mime: fanMime.mime,
            content: memberBody,
            ownership,
            resolvedTarget: resolvedFan.target,
            mimeDescription: "the binding resolved MIME",
          });
          if (!memberResult.ok) {
            failMember(memberResult.error);
            continue;
          }
          outcomes.push({
            ok: true,
            outputId: memberOutputId,
            nodeId,
            extension: binding.extension,
            artifactId: memberResult.artifactId,
            representationRevisionId: memberResult.representationRevisionId,
            deduped: memberResult.deduped,
          });
        }
        continue;
      }

      // The grammar (artifact-binding) guarantees titleFrom XOR fanOut, so a
      // binding that reaches here names a run-level title output.
      const titleFromOutput = binding.titleFrom as string;
      const titleRaw = outputs[titleFromOutput];
      if (typeof titleRaw !== "string" || titleRaw.trim().length === 0) {
        fail(
          `titleFrom output "${titleFromOutput}" did not resolve to a non-empty string`,
        );
        continue;
      }
      const title = titleRaw.trim();

      const scalarMime = resolveBindingMime(binding, outputs);
      if (!scalarMime.ok) {
        fail(scalarMime.error);
        continue;
      }
      const mime = scalarMime.mime;

      const contentRaw = outputs[contentFrom];
      let content: string;
      if (typeof contentRaw === "string") {
        content = contentRaw;
      } else if (
        contentRaw !== undefined &&
        contentRaw !== null &&
        mime === "application/json"
      ) {
        // Structured EndNode output bound as application/json — serialize
        // deterministically. Never applied to non-JSON MIMEs (no value
        // invention).
        content = JSON.stringify(contentRaw);
      } else {
        fail(
          `contentFrom output "${contentFrom}" did not resolve to a string` +
            (contentRaw === undefined || contentRaw === null
              ? " (output missing from the run's declared outputs)"
              : ` (got ${Array.isArray(contentRaw) ? "array" : typeof contentRaw}; structured values are only accepted for application/json bindings)`),
        );
        continue;
      }
      const contentBytes = new TextEncoder().encode(content).byteLength;
      if (contentBytes > MAX_AUTHORED_CONTENT_BYTES) {
        fail(
          `resolved content (${contentBytes} bytes) exceeds the ${MAX_AUTHORED_CONTENT_BYTES}-byte cap`,
        );
        continue;
      }

      // ------------------------------------------------------------------
      // Resolve the binding to its DECLARED object type (cinatra#1454) — the
      // umbrella `${extension}:artifact` (#1824) is retired. Eligibility is the
      // org-chain winner-arbitrated artifact-safe claim set ∩ registered host
      // type; a binding objectTypeId (or the typed produces entry) pins the
      // exact type, else the single-artifact-safe-type fallback.
      // ------------------------------------------------------------------
      const resolved = await resolveBoundArtifactTarget({
        orgId: input.orgId,
        extension: binding.extension,
        bindingObjectTypeId: binding.objectTypeId,
        producesObjectTypeId:
          producesObjectTypeIdForExtension(producesRefs, binding.extension) ?? undefined,
      });
      if (!resolved.ok) {
        fail(resolved.error);
        continue;
      }

      // ------------------------------------------------------------------
      // Accepts/write-gate validation + ledger claim → write-through (finalize
      // atomic with the write) — the shared core (writeClaimedArtifact, also
      // driving the #925 tool path).
      // ------------------------------------------------------------------
      const result = await writeClaimedArtifact({
        ...(input.writeGuard ? { writeGuard: input.writeGuard } : {}),
        runId: input.runId,
        orgId: input.orgId,
        createdBy: input.createdBy,
        outputId,
        nodeId,
        path: "end_node_binding",
        extension: binding.extension,
        title,
        mime,
        content,
        ownership,
        resolvedTarget: resolved.target,
        mimeDescription: "the binding resolved MIME",
      });
      if (!result.ok) {
        fail(result.error);
        continue;
      }
      outcomes.push({
        ok: true,
        outputId,
        nodeId,
        extension: binding.extension,
        artifactId: result.artifactId,
        representationRevisionId: result.representationRevisionId,
        deduped: result.deduped,
      });
    } catch (err) {
      fail(
        `materialization failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return outcomes;
}

// ---------------------------------------------------------------------------
// Deterministic `artifact_materialize` passthrough tool (cinatra#925).
// ---------------------------------------------------------------------------

export type ToolArtifactMaterialization =
  | {
      ok: true;
      artifactId: string;
      representationRevisionId: string;
      /** true when the idempotency ledger already held finalized refs. */
      deduped: boolean;
    }
  /** cinatra#4762: `reason` is set only for a write refused while a publishing call of the run is in flight
   *  (temporary: the same call is taken once that call has ended); every other refusal carries none. */
  | { ok: false; error: string; reason?: typeof PUBLISH_CALL_IN_FLIGHT_CODE };

/** cinatra#4762: the answer to a write the in-flight fence refused. */
const PUBLISH_CALL_IN_FLIGHT_REFUSAL = {
  ok: false,
  reason: PUBLISH_CALL_IN_FLIGHT_CODE,
  error: "a publishing call of this run is in flight; try again once it has ended",
} as const;

/**
 * Materialize ONE artifact for a mid-flow `artifact_materialize` passthrough
 * call (`src/app/api/agents/passthrough/route.ts`). Same write core and same
 * idempotency ledger as the run-completion path — `path:'materialize_tool'`,
 * ledger `output_id` = the calling node id, so a run retry re-hitting the
 * node with the same bytes returns the finalized refs instead of writing a
 * second artifact.
 *
 * FAIL-CLOSED produces parity at run time (defense-in-depth over the
 * compile-time collector): the extension must be declared in the run's
 * template package `cinatra.produces`; an empty/absent produces block
 * rejects. Never throws — every failure is a returned error the route
 * surfaces as an HTTP error to the calling node.
 */
/** The target `resolveBoundArtifactTarget` resolves — the authorization's
 *  answer to "which declared type do these bytes become". */
type ResolvedBoundTarget = Extract<
  Awaited<ReturnType<typeof resolveBoundArtifactTarget>>,
  { ok: true }
>["target"];

/**
 * THE `artifact_materialize` WRITE AUTHORIZATION (extracted in the cinatra#3030
 * convergence round so the APPEND path answers to it too).
 *
 * Everything a tool call must satisfy before any byte is staged: the extension
 * is one the run's package DECLARED it produces, the form is text-authorable,
 * the content is under the cap, and the call resolves to exactly one declared
 * object type. The create path ran these inline; the same-artifact revision
 * (item 0.30) reached the store without them, which made "which extension may
 * this run write" a question only the create path asked.
 *
 * WHERE THE DECLARATION IS READ (cinatra#5559). A published agent's is read from
 * the registry, an uploaded agent's from its installed copy
 * (`readUploadedAgentPackage`). Both go through the one reading of
 * `readPackageBindings`, so a write of an uploaded agent counts as reviewed by
 * exactly the rule that decides it for a published agent.
 */
export async function authorizeToolMaterializeWrite(input: {
  orgId: string;
  templateId: string;
  packageVersion: string | null;
  extension: string;
  objectTypeId?: string;
  mime: string;
  content: string;
  /** cinatra#3035: the writing node; absent (the append road) reads unreviewed. */
  nodeId?: string;
  /** cinatra#5559: the writing run. Absent, an uploaded agent's write is refused. */
  runId?: string;
}): Promise<
  | { ok: true; target: ResolvedBoundTarget; reviewed: boolean }
  | { ok: false; error: string }
> {
  const packageName = await resolveTemplatePackageName(input.templateId);
  if (packageName === null) {
    return {
      ok: false,
      error: `run template ${input.templateId} has no package name — cannot resolve cinatra.produces`,
    };
  }
  const uploaded = await readUploadedAgentPackage({
    packageName,
    packageVersion: input.packageVersion,
    orgId: input.orgId,
    runId: input.runId,
  });
  if (uploaded?.ok === false) return uploaded;
  const loaded = uploaded
    ? await readPackageBindings(uploaded.manifest, uploaded.payload)
    : await loadRunPackageBindings({ packageName, packageVersion: input.packageVersion });
  if (!loaded.produces.includes(input.extension)) {
    return {
      ok: false,
      error:
        `extension "${input.extension}" is not declared in ${packageName}'s ` +
        `cinatra.produces ([${loaded.produces.join(", ")}]) — declared ` +
        "production and materialization must agree",
    };
  }
  // The type itself, too, when the installed manifest pins one for this extension.
  const undeclaredType = uploaded ? undeclaredTypeRefusal(packageName, loaded.producesRefs, input) : null;
  if (undeclaredType !== null) return { ok: false, error: undeclaredType };
  // Beside the closed text set, a JSON document form (`application/<x>+json`)
  // is admitted here when the resolved type declares it, below (cinatra#6285).
  const closedTextForm = TEXT_AUTHORING_COMPATIBLE_MIMES.has(input.mime);
  if (!closedTextForm && !isJsonDocumentMime(input.mime)) {
    return {
      ok: false,
      error: `declaredMime "${input.mime}" is not text-authorable — artifact_materialize is v1-scoped to ${[...TEXT_AUTHORING_COMPATIBLE_MIMES].join(", ")}, and an application/<x>+json type the target declares`,
    };
  }
  const contentBytes = new TextEncoder().encode(input.content).byteLength;
  if (contentBytes > MAX_AUTHORED_CONTENT_BYTES) {
    return {
      ok: false,
      error: `content (${contentBytes} bytes) exceeds the ${MAX_AUTHORED_CONTENT_BYTES}-byte cap`,
    };
  }
  // Warm the registry so declared-type resolution sees every installed type.
  registerAllObjectTypes();
  const resolved = await resolveBoundArtifactTarget({
    orgId: input.orgId,
    extension: input.extension,
    bindingObjectTypeId: input.objectTypeId,
    producesObjectTypeId:
      producesObjectTypeIdForExtension(loaded.producesRefs, input.extension) ?? undefined,
  });
  if (!resolved.ok) return { ok: false, error: resolved.error };
  if (!closedTextForm) {
    if (!isDeclaredJsonAuthoringMime(input.mime, resolved.target.acceptedFileMimeTypes)) {
      return {
        ok: false,
        error:
          `declaredMime "${input.mime}" is not text-authorable — ${resolved.target.objectTypeId} ` +
          `does not declare it (accepts ${resolved.target.acceptedFileMimeTypes.join(", ") || "none"})`,
      };
    }
    const notJson = declaredJsonContentRefusal(input.mime, input.content);
    if (notJson !== null) return { ok: false, error: notJson };
  }
  return {
    ok: true,
    target: resolved.target,
    reviewed: input.nodeId !== undefined && loaded.reviewedWriteNodeIds.has(input.nodeId),
  };
}

export async function materializeToolArtifact(
  input: Parameters<typeof fileToolArtifact>[0] & {
    /** cinatra#5559: the readings the members of one list call share. */
    installedCopyReads?: Map<string, Promise<InstalledCopy | null>>;
  },
): Promise<ToolArtifactMaterialization> {
  const { installedCopyReads, ...filing } = input;
  return installedCopyReadsOfThisCall.run(installedCopyReads ?? new Map(), () => fileToolArtifact(filing));
}

async function fileToolArtifact(input: {
  runId: string;
  orgId: string;
  templateId: string;
  packageVersion: string | null;
  /** The run's runBy principal — persisted as the artifact's createdBy. */
  createdBy: string | null;
  /** The calling ApiNode's id — the ledger output identity. */
  nodeId: string;
  /** cinatra#5276: the ledger output identity of one member of a list-form
   *  call (`${nodeId}[${index}]`); absent, the identity is `nodeId`. */
  ledgerOutputId?: string;
  /** cinatra#3035: the runtime's signed step of the call, when it verified. The
   *  write reads reviewed only when it is the named node: a request's own
   *  node_id is never the review authority. */
  verifiedStepId?: string;
  extension: string;
  /** OPTIONAL declared-type discriminator (cinatra#1454) — the exact
   *  `@scope/pkg:local-id` the tool materializes into. */
  objectTypeId?: string;
  title: string;
  mime: string;
  content: string;
}): Promise<ToolArtifactMaterialization> {
  try {
    // The SHARED write authorization (produces, text-authorable form, the cap
    // and the declared target type) — the same one the append path takes.
    const title = input.title.trim();
    if (title.length === 0) {
      return { ok: false, error: "title must be a non-empty string" };
    }
    const authorized = await authorizeToolMaterializeWrite({
      orgId: input.orgId,
      templateId: input.templateId,
      packageVersion: input.packageVersion,
      extension: input.extension,
      objectTypeId: input.objectTypeId,
      mime: input.mime,
      content: input.content,
      runId: input.runId,
      // cinatra#3035: the review is read only for the verified calling step.
      ...(input.verifiedStepId !== undefined && input.verifiedStepId === input.nodeId
        ? { nodeId: input.nodeId }
        : {}),
    });
    if (!authorized.ok) return { ok: false, error: authorized.error };
    const resolved = authorized;

    // Scope-derived ownership (#1885 C1 / D10) — the run's anchor tuple.
    const ownership = await resolveRunScopeOwnership({
      templateId: input.templateId,
      runId: input.runId,
      orgId: input.orgId,
    });

    return await writeClaimedArtifact({
      runId: input.runId,
      orgId: input.orgId,
      createdBy: input.createdBy,
      outputId: input.ledgerOutputId ?? input.nodeId,
      nodeId: input.nodeId,
      path: "materialize_tool",
      // cinatra#4264: the filing step, recorded only when it is this node.
      ...(input.verifiedStepId !== undefined ? { verifiedStepId: input.verifiedStepId } : {}),
      extension: input.extension,
      title,
      mime: input.mime,
      content: input.content,
      ownership,
      resolvedTarget: resolved.target,
      mimeDescription: "the call declared MIME",
      // cinatra#3035: a mid-run write an executed marked gate reviews carries
      // the intermediate origin; that gate is the review of it.
      ...(resolved.reviewed ? { originKind: "live_generator" as const } : {}),
    });
  } catch (err) {
    if (isPublishCallInFlightAbort(err)) return PUBLISH_CALL_IN_FLIGHT_REFUSAL;
    return {
      ok: false,
      error: `materialization failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// The send fan-out's per-message body revision (cinatra#3089, lifecycle-d W1).
// ---------------------------------------------------------------------------

/**
 * Write ONE message body of a send as a markdown revision on the ledger: path
 * `email_fanout`, the ledger output identity = the message identity, the
 * content hash = the markdown's, origin `live_generator` (so the creation
 * path's produced event carries it). A retry hits the finalized claim and
 * returns its refs; a body the drafting step already filed mid-run in the same
 * run with the same bytes, not yet bound to another message, is bound to this
 * message and returned instead of writing a second one.
 *
 * The CALLER names the declared object type; the extension is the pack whose
 * claim wins that type for the organisation (a declaration, never a pack name
 * in this tree), and the type is then resolved exactly as the binding road
 * resolves one. The row ownership is derived from the run exactly as the
 * materializer derives it — from the run's template anchor, read off the run
 * itself (the fan-out carries no template id). Never throws: a refusal is a
 * returned error the send boundary makes a visible failure of the send.
 */
export async function materializeFanoutMessageRevision(input: {
  runId: string;
  orgId: string;
  createdBy: string | null;
  /** The declared object type the caller files the body under. */
  objectTypeId: string;
  /** The message identity — the ledger output id. */
  outputId: string;
  title: string;
  markdown: string;
  /** The type's own declared fields (`bodyMarkdown`, `subject`, …). */
  typedData: Record<string, unknown>;
}): Promise<ToolArtifactMaterialization> {
  try {
    ensurePostgresSchema();
    const s = postgresSchema.replaceAll('"', '""');
    const runRes = await pool().query(
      `SELECT template_id FROM "${s}"."agent_runs" WHERE id = $1 AND org_id = $2 LIMIT 1`,
      [input.runId, input.orgId],
    );
    const templateId = (runRes.rows[0] as { template_id?: string | null } | undefined)
      ?.template_id;
    if (typeof templateId !== "string" || templateId.length === 0) {
      return {
        ok: false,
        error: `run ${input.runId} is not an agent run of organization ${input.orgId} — the message body has no run to be filed under`,
      };
    }
    const ownership = await resolveRunScopeOwnership({
      templateId,
      runId: input.runId,
      orgId: input.orgId,
    });

    // The pack that declares the type: the organisation's winning claim over it.
    const [{ readArtifactTypeClaimsForOrg }, { resolveClaimWinner }] = await Promise.all([
      import("@/lib/objects/artifact-claim-store"),
      import("@cinatra-ai/objects/claims"),
    ]);
    const winner = resolveClaimWinner(readArtifactTypeClaimsForOrg(input.orgId), {
      orgId: input.orgId,
      objectTypeId: input.objectTypeId,
    });
    if (!winner) {
      return {
        ok: false,
        error: `no installed pack claims the object type "${input.objectTypeId}" for organization ${input.orgId}`,
      };
    }
    const extension = winner.extensionPackage;

    // Warm the registry so declared-type resolution sees every installed type.
    registerAllObjectTypes();
    const resolved = await resolveBoundArtifactTarget({
      orgId: input.orgId,
      extension,
      bindingObjectTypeId: input.objectTypeId,
    });
    if (!resolved.ok) return { ok: false, error: resolved.error };

    const contentHash = createHash("sha256").update(input.markdown, "utf8").digest("hex");
    const messageKey = { orgId: input.orgId, runId: input.runId, extension, contentHash };
    // A retried message keeps its own mapping before any mid-run lookup.
    const own = await findFinalizedFanoutMessageMaterialization({
      ...messageKey,
      outputId: input.outputId,
    });
    if (own) return await reusedArtifact(input, own);
    // A mid-run body not yet bound to another message is bound to this one.
    const prefiled = await findFinalizedMidRunMaterialization(messageKey);
    if (prefiled) {
      await recordFanoutReuseMaterialization({
        ...messageKey,
        outputId: input.outputId,
        ...prefiled,
      });
      return await reusedArtifact(input, prefiled);
    }

    return await writeClaimedArtifact({
      runId: input.runId,
      orgId: input.orgId,
      createdBy: input.createdBy,
      outputId: input.outputId,
      nodeId: null,
      path: "email_fanout",
      extension,
      title: input.title,
      mime: "text/markdown",
      content: input.markdown,
      ownership,
      resolvedTarget: resolved.target,
      mimeDescription: "the fan-out message body MIME",
      originKind: "live_generator",
      typedData: input.typedData,
    });
  } catch (err) {
    if (isPublishCallInFlightAbort(err)) return PUBLISH_CALL_IN_FLIGHT_REFUSAL;
    return {
      ok: false,
      error: `message body materialization failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * The stored text of one revision, read by its id AND its artifact in the
 * organisation (cinatra#3089): the same query as the pinned-text read
 * (`readWholePinnedArtifactText`), kept here so the bind adds no module to the
 * routes that reach this one. `null` when no such revision has stored bytes;
 * `truncated` when the text is over the authored-content cap.
 */
async function readStoredRevisionText(input: {
  orgId: string;
  artifactId: string;
  representationRevisionId: string;
}): Promise<{ text: string; truncated: boolean } | null> {
  const s = postgresSchema.replaceAll('"', '""');
  const res = await pool().query(
    `SELECT b.storage_key
FROM "${s}"."representation" rep
JOIN "${s}"."resource" r ON r.id = rep.resource_id AND r.org_id = rep.org_id
LEFT JOIN "${s}"."artifact_blobs" b
  ON b.id = r.metadata->>'blobId' AND b.org_id = r.org_id
WHERE rep.org_id = $1 AND rep.artifact_id = $2 AND rep.id = $3
LIMIT 1`,
    [input.orgId, input.artifactId, input.representationRevisionId],
  );
  const storageKey = (res.rows[0] as { storage_key?: string | null } | undefined)?.storage_key;
  if (!storageKey) return null;
  const { createLocalDiskBlobStore } = await import("./local-disk-blob-store");
  const handle = await createLocalDiskBlobStore().openByStorageKey({ orgId: input.orgId, storageKey: String(storageKey) });
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of handle.stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    bytes += buf.length;
    if (bytes > MAX_AUTHORED_CONTENT_BYTES) return { text: "", truncated: true };
    chunks.push(buf);
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated: false };
}

/**
 * Bind ONE message of a send to a body revision a person decided on, instead of
 * writing a new body (cinatra#3089). The send that mails a decided revision
 * files no body of its own: it records a finalized `email_fanout` ledger row
 * under the message identity, pointing at the decided artifact revision. The
 * run must be an agent run of the organisation, and the pack is the
 * organisation's winning claim over the declared type, as for a written body.
 * The bind writes the ledger row only, never the artifact.
 *
 *   - THE STORED REVISION. The revision is read by its id AND its artifact in
 *     the organisation (`readStoredRevisionText`, the pinned-text read's own
 *     query): a revision of another artifact or organisation, one with no
 *     stored bytes, or a text over the authored-content cap is refused. The caller's
 *     text must be that stored text byte for byte, so the text the send mails
 *     is the stored revision's; the row's content hash is the stored text's.
 *   - ONE BINDING PER MESSAGE. A message (organisation, run, output id) is bound
 *     to one revision whatever its text: the lookup takes no content hash, and
 *     a message bound to another artifact or revision is refused, never
 *     re-pointed. The lookup and the insert run in one transaction under an
 *     advisory transaction lock on the run and the output id, so of two
 *     concurrent binds of one message the second sees the first.
 *   - A retry of the same revision finds its row and returns it (`deduped`).
 *
 * Never throws: a refusal is a returned error.
 */
export async function bindFanoutMessageRevision(input: {
  runId: string;
  orgId: string;
  /** The declared object type of the decided body. */
  objectTypeId: string;
  /** The message identity — the ledger output id. */
  outputId: string;
  /** The text the send mails: it must be the decided revision's stored text. */
  markdown: string;
  artifactId: string;
  representationRevisionId: string;
}): Promise<ToolArtifactMaterialization> {
  const name = `revision ${input.representationRevisionId} of artifact ${input.artifactId}`;
  try {
    ensurePostgresSchema();
    const s = postgresSchema.replaceAll('"', '""');
    const runRes = await pool().query(
      `SELECT template_id FROM "${s}"."agent_runs" WHERE id = $1 AND org_id = $2 LIMIT 1`,
      [input.runId, input.orgId],
    );
    const templateId = (runRes.rows[0] as { template_id?: string | null } | undefined)
      ?.template_id;
    if (typeof templateId !== "string" || templateId.length === 0) {
      return {
        ok: false,
        error: `run ${input.runId} is not an agent run of organization ${input.orgId} — the message has no run to be bound under`,
      };
    }
    const [{ readArtifactTypeClaimsForOrg }, { resolveClaimWinner }] = await Promise.all([
      import("@/lib/objects/artifact-claim-store"),
      import("@cinatra-ai/objects/claims"),
    ]);
    const winner = resolveClaimWinner(readArtifactTypeClaimsForOrg(input.orgId), {
      orgId: input.orgId,
      objectTypeId: input.objectTypeId,
    });
    if (!winner) {
      return {
        ok: false,
        error: `no installed pack claims the object type "${input.objectTypeId}" for organization ${input.orgId}`,
      };
    }
    // The stored revision, by its id and its artifact in the organisation.
    let stored: string;
    try {
      const read = await readStoredRevisionText(input);
      if (read === null) {
        return { ok: false, error: `${name} is not a revision of that artifact in organization ${input.orgId}` };
      }
      if (read.truncated) {
        return { ok: false, error: `${name} cannot be read whole in organization ${input.orgId}` };
      }
      stored = read.text;
    } catch {
      return { ok: false, error: `${name} is not a revision of that artifact in organization ${input.orgId}` };
    }
    if (stored !== input.markdown) {
      return { ok: false, error: `the text given for message ${input.outputId} is not the stored text of ${name}` };
    }
    const contentHash = createHash("sha256").update(stored, "utf8").digest("hex");

    const { randomUUID } = await import("node:crypto");
    const client = await pool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `email-fanout-bind:${input.orgId}:${input.runId}:${input.outputId}`,
      ]);
      const existing = await client.query(
        `SELECT artifact_id, representation_revision_id FROM "${s}"."artifact_materializations"
          WHERE org_id = $1 AND run_id = $2 AND output_id = $3
            AND path = 'email_fanout' AND phase = 'finalized'`,
        [input.orgId, input.runId, input.outputId],
      );
      const rows = existing.rows as Array<{ artifact_id: string | null; representation_revision_id: string | null }>;
      const other = rows.find(
        (r) => r.artifact_id !== input.artifactId || r.representation_revision_id !== input.representationRevisionId,
      );
      if (other) {
        await client.query("ROLLBACK");
        return {
          ok: false,
          error: `message ${input.outputId} of run ${input.runId} is already bound to revision ${other.representation_revision_id} of artifact ${other.artifact_id}`,
        };
      }
      if (rows.length > 0) {
        await client.query("COMMIT");
        return { ok: true, artifactId: input.artifactId, representationRevisionId: input.representationRevisionId, deduped: true };
      }
      await client.query(
        `INSERT INTO "${s}"."artifact_materializations"
   (id, org_id, run_id, output_id, node_id, path, extension, content_hash,
    artifact_id, representation_revision_id, phase)
 VALUES ($1, $2, $3, $4, NULL, 'email_fanout', $5, $6, $7, $8, 'finalized')
 ON CONFLICT (run_id, output_id, extension, content_hash) DO NOTHING`,
        [
          randomUUID(),
          input.orgId,
          input.runId,
          input.outputId,
          winner.extensionPackage,
          contentHash,
          input.artifactId,
          input.representationRevisionId,
        ],
      );
      await client.query("COMMIT");
      return { ok: true, artifactId: input.artifactId, representationRevisionId: input.representationRevisionId, deduped: false };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    return {
      ok: false,
      error: `message body binding failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// The default road's PURE pickup (cinatra#3029) types its ownership seam on
// the same shape this module writes with.
export type { ScopeDerivedOwnership };
