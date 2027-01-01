import "server-only";
import { randomUUID, createHash } from "node:crypto";

import { runPostgresQueriesSync } from "@/lib/postgres-sync";
// Sync-leaf connection/schema primitives (the artifact-refs-store /
// binding-write-path contract): never import `@/lib/database` from a sync
// store leaf — database.ts is an ASYNC module in Turbopack dev.
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";

import { parseClaimDispositions } from "@cinatra-ai/objects/claims";

import {
  maybeBuildProducedEventInsertOp,
  producerAttemptForRun,
  producerRunLockOps,
  publishCallInFlightOr,
} from "@/lib/lifecycle/lifecycle-emit";
import type { ArtifactOriginKind } from "@cinatra-ai/artifacts";

import { canonicalJSONStringify, deriveSubstanceKey } from "./resource-store";
import { createLocalDiskBlobStore } from "./local-disk-blob-store";
import { artifactWriterWitnessExistsSql } from "./artifact-writer-witness";

// ---------------------------------------------------------------------------
// Policy-aware content snapshots for CLAIMED typed object rows
// (cinatra#1430, epic #1424).
//
// A typed object row (`@cinatra-ai/campaigns:*`, `@cinatra-ai/email:*`, …) is
// not, by itself, context-pinnable: pinning + context resolution flow through
// the (artifactId, representationRevisionId, semanticAssertionId) triple, and
// a raw typed row has no representation. This module mints an IMMUTABLE JSON
// snapshot of the row's NORMALIZED data at RESOLUTION time so the row can be a
// context candidate WITH a concrete representation revision id.
//
// The snapshot IS a real `representation` revision over a real `blob`
// `resource` — the same substrate an uploaded file artifact uses — so the
// existing retention / GC / serve machinery handles it with no special case.
// The `object_content_snapshots` keying table (core__0047) content-addresses
// each snapshot by its full policy key:
//   (objectId, contentDigest, effectiveBaseType, snapshotSchemaVersion,
//    claim/disposition fingerprint)
// which drives reuse-vs-mint deterministically (AC-1):
//   - identical content re-pinned under the same claim/disposition REUSES the
//     existing representation revision (keyed reuse);
//   - a data change (new contentDigest) OR a claimant change (new
//     claim/disposition fingerprint) mints a FRESH snapshot — a new claimant
//     never reuses another claimant's snapshot for identical content.
//
// INVARIANTS enforced at these write paths:
//   - bytes-never-in-`objects.data`: the snapshot's bytes live on the blob
//     store (a `blob` resource), NEVER back in the mutable object row. This
//     module only READS `objects` (SELECT) and WRITES resource / artifact_blobs
//     / representation / object_content_snapshots.
//   - size cap: an oversized normalized payload is rejected (SnapshotTooLargeError).
//   - fail-closed secret/PII redaction: a snapshot whose normalized data
//     carries a recognizable secret or PII shape is BLOCKED (SnapshotRedactionError) —
//     the snapshot is never minted (AC-4). Fail-closed: any match blocks.
//   - capture runs under the per-artifact advisory lock with a
//     row-version/type/binding RE-READ inside the locked transaction (no
//     candidate committed from a stale pre-lock read — AC-2 capture half).
// ---------------------------------------------------------------------------

/** Bump when the normalized-snapshot serialization or key derivation changes,
 * so old snapshots never collide with new-shape snapshots on the key. */
export const SNAPSHOT_SCHEMA_VERSION = 1;

/** Hard cap on the normalized snapshot payload. A typed row that serializes
 * larger than this is rejected rather than snapshotted (context candidates are
 * metadata-scale, not bulk blobs). */
export const SNAPSHOT_MAX_BYTES = 256 * 1024;

const SNAPSHOT_MIME = "application/json";

const conn = (): string => getPostgresConnectionString();
const q = (): string => postgresSchema.replaceAll('"', '""');
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

const GENERIC_ARTIFACT_OBJECT_TYPE = "@cinatra-ai/artifact:object";

export class SnapshotTooLargeError extends Error {
  constructor(public readonly sizeBytes: number) {
    super(
      `[object-content-snapshot] normalized data is ${sizeBytes} bytes, exceeds the ${SNAPSHOT_MAX_BYTES}-byte snapshot cap`,
    );
    this.name = "SnapshotTooLargeError";
  }
}

export class SnapshotRedactionError extends Error {
  constructor(public readonly reason: string) {
    super(`[object-content-snapshot] snapshot blocked (fail-closed redaction): ${reason}`);
    this.name = "SnapshotRedactionError";
  }
}

export class StaleSnapshotCandidateError extends Error {
  constructor() {
    super(
      "[object-content-snapshot] object row changed (version/type/binding) between the candidate read and the capture lock — retry with a fresh read",
    );
    this.name = "StaleSnapshotCandidateError";
  }
}

/** The claim's dispositions forbid content snapshots / pinning for this row
 * (pinnable !== true, snapshotPolicy !== 'content', unparseable payload, or no
 * eligible binding at all). Fail-closed: policy is enforced at CAPTURE, at the
 * candidate query, and re-checked at FINALIZATION. */
export class SnapshotPolicyError extends Error {
  constructor(reason: string) {
    super(`[object-content-snapshot] snapshot refused (claim policy): ${reason}`);
    this.name = "SnapshotPolicyError";
  }
}

// ---------------------------------------------------------------------------
// Fail-closed secret / PII detection (never a permissive fallback).
//
// Intentionally NARROW, high-signal patterns — a match BLOCKS the snapshot
// rather than silently redacting-and-storing (a stored redaction still leaks
// the SHAPE + surrounding record; a claimed row carrying a live secret is an
// authoring bug the snapshot must refuse). Additive only: add a pattern for a
// newly discovered leak shape, never broaden an existing one.
// ---------------------------------------------------------------------------

const SENSITIVE_KEY_RE =
  /^(authorization|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|private[_-]?key|session[_-]?token|request[_-]?secret|ssn|credit[_-]?card|card[_-]?number)$/i;

const SECRET_VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/, "PEM private key block"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key id"],
  [/\bASIA[0-9A-Z]{16}\b/, "AWS temporary access key id"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/, "GitHub token"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, "Slack token"],
  [/\bsk-[A-Za-z0-9]{20,}\b/, "OpenAI-style secret key"],
  [/\bsk_live_[A-Za-z0-9]{16,}\b/, "Stripe live secret key"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, "JWT"],
  [/\b(?:AIza)[0-9A-Za-z_-]{35}\b/, "Google API key"],
  [/\b\d{3}-\d{2}-\d{4}\b/, "US SSN pattern"],
];

/** How many levels of JSON-encoded-string nesting the scanner decodes. A
 * secret hidden below this depth would need 4 layers of JSON.stringify —
 * beyond any legitimate data shape this substrate stores. */
const MAX_JSON_STRING_DECODE_DEPTH = 4;

/**
 * Walk the parsed value; throw `SnapshotRedactionError` on the FIRST secret /
 * PII signal (fail-closed). Checks both key names (a sensitive key carrying a
 * non-empty string value) and value shapes (recognizable secret/PII patterns
 * anywhere in a string value). A string value that itself parses as JSON is
 * DECODED and recursed (depth-bounded) so nested-JSON-in-string cannot smuggle
 * a sensitive key past the key scan. Cycle-safe.
 */
export function assertSnapshotDataClean(
  value: unknown,
  path = "<root>",
  seen = new WeakSet<object>(),
  jsonDepth = 0,
): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    for (const [re, label] of SECRET_VALUE_PATTERNS) {
      if (re.test(value)) {
        throw new SnapshotRedactionError(`${label} detected at ${path}`);
      }
    }
    // Nested-JSON-in-string: decode and recurse so `{"payload":"{\"api_key\":…}"}`
    // cannot bypass the sensitive-key scan (codex finding, fail-closed). Also
    // decode leading-quote strings (a JSON STRING literal): double-encoding
    // `JSON.stringify(JSON.stringify(obj))` yields a `"`-leading value whose
    // decode is the single-encoded object string — the recursion unwraps it
    // (codex round-2 finding).
    const head = value.trimStart();
    if (
      (head.startsWith("{") || head.startsWith("[") || head.startsWith('"')) &&
      jsonDepth < MAX_JSON_STRING_DECODE_DEPTH
    ) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        return; // not actually JSON — the pattern scan above already ran.
      }
      // A string decoding to an IDENTICAL string would loop; the depth bound
      // caps it regardless, and JSON.parse('"x"') !== '"x"' so real literals
      // always shrink by one encoding layer.
      assertSnapshotDataClean(parsed, `${path}<json-string>`, seen, jsonDepth + 1);
    }
    return;
  }
  if (typeof value !== "object") return;
  if (seen.has(value as object)) return;
  seen.add(value as object);
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertSnapshotDataClean(v, `${path}[${i}]`, seen, jsonDepth));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      const nonEmpty =
        (typeof v === "string" && v.trim().length > 0) ||
        (typeof v === "number") ||
        (v != null && typeof v === "object" && Object.keys(v as object).length > 0);
      if (nonEmpty) {
        throw new SnapshotRedactionError(`sensitive key '${k}' carries a value at ${path}`);
      }
    }
    assertSnapshotDataClean(v, `${path}.${k}`, seen, jsonDepth);
  }
}

/**
 * Deterministic claim/disposition fingerprint. Two rows with IDENTICAL content
 * but DIFFERENT claimants (different binding claim / generation / extension /
 * dispositions) fingerprint differently so they never share a snapshot (AC-1
 * fingerprint half). `null` binding (default-coverage / generic) → the stable
 * `"none"` sentinel.
 */
export function computeClaimDispositionFingerprint(input: {
  bindingClaimId: string | null;
  bindingGeneration: number | null;
  extension: string | null;
  dispositions: unknown;
}): string {
  if (input.bindingClaimId == null) return "none";
  return sha256(
    canonicalJSONStringify({
      claimId: input.bindingClaimId,
      generation: input.bindingGeneration,
      extension: input.extension,
      dispositions: input.dispositions ?? null,
    }),
  );
}

export interface CaptureObjectContentSnapshotResult {
  /** The representation revision id the snapshot bound (new OR reused). */
  representationRevisionId: string;
  /** The blob resource backing the snapshot (the GC-serialization key). */
  resourceId: string;
  /** The object's current type at capture — the effective base type. */
  effectiveBaseType: string;
  /** sha256 of the normalized snapshot data. */
  contentDigest: string;
  claimDispositionFingerprint: string;
  snapshotSchemaVersion: number;
  sizeBytes: number;
  /** True when an EXISTING snapshot for the exact key was reused (no mint). */
  reused: boolean;
  /** The eligible BINDING assertion the snapshot was captured under (R3:
   * pins are bound to this exact assertion — a binding transition between
   * capture and resolve fails closed instead of pairing an old claimant's
   * snapshot with a new claimant's identity). */
  bindingAssertionId: string;
}

interface CandidateRead {
  type: string;
  version: number;
  bindingId: string | null;
  bindingClaimId: string | null;
  bindingGeneration: number | null;
  extension: string | null;
  dispositions: unknown;
  normalized: string;
  contentDigest: string;
  fingerprint: string;
}

async function* bytesOf(s: string): AsyncIterable<Uint8Array> {
  yield new TextEncoder().encode(s);
}

/** Pre-lock read: object row + its active binding + the claim's dispositions,
 * then build the candidate (normalized data, digest, fingerprint). Returns
 * `null` when the row is absent / deleted (a dead row is never snapshotted). */
function readCandidate(orgId: string, objectId: string): CandidateRead | null {
  const schema = q();
  const [res] = runPostgresQueriesSync({
    connectionString: conn(),
    queries: [
      {
        text: `SELECT o.type, o.version, o.data, o.deleted_at,
  ab.id AS binding_id, ab.binding_claim_id, ab.binding_generation, ab.extension,
  c.dispositions AS claim_dispositions
FROM "${schema}"."objects" o
LEFT JOIN "${schema}"."semantic_assertion" ab
  ON ab.org_id = o.org_id AND ab.artifact_id = o.id
   AND ab.assertion_basis = 'binding' AND ab.eligibility <> 'archived'
LEFT JOIN "${schema}"."artifact_type_claims" c
  ON c.id = ab.binding_claim_id
WHERE o.id = $1 AND o.org_id = $2
LIMIT 1`,
        values: [objectId, orgId],
      },
    ],
  });
  const row = res?.rows?.[0] as
    | {
        type: string;
        version: number | string;
        data: unknown;
        deleted_at: string | null;
        binding_id: string | null;
        binding_claim_id: string | null;
        binding_generation: number | string | null;
        extension: string | null;
        claim_dispositions: unknown;
      }
    | undefined;
  if (!row || row.deleted_at != null) return null;

  // Content snapshots exist ONLY for claimed rows: no eligible binding ⇒ not a
  // snapshot subject (an unclaimed/generic row's context path is the classic
  // artifact substrate). Fail-closed rather than fingerprint-"none".
  if (row.binding_id == null) return null;

  // CLAIM DISPOSITION POLICY GATE (codex round-2 finding): the claim payload
  // governs snapshot/pinning behavior. Only a VALIDLY-PARSED dispositions
  // payload with pinnable === true AND snapshotPolicy === 'content' admits a
  // content snapshot — unparseable/absent payloads fail CLOSED (the zod
  // defaults are pinnable:false / snapshotPolicy:'none').
  const parsedDisp = parseClaimDispositions(row.claim_dispositions ?? {});
  if (!parsedDisp.ok) {
    throw new SnapshotPolicyError(
      `claim ${row.binding_claim_id} carries an unparseable dispositions payload`,
    );
  }
  if (parsedDisp.dispositions.pinnable !== true) {
    throw new SnapshotPolicyError(`claim ${row.binding_claim_id} is not pinnable`);
  }
  if (parsedDisp.dispositions.snapshotPolicy !== "content") {
    throw new SnapshotPolicyError(
      `claim ${row.binding_claim_id} snapshotPolicy is '${parsedDisp.dispositions.snapshotPolicy}', not 'content'`,
    );
  }

  const data = row.data ?? {};
  // Canonical, deterministic normalization (recursively key-sorted). This is
  // also the JSON-safety boundary — a row whose data is not plain JSON throws
  // here (never a silent dedupe collision).
  const normalized = canonicalJSONStringify(data);
  const contentDigest = sha256(normalized);
  const fingerprint = computeClaimDispositionFingerprint({
    bindingClaimId: row.binding_claim_id ?? null,
    bindingGeneration: row.binding_generation == null ? null : Number(row.binding_generation),
    extension: row.extension ?? null,
    dispositions: row.claim_dispositions ?? null,
  });
  return {
    type: String(row.type),
    version: Number(row.version),
    bindingId: row.binding_id ?? null,
    bindingClaimId: row.binding_claim_id ?? null,
    bindingGeneration: row.binding_generation == null ? null : Number(row.binding_generation),
    extension: row.extension ?? null,
    dispositions: row.claim_dispositions ?? null,
    normalized,
    contentDigest,
    fingerprint,
  };
}

/**
 * Fast-path reuse lookup, VALIDATED in one statement (one MVCC snapshot):
 * returns a reusable snapshot only when
 *   - the exact policy key matches, AND
 *   - the OBJECT ROW still matches the candidate (version/type/binding — the
 *     stale-candidate guard applies to the reuse path too, codex finding), AND
 *   - the backing resource chain is ALIVE (representation → resource; GC
 *     deletes the resource but the append-only representation and the keying
 *     row survive — a dead-resource key must MISS so the mint path can remint,
 *     codex finding).
 * Any miss falls through to the advisory-locked mint transaction, which
 * re-reads and reuses-or-mints correctly.
 */
function findExistingSnapshot(
  orgId: string,
  objectId: string,
  cand: CandidateRead,
): { representationRevisionId: string; resourceId: string; sizeBytes: number } | null {
  const schema = q();
  const [res] = runPostgresQueriesSync({
    connectionString: conn(),
    queries: [
      {
        text: `SELECT s.representation_revision_id, s.resource_id, s.size_bytes
FROM "${schema}"."object_content_snapshots" s
JOIN "${schema}"."objects" o
  ON o.id = s.object_id AND o.org_id = s.org_id
JOIN "${schema}"."representation" rep
  ON rep.id = s.representation_revision_id AND rep.org_id = s.org_id
JOIN "${schema}"."resource" res
  ON res.id = rep.resource_id AND res.org_id = rep.org_id
LEFT JOIN "${schema}"."semantic_assertion" ab
  ON ab.org_id = o.org_id AND ab.artifact_id = o.id
   AND ab.assertion_basis = 'binding' AND ab.eligibility <> 'archived'
WHERE s.org_id = $1 AND s.object_id = $2 AND s.content_digest = $3
  AND s.effective_base_type = $4 AND s.snapshot_schema_version = $5
  AND s.claim_disposition_fingerprint = $6
  AND o.deleted_at IS NULL AND o.type = $4 AND o.version = $7
  AND (ab.id IS NOT DISTINCT FROM $8)
LIMIT 1`,
        values: [
          orgId,
          objectId,
          cand.contentDigest,
          cand.type,
          SNAPSHOT_SCHEMA_VERSION,
          cand.fingerprint,
          cand.version,
          cand.bindingId,
        ],
      },
    ],
  });
  const row = res?.rows?.[0] as
    | { representation_revision_id: string; resource_id: string; size_bytes: string | number }
    | undefined;
  if (!row) return null;
  return {
    representationRevisionId: String(row.representation_revision_id),
    resourceId: String(row.resource_id),
    sizeBytes: typeof row.size_bytes === "number" ? row.size_bytes : Number(row.size_bytes),
  };
}

/** cinatra#4762: run a write, rethrowing the in-flight fence's abort as PublishCallInFlightError. */
function typedInFlight<T>(write: () => T): T {
  try {
    return write();
  } catch (err) {
    throw publishCallInFlightOr(err);
  }
}

/**
 * Capture (or reuse) the content snapshot for one typed object row.
 *
 * Flow:
 *   1. Pre-lock read of the object row + active binding + claim dispositions →
 *      normalize data, compute digest + claim/disposition fingerprint.
 *   2. Fail-closed redaction scan + size cap on the normalized data.
 *   3. Fast reuse check (keyed) — an existing snapshot short-circuits with NO
 *      blob write and NO lock.
 *   4. Orphan-safe blob write (content-addressed; idempotent by sha).
 *   5. ONE advisory-locked transaction (`pg_advisory_xact_lock(hashtext(objectId))`
 *      FIRST) that RE-READS the row under the lock and only writes when the
 *      candidate still matches (version/type/binding) — never a stale-read
 *      commit. A concurrent capture that raced past the fast check sees the
 *      winner's snapshot inside the tx and reuses it (no orphan representation).
 *
 * Bounded-retry on a stale candidate (a concurrent object write bumped the row
 * between the pre-lock read and the lock).
 */
export async function captureObjectContentSnapshot(input: {
  orgId: string;
  objectId: string;
  createdBy?: string | null;
  createdByRunId?: string | null;
  maxAttempts?: number;
  /**
   * EMIT THE PRODUCED EVENT AT THE MINT (enabler 0.13 of `PLAN: Agents Lifecycle
   * (C)`, cinatra#3028 — "the produced event emitted at the mint, never at the
   * raw row write").
   *
   * OFF BY DEFAULT, and the default is the contract, not a convenience. This
   * capture has one caller today — context pinning (cinatra#1430) — and pinning
   * a row as CONTEXT is not asking anyone to decide about it. An event there
   * would open a review for every pinned candidate. The object-backed review
   * road turns it on; nothing else does.
   *
   * SPLICED INTO THE CAPTURE'S OWN TRANSACTION, guarded on the representation
   * row this statement mints, so the event commits with the mint and is absent
   * on the reuse arm (which is not a mint). The reuse arm's event is the review
   * road's own idempotent insert.
   */
  emitProducedEventAtMint?: {
    originKind: ArtifactOriginKind;
    producerRunId?: string | null;
    producerAgentId?: string | null;
  };
}): Promise<CaptureObjectContentSnapshotResult | null> {
  ensurePostgresSchema();
  const schema = q();
  const maxAttempts = Math.max(1, input.maxAttempts ?? 3);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const cand = readCandidate(input.orgId, input.objectId);
    if (!cand) return null; // dead / missing row.

    // Redaction (fail-closed) + size cap run on the NORMALIZED data before any
    // byte hits the blob store.
    const sizeBytes = Buffer.byteLength(cand.normalized, "utf8");
    if (sizeBytes > SNAPSHOT_MAX_BYTES) throw new SnapshotTooLargeError(sizeBytes);
    // Parse-then-scan: canonicalJSONStringify already proved JSON-safety, so
    // JSON.parse round-trips the plain structure for the key/value walk.
    assertSnapshotDataClean(JSON.parse(cand.normalized));

    // Fast keyed reuse — the common "identical content re-pinned" path.
    const existing = findExistingSnapshot(input.orgId, input.objectId, cand);
    if (existing) {
      return {
        representationRevisionId: existing.representationRevisionId,
        resourceId: existing.resourceId,
        effectiveBaseType: cand.type,
        contentDigest: cand.contentDigest,
        claimDispositionFingerprint: cand.fingerprint,
        snapshotSchemaVersion: SNAPSHOT_SCHEMA_VERSION,
        sizeBytes: existing.sizeBytes,
        reused: true,
        bindingAssertionId: cand.bindingId as string,
      };
    }

    // Orphan-safe blob write (content-addressed by sha; a same-bytes racer
    // writes the SAME file — the reachability-guarded store keeps it).
    const blobStore = createLocalDiskBlobStore();
    const preallocResourceId = randomUUID();
    const representationRevisionId = randomUUID();
    const snapshotId = randomUUID();
    let newBlob: Awaited<ReturnType<ReturnType<typeof createLocalDiskBlobStore>["put"]>>;
    try {
      newBlob = await blobStore.put({
        orgId: input.orgId,
        artifactId: input.objectId,
        representationRevisionId,
        stream: bytesOf(cand.normalized),
        declaredMime: SNAPSHOT_MIME,
        maxBytes: SNAPSHOT_MAX_BYTES,
      });
    } catch (err) {
      throw err;
    }

    const substanceKey = deriveSubstanceKey({ kind: "blob", sha256: newBlob.sha256 });

    // The mint's produced event, when the caller asked for one. Guarded on the
    // representation row the capture statement mints, using only the emit
    // builder's own bound parameters — so it can never fire for a reuse and can
    // never name a revision this transaction did not write.
    const mintEventOp = input.emitProducedEventAtMint
      ? maybeBuildProducedEventInsertOp(
          schema,
          {
            orgId: input.orgId,
            artifactId: input.objectId,
            representationRevisionId,
            emitter: "object_snapshot_mint",
            originKind: input.emitProducedEventAtMint.originKind,
            producerRunId: input.emitProducedEventAtMint.producerRunId ?? input.createdByRunId ?? null,
            producerAgentId: input.emitProducedEventAtMint.producerAgentId ?? null,
            producerAttempt: producerAttemptForRun(input.emitProducedEventAtMint.producerRunId ?? input.createdByRunId ?? null),
          },
          {
            whereExistsSql: `EXISTS (SELECT 1 FROM "${schema}"."representation" WHERE id = $4::text AND org_id = $2::text AND artifact_id = $3::text)`,
          },
        )
      : null;
    // cinatra#4762: the producing run's row FOR KEY SHARE before the first write
    // (the dead-key delete), held to commit, so a Publish's locked fence read
    // never runs while this mint's rows are written but its event (last) is
    // not. Empty when no event is spliced or no run is named.
    const runLockOps = producerRunLockOps(
      schema,
      input.emitProducedEventAtMint?.producerRunId ?? input.createdByRunId ?? null,
      mintEventOp,
    );

    // ONE advisory-locked transaction: re-read under the lock (the `cur`/`valid`
    // CTEs) and write resource+blob+representation+snapshot ONLY when the
    // candidate still matches AND no snapshot already exists for the key.
    // results: [0]=lock, then the run lock when one is taken, then the dead-key
    // delete, the capture CTE and the mint's produced event when one was asked for.
    // cinatra#4762: the in-flight fence of the mint's event is surfaced typed
    // (PublishCallInFlightError); any other failure is thrown as it was.
    const capRes = typedInFlight(() => runPostgresQueriesSync({
      connectionString: conn(),
      transaction: true,
      queries: [
        { text: `SELECT pg_advisory_xact_lock(hashtext($1))`, values: [input.objectId] },
        ...runLockOps,
        // Dead-key cleanup (separate statement so the subsequent INSERT's
        // unique-index check sees the delete): a keying row whose backing
        // resource was GC-reclaimed (resource gone; the append-only
        // representation row survives) blocks the exact key forever — remove
        // it so an identical (content, claimant) capture can REMINT. The
        // keying table is a reuse index, not audit history; deleting a dead
        // key loses nothing (the audit trail lives in run_context_selections
        // / artifact_audit).
        {
          text: `DELETE FROM "${schema}"."object_content_snapshots" s
WHERE s.org_id = $1 AND s.object_id = $2 AND s.content_digest = $3
  AND s.effective_base_type = $4 AND s.snapshot_schema_version = $5
  AND s.claim_disposition_fingerprint = $6
  AND NOT EXISTS (
    SELECT 1 FROM "${schema}"."representation" rep
    JOIN "${schema}"."resource" res
      ON res.id = rep.resource_id AND res.org_id = rep.org_id
    WHERE rep.id = s.representation_revision_id AND rep.org_id = s.org_id
  )`,
          values: [
            input.orgId,
            input.objectId,
            cand.contentDigest,
            cand.type,
            SNAPSHOT_SCHEMA_VERSION,
            cand.fingerprint,
          ],
        },
        {
          text: `WITH cur AS (
  SELECT o.id, o.org_id, o.type, o.version, o.deleted_at,
         ab.id AS binding_id
  FROM "${schema}"."objects" o
  LEFT JOIN "${schema}"."semantic_assertion" ab
    ON ab.org_id = o.org_id AND ab.artifact_id = o.id
     AND ab.assertion_basis = 'binding' AND ab.eligibility <> 'archived'
  WHERE o.id = $2 AND o.org_id = $1
),
valid AS (
  SELECT 1 FROM cur
  WHERE cur.deleted_at IS NULL
    AND cur.type = $3
    AND cur.version = $4
    AND (cur.binding_id IS NOT DISTINCT FROM $5)
),
existing AS (
  -- Reusable ONLY when the backing resource chain is alive (the dead-key
  -- statement above already removed a reclaimed key row; the join is the
  -- same-guard belt-and-braces within this statement's snapshot).
  SELECT s.representation_revision_id, s.resource_id
  FROM "${schema}"."object_content_snapshots" s
  JOIN "${schema}"."representation" rep
    ON rep.id = s.representation_revision_id AND rep.org_id = s.org_id
  JOIN "${schema}"."resource" res
    ON res.id = rep.resource_id AND res.org_id = rep.org_id
  WHERE s.org_id = $1 AND s.object_id = $2 AND s.content_digest = $6
    AND s.effective_base_type = $3 AND s.snapshot_schema_version = $7
    AND s.claim_disposition_fingerprint = $8
  LIMIT 1
),
resource_op AS (
  INSERT INTO "${schema}"."resource"
    (id, org_id, kind, substance_key, mime, size_bytes, created_by, metadata)
  SELECT $9::text, $1::text, 'blob', $10::text, $11::text, $12::bigint, $13::text,
         jsonb_build_object('storageKey', $15::text, 'blobId', $14::text)
  WHERE EXISTS (SELECT 1 FROM valid) AND NOT EXISTS (SELECT 1 FROM existing)
  ON CONFLICT (org_id, kind, substance_key) DO UPDATE SET org_id = EXCLUDED.org_id
  RETURNING id, (xmax = 0) AS is_new
),
blob_insert AS (
  INSERT INTO "${schema}"."artifact_blobs"
    (id, org_id, storage_backend, storage_key, sha256, size_bytes, mime_detected, created_by)
  SELECT $14::text, $1::text, 'local-disk', $15::text, $16::text, $12::bigint, $11::text, $13::text
  WHERE EXISTS (SELECT 1 FROM resource_op WHERE is_new)
  RETURNING id
),
rep_insert AS (
  INSERT INTO "${schema}"."representation"
    (id, org_id, artifact_id, resource_id, revision, form, created_by, created_by_run_id)
  SELECT $17::text, $1::text, $2::text, (SELECT id FROM resource_op),
    COALESCE((SELECT MAX(revision) FROM "${schema}"."representation" WHERE org_id = $1 AND artifact_id = $2), 0) + 1,
    'file', $13::text, $18
  WHERE EXISTS (SELECT 1 FROM resource_op)
  RETURNING id, resource_id
),
snap_insert AS (
  INSERT INTO "${schema}"."object_content_snapshots"
    (id, org_id, object_id, content_digest, effective_base_type, snapshot_schema_version,
     claim_disposition_fingerprint, representation_revision_id, resource_id, size_bytes, created_by)
  SELECT $19::text, $1::text, $2::text, $6::text, $3::text, $7::integer, $8::text,
    (SELECT id FROM rep_insert), (SELECT resource_id FROM rep_insert), $12::bigint, $13::text
  WHERE EXISTS (SELECT 1 FROM rep_insert)
  RETURNING representation_revision_id, resource_id, size_bytes
)
SELECT
  EXISTS (SELECT 1 FROM valid) AS valid,
  EXISTS (SELECT 1 FROM existing) AS reused,
  COALESCE((SELECT representation_revision_id FROM snap_insert),
           (SELECT representation_revision_id FROM existing)) AS representation_revision_id,
  COALESCE((SELECT resource_id FROM snap_insert),
           (SELECT resource_id FROM existing)) AS resource_id`,
          values: [
            input.orgId, // $1
            input.objectId, // $2
            cand.type, // $3
            cand.version, // $4
            cand.bindingId, // $5
            cand.contentDigest, // $6
            SNAPSHOT_SCHEMA_VERSION, // $7
            cand.fingerprint, // $8
            preallocResourceId, // $9
            substanceKey, // $10
            newBlob.mimeDetected, // $11
            sizeBytes, // $12
            input.createdBy ?? null, // $13
            newBlob.blobId, // $14
            newBlob.storageKey, // $15
            newBlob.sha256, // $16
            representationRevisionId, // $17
            input.createdByRunId ?? null, // $18
            snapshotId, // $19
          ],
        },
        // THE PRODUCED EVENT, AT THE MINT — same transaction as the snapshot it
        // announces, guarded on the representation row the statement above
        // mints. On the REUSE arm no representation is written under this id, so
        // the guard is false and nothing is emitted: a reuse is not a mint.
        ...(mintEventOp ? [mintEventOp] : []),
      ],
    }))[2 + runLockOps.length];

    const out = capRes?.rows?.[0] as
      | {
          valid: boolean;
          reused: boolean;
          representation_revision_id: string | null;
          resource_id: string | null;
        }
      | undefined;

    if (!out || out.valid !== true) {
      // The row changed under us. Best-effort cleanup: deleteByStorageKey is
      // reachability-guarded AND grace-period-guarded (young content-addressed
      // files are kept), so a stale-retry file may survive as a disk orphan
      // until the artifact-blob-verifier's sweep reports it — the same
      // residual class createSemanticArtifact's dedupe-loser cleanup accepts
      // (cinatra#926). Retry with a fresh read.
      await blobStore
        .deleteByStorageKey({ orgId: input.orgId, storageKey: newBlob.storageKey })
        .catch(() => {});
      continue;
    }
    if (!out.representation_revision_id || !out.resource_id) {
      throw new Error("[object-content-snapshot] capture returned no representation despite a valid candidate");
    }
    return {
      representationRevisionId: String(out.representation_revision_id),
      resourceId: String(out.resource_id),
      effectiveBaseType: cand.type,
      contentDigest: cand.contentDigest,
      claimDispositionFingerprint: cand.fingerprint,
      snapshotSchemaVersion: SNAPSHOT_SCHEMA_VERSION,
      sizeBytes,
      reused: out.reused === true,
      bindingAssertionId: cand.bindingId as string,
    };
  }
  throw new StaleSnapshotCandidateError();
}


// ---------------------------------------------------------------------------
// Resolution-time capture composition (cinatra#1430 context plumbing).
//
// "Capture at RESOLUTION time": a claimed typed row can only become a context
// candidate WITH a concrete representation revision id — which it gets from a
// content snapshot. This composition runs BEFORE `resolveContextSlot` on the
// production context-resolve/finalize paths and RETURNS THE PINS (objectId →
// representationRevisionId) the resolver must use for claimed rows — the
// resolver never falls back to "latest revision" for a claimed row, so an
// older representation can never leak past a capture failure and an A→B→A
// content cycle resolves to the REUSED (correct) revision, not the newest.
//
// Policy: only rows whose winning claim dispositions allow it (pinnable AND
// snapshotPolicy 'content' — checked in SQL here and re-checked fail-closed in
// readCandidate) are candidates at all.
//
// Steady state is BATCHED (codex round-2 finding): one candidate query, one
// batched candidate-content read, one batched validated-reuse query — per-row
// work (the advisory-locked mint) happens only for rows with NO valid
// snapshot. Per-row failures (size cap, fail-closed redaction, persistent
// staleness, policy refusal) SKIP that row — a poison row never blocks the
// other candidates or the generic-artifact resolution.
// ---------------------------------------------------------------------------

import { buildOwnershipFilter } from "@/lib/derived-store-ownership";
import { readAdmissibleArtifactTypeIdsForOrg } from "./resolve-bound-artifact-type";
// NOTE the RAW `postgresSchema` at every call site: this builder escapes its own
// identifier (the binding-write-path convention), and the local `schema` const is
// ALREADY escaped — passing it would double-escape an embedded quote.
import { bindingIsCurrentWinnerSql } from "@/lib/objects/binding-write-path";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";
import {
  expandAcceptedViaSatisfies,
  sensitivePackagesSql,
  slotAcceptsItemSql,
  storedFormsForSlot,
  type InstalledExtensionDescriptor,
} from "./context-resolver";

/** Cap on candidate rows captured per slot resolution — an operational safety
 * valve against a pathological org-wide claimed-type sweep on the request
 * path. Candidates are ordered NARROWEST-SCOPE-FIRST (mirroring the
 * resolver's project < user < team < organization < workspace precedence)
 * before the cap, so truncation can only ever drop the BROADEST rows; a
 * truncation is logged. */
const CAPTURE_CANDIDATES_MAX = 500;

export interface SnapshotPin {
  objectId: string;
  representationRevisionId: string;
  /** The eligible BINDING assertion the snapshot was captured under — the
   * resolver emits the claimed row ONLY as this assertion (fail-closed on a
   * binding transition between capture and resolve). */
  semanticAssertionId: string;
}

export interface CaptureSnapshotsForContextSlotResult {
  attempted: number;
  captured: number;
  reused: number;
  skipped: number;
  /** Claimed rows pinned at an ALREADY-AUTHORED representation (the
   * writer-provenance-witnessed arm) rather than at a minted data snapshot.
   * Nothing is captured for these — the bytes already exist. */
  directPinned: number;
  /** objectId → pinned representation for the resolver's claimed-row join.
   * Either a policy-keyed content snapshot or a witnessed authored
   * representation — see the module header's CANDIDATE RULE. */
  pins: SnapshotPin[];
}

/**
 * Pin every actor-visible CLAIMED row matching the slot's accepted extensions
 * whose claim dispositions permit pinning. Mirrors the resolver's visibility CTE
 * (ownership filter + project narrowing + tombstone exclusion) restricted to rows
 * carrying an eligible BINDING whose extension is in the accepted set.
 *
 * THE CANDIDATE RULE — two disjoint arms, decided by what the row actually IS:
 *
 *   DIRECT  a claimed row of a registered isArtifact PACK type holding a
 *           representation this host's artifact writer AUTHORED (the
 *           append-only writer-provenance witness — artifact-writer-witness.ts)
 *           is pinned AT THAT REPRESENTATION. Its bytes ARE its content, not a
 *           rendering of the mutable object row, so there is nothing to
 *           snapshot: minting one would pin the metadata envelope instead of the
 *           authored work. Nothing is written for this arm at all.
 *   SNAPSHOT every other claimed row keeps the cinatra#1430 path unchanged — the
 *           policy-keyed, redaction-gated snapshot of `objects.data`, minted or
 *           keyed-reused at THIS resolution. That IS the claimant-isolation
 *           surface and it is untouched.
 *
 * WHY THE DIRECT ARM EXISTS (cinatra#2139 residual). cinatra#1868 made
 * `createSemanticArtifact` compose the binding reconcile into its creation
 * transaction, so a GENUINE FILE artifact produced on an org that HOLDS the
 * pack's claim now carries an eligible binding. Every claimed-row gate then
 * routed it through the snapshot branch, where it had no snapshot and could get
 * none worth having — so a run's own produced artifact was not context-pinnable
 * on exactly the orgs that installed the pack. The serve arm resolved this the
 * same way for the same reason (cinatra#2047 OBS-1); the three sites of the
 * context/pin path — this candidate rule, `resolveContextSlot`'s claimed-row
 * join, and both `context-selection-finalize` statements — now agree with it and
 * with each other, testing the ONE shared witness predicate.
 *
 * The two arms are EXCLUSIVE: a row taking the direct arm is removed from the
 * snapshot candidate set, so a claimed row is never pinned twice or pinned at a
 * representation the resolver did not choose. Idempotent: the direct arm writes
 * nothing, unchanged snapshot rows keyed-reuse via ONE batched query.
 */
export async function captureSnapshotsForContextSlot(input: {
  actor: ActorContext;
  slot: AgentContextSlot;
  projectId?: string;
  installedExtensions: ReadonlyArray<InstalledExtensionDescriptor>;
}): Promise<CaptureSnapshotsForContextSlotResult> {
  const out: CaptureSnapshotsForContextSlotResult = {
    attempted: 0,
    captured: 0,
    reused: 0,
    skipped: 0,
    directPinned: 0,
    pins: [],
  };
  const orgId = input.actor.organizationId;
  if (!orgId) return out; // fail-closed: no org, no candidates (resolver throws).
  if (input.slot.acceptedArtifactExtensions.length === 0) return out;
  // Mirror the resolver's projectId fail-closed gate.
  if (input.projectId !== undefined) {
    const actorProjects = input.actor.projectIds ?? [];
    if (!actorProjects.includes(input.projectId)) return out;
  }
  ensurePostgresSchema();
  const schema = q();
  const entries = input.slot.acceptedArtifactExtensions;
  const ownership = buildOwnershipFilter(input.actor);
  const params: unknown[] = [...ownership.params];
  const ph = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  // Every package an entry names. Only a slot that asks for a file form of any
  // package has to look at the rows of all packages.
  const named = entries.map((entry) => (typeof entry === "string" ? entry : entry.artifact));
  const packages = named.filter((name) => name !== undefined);
  const ofNamedPackage =
    packages.length < named.length
      ? ""
      : `
   AND b.extension = ANY(${ph(expandAcceptedViaSatisfies(packages, input.installedExtensions))}::text[])`;
  const acceptsItem = slotAcceptsItemSql(entries, input.installedExtensions, storedFormsForSlot(orgId, entries), ph, {
    extension: "k.extension",
    form: "d.file_form",
    sensitive: "k.sensitive_packages",
  });
  const orgIdPh = ph(orgId);
  const projectNarrow =
    input.projectId !== undefined ? ` AND o.project_id = ${ph(input.projectId)}` : "";
  const projectExcludeWhenUnset =
    input.projectId === undefined ? " AND o.project_id IS NULL" : "";

  // ONE STATEMENT, ONE SNAPSHOT (codex round-1 finding). The two arms were first
  // written as two queries in one round trip; without an enclosing transaction
  // those are two MVCC snapshots, so a witness landing (or a resource being
  // reclaimed) BETWEEN them could put a row in neither arm or in both — and two
  // independent LIMITs meant two independent caps rather than the one global
  // narrowest-first cap this composition documents. Both arms are now decided
  // inside a single statement over a single `claimed` CTE, with ONE ordering and
  // ONE cap, so their disjointness is a property of the row, not of timing.
  //
  //   DIRECT   pack-typed + pinnable + the binding IS the CURRENT WINNER + a
  //            witnessed representation over a live blob resource ⇒ pinned AT
  //            that representation; nothing is written.
  //   SNAPSHOT everything else the cinatra#1430 rule admitted, unchanged:
  //            pinnable + snapshotPolicy 'content' ⇒ mint-or-keyed-reuse.
  //
  // WHY `snapshotPolicy` IS NOT CONSULTED ON THE DIRECT ARM: it governs whether
  // the MUTABLE `objects.data` may be serialized into a snapshot, and this arm
  // serializes nothing — its bytes are already authored. Requiring it would
  // exclude exactly the immutable file artifacts whose registered policy is
  // deliberately 'none'.
  //
  // WHY WINNER IDENTITY, NOT ELIGIBILITY, ON THE DIRECT ARM (codex round-2
  // finding). An eligible binding is not necessarily the LIVE winner: activating
  // a claim, retiring one, or changing the object's type moves the winner at
  // once, while the binding follows only when the reconcile queue drains — and
  // because claim uniqueness is PER SCOPE, an org claim can win over a platform
  // claim with both rows still 'active', which no status check can distinguish.
  // So the direct arm re-derives the canonical winner through the same builder
  // the reconcile write path uses and requires the binding's exact (claim id,
  // generation, extension) tuple to match it. That also keeps a RETIRING claim —
  // still the winner until it is retired — correctly pinnable. The gate is NOT
  // added to the snapshot arm, whose predicate is the shipped, ratified one: the
  // same queue-lag window is part of that arm's contract and narrowing it is a
  // change to claimed-row pinning as a whole, not a detail of this one.
  // cinatra#3603: the ADMISSIBLE set for this organisation — the registered
  // artifact types PLUS its live, artifact-safe claim winners (the writer's own
  // set). The helper performs the registry warm this line used to do.
  const packTypesPh = ph(readAdmissibleArtifactTypeIdsForOrg(orgId));
  const scopeOrder = (a: string) => `(CASE
     WHEN ${a}.project_id IS NOT NULL THEN 0
     WHEN ${a}.owner_level = 'user' THEN 1
     WHEN ${a}.owner_level = 'team' THEN 2
     WHEN ${a}.owner_level = 'organization' THEN 3
     ELSE 4
   END) ASC,
  ${a}.id ASC`;
  const [candRes] = runPostgresQueriesSync({
    connectionString: conn(),
    queries: [
      {
        // `buildOwnershipFilter` emits an UNQUALIFIED `org_id` predicate written
        // for single-table reads, so (exactly as `resolveContextSlot` does) the
        // visible-object set is resolved in a CTE over `objects` ALONE first —
        // splicing it into the joined query below would crash on an ambiguous
        // column reference.
        text: `WITH visible AS (
  SELECT o.id, o.org_id, o.type, o.owner_level, o.project_id
  FROM "${schema}"."objects" o
  WHERE o.org_id = ${orgIdPh}
    AND o.deleted_at IS NULL
    AND (${ownership.sql})${projectNarrow}${projectExcludeWhenUnset}
),
claimed AS (
  SELECT v.id, v.org_id, v.type, v.owner_level, v.project_id,
         b.id AS binding_id, b.extension,
         ${sensitivePackagesSql(schema, ph, { orgId: "v.org_id", id: "v.id", type: "v.type" })} AS sensitive_packages,
         (v.type = ANY(${packTypesPh}::text[])) AS pack_typed,
         (c.dispositions->>'pinnable' = 'true') AS pinnable,
         (c.dispositions->>'snapshotPolicy' = 'content') AS content_policy,
         ${bindingIsCurrentWinnerSql(postgresSchema, {
           orgId: "v.org_id",
           objectId: "v.id",
           objectType: "v.type",
           binding: "b",
         })} AS binding_is_winner
  FROM visible v
  JOIN "${schema}"."semantic_assertion" b
    ON b.org_id = v.org_id AND b.artifact_id = v.id
   AND b.assertion_basis = 'binding' AND b.eligibility = 'eligible'${ofNamedPackage}
  JOIN "${schema}"."artifact_type_claims" c ON c.id = b.binding_claim_id
),
direct AS (
  SELECT k.id, rep.id AS rep_id, rep.mime AS file_form
  FROM claimed k
  JOIN LATERAL (
    SELECT r.id, r.revision, res.mime
    FROM "${schema}"."representation" r
    JOIN "${schema}"."resource" res
      ON res.id = r.resource_id AND res.org_id = r.org_id AND res.kind = 'blob'
    WHERE r.org_id = k.org_id AND r.artifact_id = k.id
      AND ${artifactWriterWitnessExistsSql(schema, {
        orgId: "r.org_id",
        artifactId: "r.artifact_id",
        representationRevisionId: "r.id",
      })}
    ORDER BY r.revision DESC, r.id DESC
    LIMIT 1
  ) rep ON true
  WHERE k.pack_typed AND k.pinnable AND k.binding_is_winner
)
SELECT k.id AS object_id, k.binding_id, d.rep_id AS direct_rep_id
FROM claimed k
LEFT JOIN direct d ON d.id = k.id
WHERE (d.rep_id IS NOT NULL OR (k.pinnable AND k.content_policy))
  AND ${acceptsItem}
ORDER BY ${scopeOrder("k")}
LIMIT ${CAPTURE_CANDIDATES_MAX}`,
        values: params,
      },
    ],
  });

  const candidateRows = (candRes?.rows ?? []) as Array<{
    object_id: string;
    binding_id: string;
    direct_rep_id: string | null;
  }>;
  if (candidateRows.length === CAPTURE_CANDIDATES_MAX) {
    console.warn(
      `[object-content-snapshot] capture candidate set truncated at ${CAPTURE_CANDIDATES_MAX} rows for org ${orgId} — broadest-scope rows dropped first`,
    );
  }

  const ids: string[] = [];
  for (const row of candidateRows) {
    if (row.direct_rep_id) {
      out.directPinned += 1;
      out.pins.push({
        objectId: String(row.object_id),
        representationRevisionId: String(row.direct_rep_id),
        semanticAssertionId: String(row.binding_id),
      });
    } else {
      ids.push(String(row.object_id));
    }
  }
  if (ids.length === CAPTURE_CANDIDATES_MAX) {
    console.warn(
      `[object-content-snapshot] capture candidate set truncated at ${CAPTURE_CANDIDATES_MAX} rows for org ${orgId} — broadest-scope rows dropped first`,
    );
  }
  if (ids.length === 0) return out;

  // 2. ONE batched content read for all candidates (row + binding + claim).
  const [batchRes] = runPostgresQueriesSync({
    connectionString: conn(),
    queries: [
      {
        text: `SELECT o.id, o.type, o.version, o.data,
  ab.id AS binding_id, ab.binding_claim_id, ab.binding_generation, ab.extension,
  c.dispositions AS claim_dispositions
FROM "${schema}"."objects" o
LEFT JOIN "${schema}"."semantic_assertion" ab
  ON ab.org_id = o.org_id AND ab.artifact_id = o.id
   AND ab.assertion_basis = 'binding' AND ab.eligibility <> 'archived'
LEFT JOIN "${schema}"."artifact_type_claims" c
  ON c.id = ab.binding_claim_id
WHERE o.org_id = $1 AND o.id = ANY($2::text[]) AND o.deleted_at IS NULL`,
        values: [orgId, ids],
      },
    ],
  });
  type BatchRow = {
    id: string;
    type: string;
    version: number | string;
    data: unknown;
    binding_id: string | null;
    binding_claim_id: string | null;
    binding_generation: number | string | null;
    extension: string | null;
    claim_dispositions: unknown;
  };
  const contentRows = (batchRes?.rows ?? []) as BatchRow[];

  // 3. JS-side per-row derivation (digest + fingerprint) with the SAME
  // fail-closed gates the capture primitive applies (redaction, size,
  // policy) — a failing row is skipped and gets NO pin, so it is NOT
  // resolvable through any older representation.
  type Derived = {
    objectId: string;
    type: string;
    version: number;
    bindingId: string;
    contentDigest: string;
    fingerprint: string;
  };
  const derived: Derived[] = [];
  for (const row of contentRows) {
    out.attempted += 1;
    try {
      if (row.binding_id == null) throw new SnapshotPolicyError("binding vanished");
      const parsedDisp = parseClaimDispositions(row.claim_dispositions ?? {});
      if (!parsedDisp.ok || parsedDisp.dispositions.pinnable !== true || parsedDisp.dispositions.snapshotPolicy !== "content") {
        throw new SnapshotPolicyError(`claim ${row.binding_claim_id} policy forbids snapshots`);
      }
      const normalized = canonicalJSONStringify(row.data ?? {});
      const sizeBytes = Buffer.byteLength(normalized, "utf8");
      if (sizeBytes > SNAPSHOT_MAX_BYTES) throw new SnapshotTooLargeError(sizeBytes);
      assertSnapshotDataClean(JSON.parse(normalized));
      derived.push({
        objectId: String(row.id),
        type: String(row.type),
        version: Number(row.version),
        bindingId: String(row.binding_id),
        contentDigest: sha256(normalized),
        fingerprint: computeClaimDispositionFingerprint({
          bindingClaimId: row.binding_claim_id ?? null,
          bindingGeneration: row.binding_generation == null ? null : Number(row.binding_generation),
          extension: row.extension ?? null,
          dispositions: row.claim_dispositions ?? null,
        }),
      });
    } catch (err) {
      out.skipped += 1;
      const name = err instanceof Error ? err.name : "Error";
      console.warn(
        `[object-content-snapshot] capture skipped for object ${row.id} (org ${orgId}): ${name}`,
      );
    }
  }
  if (derived.length === 0) return out;

  // 4. ONE batched validated-reuse query: for each derived key, an existing
  // snapshot whose object row STILL matches (version/type/binding) and whose
  // resource chain is ALIVE. Rows that hit here need no further work.
  const [reuseRes] = runPostgresQueriesSync({
    connectionString: conn(),
    queries: [
      {
        text: `SELECT k.object_id, s.representation_revision_id
FROM unnest($2::text[], $3::text[], $4::text[], $5::int[], $6::text[], $7::text[])
  AS k(object_id, content_digest, effective_base_type, version, binding_id, fingerprint)
JOIN "${schema}"."object_content_snapshots" s
  ON s.org_id = $1 AND s.object_id = k.object_id
 AND s.content_digest = k.content_digest
 AND s.effective_base_type = k.effective_base_type
 AND s.snapshot_schema_version = $8
 AND s.claim_disposition_fingerprint = k.fingerprint
JOIN "${schema}"."objects" o
  ON o.id = k.object_id AND o.org_id = $1 AND o.deleted_at IS NULL
 AND o.type = k.effective_base_type AND o.version = k.version
JOIN "${schema}"."semantic_assertion" ab
  ON ab.org_id = $1 AND ab.artifact_id = o.id AND ab.id = k.binding_id
 AND ab.assertion_basis = 'binding' AND ab.eligibility <> 'archived'
JOIN "${schema}"."representation" rep
  ON rep.id = s.representation_revision_id AND rep.org_id = s.org_id
JOIN "${schema}"."resource" res
  ON res.id = rep.resource_id AND res.org_id = rep.org_id`,
        values: [
          orgId,
          derived.map((d) => d.objectId),
          derived.map((d) => d.contentDigest),
          derived.map((d) => d.type),
          derived.map((d) => d.version),
          derived.map((d) => d.bindingId),
          derived.map((d) => d.fingerprint),
          SNAPSHOT_SCHEMA_VERSION,
        ],
      },
    ],
  });
  const reusedByObject = new Map<string, string>();
  for (const row of (reuseRes?.rows ?? []) as Array<{ object_id: string; representation_revision_id: string }>) {
    reusedByObject.set(String(row.object_id), String(row.representation_revision_id));
  }

  // 5. Mint (advisory-locked) ONLY for rows with no valid snapshot.
  for (const d of derived) {
    const reusedRep = reusedByObject.get(d.objectId);
    if (reusedRep) {
      out.reused += 1;
      out.pins.push({
        objectId: d.objectId,
        representationRevisionId: reusedRep,
        semanticAssertionId: d.bindingId,
      });
      continue;
    }
    try {
      const snap = await captureObjectContentSnapshot({ orgId, objectId: d.objectId });
      if (!snap) {
        out.skipped += 1; // row died/unclaimed between the batch read and the capture.
      } else {
        if (snap.reused) out.reused += 1;
        else out.captured += 1;
        out.pins.push({
          objectId: d.objectId,
          representationRevisionId: snap.representationRevisionId,
          semanticAssertionId: snap.bindingAssertionId,
        });
      }
    } catch (err) {
      out.skipped += 1;
      const name = err instanceof Error ? err.name : "Error";
      console.warn(
        `[object-content-snapshot] capture skipped for object ${d.objectId} (org ${orgId}): ${name}`,
      );
    }
  }
  return out;
}
