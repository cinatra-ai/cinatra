import "server-only";

// ---------------------------------------------------------------------------
// Chat-driven authoring-skill invocation.
//
// Server-side authoring emission. The chat assistant follows the
// chat-create-artifact guidance (a reference of the `chat-assistant-core`
// router bundle), gathers user inputs, composes the
// artifact content as markdown text, and calls the server through
// the `artifact_authoring_emit` MCP primitive (or the
// `createArtifactFromAuthoring` server action). This module is the
// service-layer wrapper that both entry points call.
//
// **What this module is responsible for** (service layer, not app action):
//   1. Validate the extension exists + has a semantic manifest.
//   2. Validate the declared MIME is in `manifest.accepts.file.mimeTypes`.
//   3. Validate content size (cap 10MB to match upload route default).
//   4. Open a recursion-ledger step — refuse cycles + depth-cap exceedances.
//   5. Create the artifact via `createSemanticArtifact`
//      (`skipFallbackClassification: true`).
//   6. Assert the typed `semantic_assertion` with
//      `assertedBy: "authoring_skill"` — server-decided, not
//      input-controlled.
//   7. Mark the ledger step committed.
//
// **What this module DOES NOT do**:
//   - Invoke declared `agentDependencies`. The chat model is the one
//     that fires sub-agents through its own `agent_run` primitive,
//     subject to the recursion ledger. Server-side automatic fan-out
//     is a v2 follow-on.
// ---------------------------------------------------------------------------

import { objectTypeRegistry } from "@cinatra-ai/objects/registry";
import { getPooledDb } from "@/lib/db/pooled";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";
import type { ScopeDerivedOwnership } from "./run-artifact-materializer";
import { registerAllObjectTypes } from "@/lib/register-all-object-types";
import { createSemanticArtifact, type CreateSemanticArtifactResult } from "./artifact-creation";
import { assertSemanticType } from "./semantic-assertion-store";
// Rollback tombstone goes to the RETENTION layer directly: it is an internal
// compensating action on a row this same request just created (the actor was
// already authorized to create it), not an actor-initiated delete — routing
// it through the service's canonical `object.delete` gate (cinatra#1428)
// would let a member's failed authoring emit strand an org-owned orphan row.
import { tombstoneArtifact as retentionTombstone } from "./artifact-retention";
import {
  recordAuthoringInvocation,
  markAuthoringInvocationCommitted,
  markAuthoringInvocationAborted,
  type RecordAuthoringInvocationResult,
} from "./authoring-recursion-ledger";
import type { ActorContext } from "@/lib/authz/actor-context";
import { canAccessArtifactExtension } from "./artifact-extension-access";
import { artifactKindLabelFor } from "./artifact-kind-label";
import {
  declaredJsonContentRefusal,
  isDeclaredJsonAuthoringMime,
} from "./declared-json-authoring";
// WARN-phase cross-path dedupe (cinatra#923): the advisory ledger lookup +
// the best-effort llm_emit provenance row.
import { createHash } from "node:crypto";
import {
  findFinalizedDeclarativeMaterialization,
  recordLlmEmitMaterialization,
  restampReusedRevision,
} from "./materialization-ledger";

const ARTIFACT_TYPE_SUFFIX = ":artifact";

/** 10 MB hard cap on authored content size — matches the upload-route
 *  default (`@/lib/artifacts/upload` ~ 10MB). Authoring should never
 *  produce huge content; this guards a runaway-LLM scenario. Exported for
 *  the declarative run-completion materializer (cinatra#923), which
 *  enforces the SAME cap on binding-resolved content. */
export const MAX_AUTHORED_CONTENT_BYTES = 10 * 1024 * 1024;

/** Text-content authoring may ONLY emit text-shaped MIMEs. Binary
 *  types (image/png, application/pdf, etc.)
 *  cannot be authored as a UTF-8 string stream; the upload route is
 *  the right entry point for those. This set is intentionally
 *  narrower than `accepts.file.mimeTypes` may declare. Exported for the
 *  declarative materializer (cinatra#923); set equality with the grammar
 *  module's `ARTIFACT_BINDING_AUTHORABLE_MIMES` byte-mirror is pinned by
 *  test. Beside this closed set, a JSON document form the extension
 *  itself declares (`application/<x>+json`) is authored as JSON text
 *  (`./declared-json-authoring`, cinatra#6285). */
export const TEXT_AUTHORING_COMPATIBLE_MIMES: ReadonlySet<string> = new Set([
  "text/markdown",
  "text/plain",
  "text/html",
  "application/json",
  "application/xml",
]);

export type AuthorArtifactInput = {
  orgId: string;
  actor: ActorContext;
  /** Artifact-extension package name, e.g. "@cinatra-ai/marketing-icp-artifact". */
  extension: string;
  /** The composed content the chat-driven authoring produced. */
  content: string;
  /** MIME — MUST appear in `manifest.accepts.file.mimeTypes`. */
  declaredMime: string;
  /** User-facing title. */
  title: string;
  /** Optional parent step id for chain attribution. Server-derived
   *  (NEVER trust LLM-supplied). For chat-driven root authoring this
   *  is null. */
  parentStepId?: string | null;
  /** Optional agent_run_id when the authoring step is inside an
   *  agent_run (e.g. an authoring agent calling this primitive). */
  runId?: string | null;
};

export type AuthorArtifactError =
  | {
      ok: false;
      reason:
        | "extension-not-found"
        | "extension-not-file-form"
        | "extension-has-no-authoring-skill"
        | "mime-not-accepted"
        | "mime-not-text-authorable"
        | "content-not-json"
        | "access-denied";
      message: string;
    }
  | {
      ok: false;
      reason: "content-too-large";
      message: string;
      /** Actual byte size that exceeded the cap. */
      bytes: number;
      capBytes: number;
    }
  | {
      ok: false;
      reason: "cycle" | "depth-cap-exceeded" | "parent-not-found";
      message: string;
      /** Ledger detail — chain length + the conflicting extension. */
      detail: string;
    };

export type AuthorArtifactSuccess = {
  ok: true;
  artifactId: string;
  representationRevisionId: string;
  /** Recursion depth at which this step was admitted (0 = root). */
  depth: number;
  /** The opaque step id; surface this back to the chat so a sub-
   *  authoring within the SAME chain can use it as `parentStepId`.
   *  `null` ONLY on the deduped-declarative path below (no authoring
   *  step was opened — nothing was authored). */
  authoringStepId: string | null;
  /** Set when the emit was absorbed by the WARN-phase declarative dedupe
   *  (cinatra#923): the run's declared binding already materialized these
   *  exact bytes for this extension, so the emit is transcription residue
   *  of the declared intent and the EXISTING refs are returned — no second
   *  artifact. */
  dedupedFromDeclarativeMaterialization?: true;
};

export type AuthorArtifactResult = AuthorArtifactSuccess | AuthorArtifactError;

/** Single-pass AsyncIterable<Uint8Array> from a string (matches the
 *  pattern in artifact-template.ts). */
async function* asUtf8Stream(s: string): AsyncIterable<Uint8Array> {
  yield new TextEncoder().encode(s);
}

/**
 * Emit a chat-authored semantic artifact. Server-side validation +
 * recursion-ledger gating + typed assertion writing. Throws on infra
 * failures (DB, blob store) — same posture as `createSemanticArtifact`.
 */
export async function authorArtifact(
  input: AuthorArtifactInput,
): Promise<AuthorArtifactResult> {
  // Warm the registry so listArtifacts() sees every installed
  // extension regardless of boot-order timing.
  registerAllObjectTypes();

  // Validate extension exists.
  const defs = objectTypeRegistry.listArtifacts();
  const def = defs.find(
    (d) => d.type === `${input.extension}${ARTIFACT_TYPE_SUFFIX}`,
  );
  if (!def) {
    return {
      ok: false,
      reason: "extension-not-found",
      message: `No installed artifact extension matches "${input.extension}".`,
    };
  }
  const manifest = def.isArtifact;
  if (!manifest) {
    return {
      ok: false,
      reason: "extension-not-found",
      message: `Extension "${input.extension}" is registered but carries no semantic manifest.`,
    };
  }

  // Uniform extension-access gate on the emit (execute) boundary.
  // The object-type id is `<package_name>:artifact`, so input.extension is the
  // installed_extension package_name. Install-governed extensions the actor
  // can't use are refused here (filtering search/get alone would not stop a
  // direct emit). Ungoverned (disk-registered, no install row) artifacts pass.
  if (!(await canAccessArtifactExtension(input.extension, input.actor, "execute"))) {
    return {
      ok: false,
      reason: "access-denied",
      message: `You do not have access to author with extension "${input.extension}".`,
    };
  }

  // Inside a run, the artifact takes the scope of the run, from the one function
  // that computes it (cinatra#7632). An emit without a run stays organization-owned.
  let ownership: ScopeDerivedOwnership | undefined;
  if (input.runId != null) {
    ensurePostgresSchema();
    const db = getPooledDb({ name: "artifact-authoring", connectionString: getPostgresConnectionString });
    const { rows } = await db.query<{ template_id: string }>(
      `SELECT template_id FROM "${postgresSchema.replaceAll('"', '""')}"."agent_runs"
       WHERE id = $1 AND org_id = $2`,
      [input.runId, input.orgId],
    );
    const templateId = rows[0]?.template_id;
    if (!templateId) {
      return { ok: false, reason: "access-denied", message: "Run unavailable in this organization." };
    }
    // The materializer imports the authoring limits above.
    const { resolveRunScopeOwnership } = await import("./run-artifact-materializer");
    ownership = await resolveRunScopeOwnership({ templateId, runId: input.runId, orgId: input.orgId });
  }

  // WARN-phase cross-path dedupe (cinatra#923). When this emit runs inside
  // an agent run whose DECLARED EndNode binding already materialized these
  // exact bytes for this same extension (a finalized `end_node_binding`
  // ledger row of THIS run matches the content hash — only the declarative
  // path writes that provenance), the emit is transcription residue of the
  // declared intent: return the existing refs instead of creating a
  // duplicate, and WARN (the signal feeds the #924 prose-strip lint). An
  // emit for an extension the run has NO finalized binding row for is NEVER
  // suppressed — legitimately distinct same-byte emits keep their own
  // artifacts/titles. Deliberately placed BEFORE the authoring-skill
  // refusal below so a residual prompt emit against a declarative-only
  // extension is absorbed rather than erroring. Advisory: any lookup
  // failure falls through to the normal emit path.
  if (input.runId) {
    let finalized: Awaited<ReturnType<typeof findFinalizedDeclarativeMaterialization>> = null;
    try {
      const contentHash = createHash("sha256")
        .update(input.content, "utf8")
        .digest("hex");
      finalized = await findFinalizedDeclarativeMaterialization({
        orgId: input.orgId,
        runId: input.runId,
        extension: input.extension,
        contentHash,
      });
    } catch (err) {
      console.warn(
        "[artifact-authoring] advisory declarative-dedupe lookup failed (continuing with the normal emit):",
        err instanceof Error ? err.message : err,
      );
    }
    if (finalized) {
      // cinatra#4762: the absorbed emit writes nothing; the declared revision's
      // event records this attempt. Outside the advisory catch: a refusal of the
      // restamp is the emit's answer, never a fall-through to a second write.
      await restampReusedRevision({
        runId: input.runId,
        orgId: input.orgId,
        artifactId: finalized.artifactId,
        representationRevisionId: finalized.representationRevisionId,
      });
      console.warn(
        `[artifact-authoring] WARN double-path emit absorbed: run=${input.runId} extension=${input.extension} already materialized these bytes declaratively (artifact=${finalized.artifactId}) — strip the persistence prose from the agent's prompts (cinatra#923/#924)`,
      );
      return {
        ok: true,
        artifactId: finalized.artifactId,
        representationRevisionId: finalized.representationRevisionId,
        depth: 0,
        authoringStepId: null,
        dedupedFromDeclarativeMaterialization: true,
      };
    }
  }

  // Require the extension to have at least one HONOURABLE authoring skill.
  // Without this gate, a chat could self-classify arbitrary content as ANY
  // compatible extension at `authoring_skill` precedence (which outranks the
  // matcher), turning emit into a high-precedence type-laundering primitive.
  //
  // cinatra#2090 S3: the gate reads the RE-KEYED set, not the raw manifest
  // array (codex round 1). A migrated extension's manifest names a PROVIDER
  // package, so a raw non-empty check would keep authorizing the emit even
  // when that provider is absent, archived or ambiguous — i.e. when nothing
  // actually resolves the instructions the precedence is granted for. The
  // re-keyed set is exactly the ids `getArtifactExtension` hands the chat, so
  // the surface that tells the chat "follow this skill" and the surface that
  // authorizes the emit can never disagree.
  const authoringSkills = await resolveAuthoringSkillIds(
    input.extension,
    manifest.skills?.authoring ?? [],
  );
  if (authoringSkills.length === 0) {
    return {
      ok: false,
      reason: "extension-has-no-authoring-skill",
      message: `Extension "${input.extension}" has no resolvable authoring skill (it declares none, or the authoring skill it depends on is not installed). Authoring emits require an authoring-skill-declared extension. Use the deterministic template path (createArtifactFromTemplate) for un-authored starters.`,
    };
  }

  // Validate the declared MIME is in the manifest's accepted file MIMEs.
  const fileForms = manifest.accepts?.file?.mimeTypes;
  if (!fileForms || fileForms.length === 0) {
    return {
      ok: false,
      reason: "extension-not-file-form",
      message: `Extension "${input.extension}" does not accept the file form; only file-form authoring is supported.`,
    };
  }
  if (!fileForms.includes(input.declaredMime)) {
    return {
      ok: false,
      reason: "mime-not-accepted",
      message: `Extension "${input.extension}" accepts ${fileForms.join(", ")}; received "${input.declaredMime}".`,
    };
  }

  // Even when the manifest accepts a binary MIME (e.g. image/png,
  // application/pdf), the chat-authoring path
  // is UTF-8-string-content-only. Binary representations must go
  // through the upload route. Refuse text-as-binary smuggle.
  // A JSON document form the extension declares (`application/<x>+json`) is
  // authored as JSON text and must parse (cinatra#6285).
  const declaredJson =
    !TEXT_AUTHORING_COMPATIBLE_MIMES.has(input.declaredMime) &&
    isDeclaredJsonAuthoringMime(input.declaredMime, fileForms);
  if (!TEXT_AUTHORING_COMPATIBLE_MIMES.has(input.declaredMime) && !declaredJson) {
    return {
      ok: false,
      reason: "mime-not-text-authorable",
      message: `MIME "${input.declaredMime}" is not text-authorable through the chat path. Allowed: ${Array.from(TEXT_AUTHORING_COMPATIBLE_MIMES).join(", ")}, or an application/<x>+json type the extension declares. Use the upload route for binary content.`,
    };
  }

  // Validate content size (server-side cap; the chat can't smuggle a
  // huge runaway LLM output past this).
  const contentBytes = new TextEncoder().encode(input.content).byteLength;
  if (contentBytes > MAX_AUTHORED_CONTENT_BYTES) {
    return {
      ok: false,
      reason: "content-too-large",
      message: `Authored content (${contentBytes} bytes) exceeds the ${MAX_AUTHORED_CONTENT_BYTES}-byte cap.`,
      bytes: contentBytes,
      capBytes: MAX_AUTHORED_CONTENT_BYTES,
    };
  }
  if (declaredJson) {
    const notJson = declaredJsonContentRefusal(input.declaredMime, input.content);
    if (notJson !== null) {
      return { ok: false, reason: "content-not-json", message: notJson };
    }
  }

  // Open a recursion-ledger step. Cycle / depth-cap-exceeded ⇒ refuse
  // before any artifact write.
  const ledger: RecordAuthoringInvocationResult = recordAuthoringInvocation({
    orgId: input.orgId,
    parentStepId: input.parentStepId ?? null,
    extension: input.extension,
    runId: input.runId ?? null,
  });
  if (!ledger.ok) {
    return {
      ok: false,
      reason: ledger.reason,
      message: `Authoring refused: ${ledger.reason} (${ledger.detail}).`,
      detail: ledger.detail,
    };
  }

  // Create the artifact. `originKind: "agent_generated"` because the
  // chat-agent did the authoring; reuse the existing origin kind
  // instead of expanding the enum. `skipFallbackClassification:
  // true` because we'll type it ourselves via the assertion below.
  let result: CreateSemanticArtifactResult;
  try {
    result = await createSemanticArtifact({
      orgId: input.orgId,
      // Write under the EXACT registered artifact type this emit resolved
      // (`def.type`) rather than the retired generic default (epic #1785 wave
      // A3 — the `${ext}:artifact` umbrella assumption is dropped: `def` is the
      // installed artifact type the lookup found in `listArtifacts()`).
      objectType: def.type,
      createdBy: input.actor.principalId ?? null,
      ownerLevel: ownership?.ownerLevel ?? "organization",
      ownerId: ownership?.ownerId ?? input.orgId,
      visibility: ownership?.visibility,
      runScopeProjectId: ownership?.projectId,
      title: input.title,
      declaredMime: input.declaredMime,
      originKind: "agent_generated",
      stream: asUtf8Stream(input.content),
      skipFallbackClassification: true,
      createdByRunId: input.runId ?? null,
      // Thread the ledger step id into the artifact tx so the
      // authoring_step_artifacts linkage row commits atomically with
      // the artifact + representation. The workflow engine reads this
      // linkage to surface produced artifacts on the task that drove
      // the agent run.
      authoringStepId: ledger.stepId,
    });
  } catch (err) {
    // Mark ledger aborted so the orphan step has a final status.
    markAuthoringInvocationAborted(input.orgId, ledger.stepId);
    throw err;
  }

  // Type the artifact via the assertion service (floor rebalance +
  // Graphiti outbox refresh runs atomically). assertedBy is server-
  // decided ("authoring_skill"), never derived from input.
  //
  // If the assertion fails, the artifact has already been created
  // (with default-floor typing only) and the
  // matcher was suppressed. Leaving it would create an orphan typed
  // as default-artifact that the user thought would be `marketing-icp`.
  // Tombstone it before propagating the error so the user can retry
  // cleanly. The tombstone is soft-delete (retained for replay); it
  // does not actually delete the row.
  try {
    assertSemanticType({
      orgId: input.orgId,
      artifactId: result.artifactId,
      extension: input.extension,
      assertedBy: "authoring_skill",
      principal: input.actor.principalId ?? null,
    });
  } catch (err) {
    markAuthoringInvocationAborted(input.orgId, ledger.stepId);
    // Best-effort tombstone; don't let a tombstone failure swallow the
    // original assertion error.
    try {
      retentionTombstone({
        artifactId: result.artifactId,
        orgId: input.orgId,
        actor: input.actor.principalId ?? null,
      });
    } catch (tombErr) {
      // Log but propagate the original assertion error — the orphan
      // artifact is an operational gap, the assertion error is the
      // root cause the caller needs.
      console.warn(
        `[artifact-authoring] tombstone of orphan artifact ${result.artifactId} failed after assertion error:`,
        tombErr instanceof Error ? tombErr.message : tombErr,
      );
    }
    throw err;
  }

  // Ledger commit — the chain step finished cleanly.
  markAuthoringInvocationCommitted(input.orgId, ledger.stepId);

  // Best-effort `llm_emit` provenance row in the materialization ledger
  // (cinatra#923) — feeds the #924 double-path lint/dashboards. output_id =
  // the authoring step id (unique per emit), so legitimately distinct
  // same-byte emits never collide on the ledger's unique key. NEVER fails
  // the emit.
  if (input.runId) {
    try {
      await recordLlmEmitMaterialization({
        orgId: input.orgId,
        runId: input.runId,
        authoringStepId: ledger.stepId,
        extension: input.extension,
        contentHash: createHash("sha256").update(input.content, "utf8").digest("hex"),
        artifactId: result.artifactId,
        representationRevisionId: result.representationRevisionId,
      });
    } catch (err) {
      console.warn(
        "[artifact-authoring] llm_emit materialization provenance row failed (emit already committed):",
        err instanceof Error ? err.message : err,
      );
    }
  }

  return {
    ok: true,
    artifactId: result.artifactId,
    representationRevisionId: result.representationRevisionId,
    depth: ledger.depth,
    authoringStepId: ledger.stepId,
  };
}

// ---------------------------------------------------------------------------
// searchArtifactExtensions — intent → ranked extension list. Used by
// the `artifact_extension_search` MCP primitive.
//
// Naive scoring: token-overlap with the words of the package, the same for
// every vendor. The label is what a person reads and is not searched: an
// extension may declare it in any script. Future-extend with manifest-level
// `intentKeywords[]` once extensions declare them.
// ---------------------------------------------------------------------------

export type ExtensionSearchResult = {
  packageName: string;
  /** The extension's name: declared, else derived (`artifact-kind-label.ts`). */
  label: string;
  /** Manifest's accepted file MIME types (upload/matcher contract). */
  acceptedMimes: string[];
  /** SUBSET that the chat-authoring path accepts — text MIMEs only.
   *  Empty when the extension accepts only binary representations
   *  (image/*, application/pdf, etc.). When empty, the chat MUST NOT
   *  call `artifact_authoring_emit` for this extension — use the
   *  upload route instead. */
  authorableMimes: string[];
  /** Whether the extension declares at least one authoring skill. */
  hasAuthoringSkill: boolean;
  /** Match score 0..1 — higher = closer. */
  score: number;
};

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

/** The words a question is compared with: "@vendor/field-note-artifact" → field, note. */
function packageWords(packageName: string): string[] {
  return tokenize(packageName.replace(/^@[^/]+\//, "").replace(/-artifact$/, ""));
}

export async function searchArtifactExtensions(opts: {
  query: string;
  limit?: number;
  /** Filters out artifact extensions the actor cannot list. */
  actor?: ActorContext | null;
}): Promise<ExtensionSearchResult[]> {
  registerAllObjectTypes();
  const defs = objectTypeRegistry.listArtifacts();
  const queryTokens = tokenize(opts.query);
  if (queryTokens.length === 0) return [];

  const results: ExtensionSearchResult[] = [];
  // Raw declared authoring ids per package, kept for the re-key pass below
  // (the manifest is not in scope there).
  const authoringIdsByPackage = new Map<string, string[]>();
  for (const d of defs) {
    if (!d.type.endsWith(ARTIFACT_TYPE_SUFFIX)) continue;
    const packageName = d.type.slice(0, -ARTIFACT_TYPE_SUFFIX.length);
    const manifest = d.isArtifact;
    if (!manifest) continue;
    const label = artifactKindLabelFor(packageName);
    const words = packageWords(packageName);
    // Score = fraction of query tokens that match words of the package.
    let hits = 0;
    for (const qt of queryTokens) {
      // Match if any word equals the query token OR contains it
      // OR is contained in it (handles "icp" → "marketing-icp").
      if (
        words.some(
          (word) => word === qt || word.includes(qt) || qt.includes(word),
        )
      ) {
        hits++;
      }
    }
    if (hits === 0) continue;
    const score = hits / queryTokens.length;
    const acceptedMimes = manifest.accepts?.file?.mimeTypes ?? [];
    authoringIdsByPackage.set(packageName, manifest.skills?.authoring ?? []);
    results.push({
      packageName,
      label,
      acceptedMimes,
      authorableMimes: acceptedMimes.filter(
        (m) => TEXT_AUTHORING_COMPATIBLE_MIMES.has(m) || isDeclaredJsonAuthoringMime(m, acceptedMimes),
      ),
      // Provisional — RE-KEYED below on the returned page (cinatra#2090 S3).
      hasAuthoringSkill: (manifest.skills?.authoring ?? []).length > 0,
      score,
    });
  }

  // Sort high-score first; tie-break by label alphabetical.
  results.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));

  // Drop extensions the actor cannot list (install-governed
  // visibility). Ungoverned (disk-registered) artifacts pass through.
  const visible: ExtensionSearchResult[] = [];
  for (const r of results) {
    if (await canAccessArtifactExtension(r.packageName, opts.actor ?? null, "list")) {
      visible.push(r);
    }
  }
  const page = opts.limit ? visible.slice(0, opts.limit) : visible;

  // cinatra#2090 S3 — `hasAuthoringSkill` reports the RE-KEYED set, the same
  // one `getArtifactExtension` hands the chat and the same one the emit gate
  // authorizes on. The chat's documented ladder is "hasAuthoringSkill: true →
  // read authoringSkillIds[0] and follow it", so a `true` computed from the
  // raw manifest while the re-key yields nothing would send the chat to fetch
  // an authoring skill that does not exist. Computed on the RETURNED page only,
  // so the resolution cost is bounded by the caller's own limit.
  return Promise.all(
    page.map(async (r) => ({
      ...r,
      hasAuthoringSkill:
        (await resolveAuthoringSkillIds(r.packageName, authoringIdsByPackage.get(r.packageName) ?? []))
          .length > 0,
    })),
  );
}

// ---------------------------------------------------------------------------
// getArtifactExtension — manifest lookup. Used by the
// `artifact_extension_get` MCP primitive so the chat can read
// `skills.authoring[]` + `agentDependencies` + accepted MIMEs.
// ---------------------------------------------------------------------------

export type ExtensionManifestView = {
  packageName: string;
  label: string;
  /** All MIMEs the manifest accepts for the file form (used by upload
   *  / matcher / template paths). */
  acceptedMimes: string[];
  /** SUBSET of acceptedMimes that the chat-driven authoring path will
   *  accept. The authoring path is UTF-8-string content only; binary
   *  MIMEs (image/*, application/pdf, etc.) are
   *  in acceptedMimes for the upload path but NOT here. The chat must
   *  pick from `authorableMimes`, not `acceptedMimes`, when calling
   *  `artifact_authoring_emit`. */
  authorableMimes: string[];
  authoringSkillIds: string[];
  matcherSkillIds: string[];
  agentDependencies: string[];
};

/**
 * The authoring skill ids the chat may follow, RE-KEYED onto the extension's
 * declared `role:"authoring"` dependency edge (cinatra#2090 S3).
 *
 * Before the extraction, an artifact extension's authoring skill id came from
 * its own manifest and named its OWN package, so the manifest string WAS the
 * provenance. Post-extraction the bundle lives in a separate package, and a
 * manifest string alone is just a claim — it could name any package's skill.
 *
 * So the rule is: the RESOLVED edge wins when one resolves; otherwise ONLY
 * SAME-PACKAGE manifest ids survive. The fallback is deliberately NOT "trust
 * whatever the manifest says" (codex round 1): `null` also covers a MISSING,
 * tombstoned or ambiguous provider, and in that state a manifest string naming
 * a foreign package must not be honoured — it would let an extension nominate
 * any package's skill at `authoring_skill` precedence, which outranks the
 * matcher. A same-package id is safe by construction: it is the
 * pre-extraction shape, where the bundle ships in the extension itself.
 *
 * Consequence, stated out loud: a MIGRATED extension whose provider is missing
 * or archived resolves to `[]`, and the emit gate below refuses the emit. That
 * is the correct fail-closed outcome — better a refused emit than a
 * high-precedence type assertion driven by unresolvable instructions.
 */
async function resolveAuthoringSkillIds(
  packageName: string,
  declared: string[],
): Promise<string[]> {
  try {
    const { resolveDeclaredSkillEdgeForPackage } = await import("@cinatra-ai/skills");
    const edge = await resolveDeclaredSkillEdgeForPackage(packageName, "authoring");
    if (edge) return [edge.skillId];
  } catch (err) {
    // UNAVAILABLE, not ABSENT (codex round 2). The resolver throws only when
    // the scan itself failed, i.e. the question could not be asked. Narrowing
    // to same-package ids here would turn an fs blip into a user-visible
    // `extension-has-no-authoring-skill` refusal on an extension that was
    // authoring fine a moment earlier. Fall back to the pre-cutover behaviour
    // — the manifest's own declaration — which is what this surface did
    // before the re-keying and is no weaker than the status quo it replaces.
    console.warn(
      `[artifact-authoring] declared authoring-edge resolution UNAVAILABLE for ${packageName} ` +
        "(scan failed) — falling back to the manifest declaration:",
      err instanceof Error ? err.message : err,
    );
    return declared;
  }
  // ABSENT: the scan ran and this extension declares no resolvable authoring
  // edge. Keep only SAME-PACKAGE ids — see the doc comment above.
  return declared.filter((id) => id.startsWith(`${packageName}:`));
}

export async function getArtifactExtension(
  packageName: string,
  actor?: ActorContext | null,
): Promise<ExtensionManifestView | null> {
  registerAllObjectTypes();
  const defs = objectTypeRegistry.listArtifacts();
  const def = defs.find((d) => d.type === `${packageName}${ARTIFACT_TYPE_SUFFIX}`);
  if (!def || !def.isArtifact) return null;
  // Hide a manifest the actor cannot read (install-governed).
  if (!(await canAccessArtifactExtension(packageName, actor ?? null, "read"))) {
    return null;
  }
  const manifest = def.isArtifact;
  const acceptedMimes = manifest.accepts?.file?.mimeTypes ?? [];
  return {
    packageName,
    label: artifactKindLabelFor(packageName),
    acceptedMimes,
    // Surface the authoring MIME contract separately from the upload
    // MIME contract.
    authorableMimes: acceptedMimes.filter(
      (m) => TEXT_AUTHORING_COMPATIBLE_MIMES.has(m) || isDeclaredJsonAuthoringMime(m, acceptedMimes),
    ),
    authoringSkillIds: await resolveAuthoringSkillIds(
      packageName,
      manifest.skills?.authoring ?? [],
    ),
    matcherSkillIds: manifest.skills?.matchers ?? [],
    agentDependencies: manifest.agentDependencies ?? [],
  };
}
