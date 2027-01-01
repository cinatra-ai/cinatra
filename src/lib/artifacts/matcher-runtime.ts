import "server-only";
import { isSkillNotInstalled, runSkillEntry } from "@cinatra-ai/skills/run-skill";
import { z } from "zod";
// cinatra#1891 DEFECT-3: the mime→extension helpers come from the pure
// attachment decision module (NOT the heavy @cinatra-ai/llm index) so they are
// cheap to load here and resolve to the REAL implementation in tests (no mock) —
// the same helpers the attachment resolver ports use.
import {
  extensionForIngestibleMime,
  filenameExtensionMatchesMime,
} from "@cinatra-ai/llm/attachment-capability";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import {
  getPostgresConnectionString,
  ensurePostgresSchema,
  postgresSchema,
} from "@/lib/database";
import type { ActorContext } from "@/lib/authz/actor-context";

// ---------------------------------------------------------------------------
// Async LLM artifact matcher.
//
// The deterministic producer-assertion path types agent-produced
// artifacts at creation. THIS worker is the fallback for everything
// else: an upload / non-agent artifact gets an LLM matcher pass per
// candidate artifact-extension whose `accepts.file` MIME set matches,
// and a confident match writes a `matcher`-asserted draft. The
// default-floor invariant holds throughout (a blocked or absent matcher
// leaves the artifact default-typed — never typeless).
//
// Runtime hardening:
//   - orphan-assertion guard: authoritative read FIRST; absent ⇒
//     clean exit, no LLM / no assert;
//   - runtime-unconfigured ⇒ structured log + skip (no crash);
//   - skill trust anchor: the matcher skill is the RESOLVED TARGET of the
//     artifact extension's declared `role:"matcher"` dependency edge
//     (cinatra#2090 S3), or — for an extension whose bundle has not been
//     extracted yet — belongs to the extension's own package;
//   - frontmatter-stripped system prompt;
//   - declaredToolboxIds:[] (no MCP tools in a classifier);
//   - strict Zod re-parse of the LLM response (confidence 0..1);
//   - assertSemanticType blockedByPrecedence ⇒ expected no-op;
//   - boot-order resilience: on a catalog miss for the owning artifact
//     package, run a one-shot co-located skill registration for that
//     package then retry the lookup.
// ---------------------------------------------------------------------------

const conn = (): string => getPostgresConnectionString();
const q = (): string => postgresSchema.replaceAll('"', '""');

// The retired generic host object-type id (epic #1785). NO artifact row carries
// it any more — every row is minted with its exact declared type. The matcher's
// authoritative read USED to key on it, which is precisely why the chassis went
// dormant (the read matched nothing). It is kept ONLY as a defensive exclusion
// so a stray legacy row can never be classified. cinatra#1891 re-keys the read
// to `data->>'artifactType' = 'file'` on any REGISTERED artifact type.
const RETIRED_GENERIC_ARTIFACT_TYPE = "@cinatra-ai/artifact:object";

/**
 * A TRANSIENT failure inside the matcher worker (LLM provider hiccup, a DB
 * read/write blip). Thrown out of `runArtifactMatch` so BullMQ retries the job
 * per `ARTIFACT_MATCH_RETRY_POLICY` (cinatra#1891 scope 6 — honest retry). This
 * is the ONLY error class that escapes the top-level boundary; terminal
 * conditions (no runtime configured, orphaned row, a malformed LLM response)
 * resolve cleanly and are never retried.
 */
export class MatcherRetryableError extends Error {
  readonly retryable = true as const;
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "MatcherRetryableError";
  }
}

function isRetryable(err: unknown): err is MatcherRetryableError {
  return (
    err instanceof MatcherRetryableError ||
    (typeof err === "object" && err !== null && (err as { retryable?: unknown }).retryable === true)
  );
}
// Raised from 8 to 24 because matcher-classified artifact extensions
// can overlap on text/markdown / application/pdf / text/plain; with
// cap=8 the matcher would silently skip later-registered candidates
// after the cap is reached, making per-artifact classification
// order-dependent. 24 = 8 × 3 — comfortable headroom for roughly
// 15–20 installed artifact extensions. A hard per-extension budget
// guard belongs in separate runtime hardening.
const MAX_CANDIDATES = 24;

/** Matcher worker actor context. A System principal anchored to the
 *  artifact's org satisfies `requireActorFrame`'s ALS requirement (the
 *  LLM runtime itself is resolved separately via
 *  `resolveConfiguredLlmRuntime`). Org-anchored so every downstream
 *  scope-filtered read stays tenant-correct. */
export function buildArtifactMatcherActorContext(input: {
  orgId: string;
}): ActorContext {
  return {
    principalType: "System",
    principalId: "artifact-matcher",
    organizationId: input.orgId,
    teamIds: [],
    projectIds: [],
    authSource: "worker",
    policyVersion: "v2",
  };
}

export type ArtifactMatchJobPayload = {
  orgId: string;
  artifactId: string;
  representationRevisionId: string;
  /** Provenance only — the producer path already ran at creation; the
   *  matcher does not re-derive producer assertions. */
  createdByRunId?: string | null;
};

type AuthoritativeArtifact = {
  digest: string;
  mime: string;
  originKind: string;
  storageKey: string;
  /** The row's EXACT declared object type (`objects.type`). cinatra#1891: the
   *  read no longer keys on the retired generic type — it returns whatever
   *  registered artifact type the row was minted with, and the caller validates
   *  registration against the in-memory registry. */
  type: string;
  /** The persisted `representation.classifier_signals` blob (or null). Consumed
   *  by the matcher prompt (cinatra#1891 scope 2). */
  classifierSignals: ClassifierSignalsForPrompt | null;
};

/** The subset of `ClassifierSignals` the matcher prompt renders. Parsed
 *  defensively from the persisted jsonb — never trusted structurally (the write
 *  path already strict-validated it, but a hand-edited row must not crash the
 *  worker). */
type ClassifierSignalsForPrompt = {
  chatContext?: { messages?: Array<{ role?: string; content?: string }> };
  produces?: Array<{ extension?: string }>;
  upload?: {
    filename?: string;
    declaredMime?: string;
    originKind?: string;
    parentType?: string;
  };
};

/** Resolve the `filename` for the matcher's LLM attachment so it carries a
 *  provider-recognized extension. A provider may derive the file FORMAT from
 *  the filename extension; an extensionless name (the matcher previously sent none → the resolver fell
 *  back to the bare artifact UUID) is a deterministic 400 (cinatra#1891
 *  DEFECT-3). Preference order:
 *    1. the persisted upload filename when its extension MATCHES the
 *       authoritative mime (a genuine classifier signal — keep it verbatim);
 *    2. that persisted name with the mime-derived extension APPENDED — used when
 *       the persisted name is extensionless OR carries an extension for a
 *       DIFFERENT mime (a `report.pdf` on text/markdown bytes must NOT reach the
 *       provider as `.pdf`, or markdown is parsed under PDF format detection;
 *       appending `.md` makes the TRAILING extension match the bytes);
 *    3. a synthesized `<artifactId><ext>` from the authoritative mime.
 *  When the extension table knows no extension for the authoritative mime
 *  (`ext === null`) we do NOT invent an extension — fall back to the persisted name or bare id
 *  unchanged (that attachment would degrade to the not-readable manifest at the
 *  resolver anyway). `extensionForMime` / `extensionMatchesMime` are injected
 *  (the real `@cinatra-ai/llm` extension helpers at the call site) so the
 *  contract test drives the SAME extension table, not a local copy. */
function resolveMatcherAttachmentFilename(args: {
  artifactId: string;
  mime: string;
  persistedFilename: string | undefined;
  extensionForMime: (mime: string) => string | null;
  extensionMatchesMime: (filename: string, mime: string) => boolean;
}): string {
  const persisted = args.persistedFilename?.trim();
  if (persisted && args.extensionMatchesMime(persisted, args.mime)) {
    return persisted.slice(0, 200);
  }
  const ext = args.extensionForMime(args.mime);
  if (persisted && ext) {
    return `${persisted.slice(0, 180)}${ext}`;
  }
  if (ext) {
    return `${args.artifactId}${ext}`;
  }
  return persisted ? persisted.slice(0, 200) : args.artifactId;
}

// Test-only exports of the pure matching helpers (mime normalization /
// wildcard / both trust anchors). Not part of the production surface.
export const __test = {
  normalizeMime: (m: string) => normalizeMime(m),
  mimeMatches: (a: string, x: string) => mimeMatches(a, x),
  skillPackageOwned: (s: SkillEntry, id: string, e: string) => skillPackageOwned(s, id, e),
  skillMatchesResolvedEdge: (
    s: SkillEntry,
    id: string,
    r: { skillId: string; packageName: string } | null,
  ) => skillMatchesResolvedEdge(s, id, r),
  renderClassifierSignalsForPrompt: (s: ClassifierSignalsForPrompt | null) =>
    renderClassifierSignalsForPrompt(s),
  parseClassifierSignals: (raw: unknown) => parseClassifierSignals(raw),
  resolveMatcherAttachmentFilename,
};

/** Slugify mirroring `@cinatra-ai/agents` store.slugify — inlined (3
 *  lines, not worth a cross-package edge). Only used as the COMPAT
 *  fallback trust check (`packageSlug === slugify(extPackageName)`);
 *  the primary check is the exact `packageName` equality. */
function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-+|-+$)/g, "");
}

/** Normalize a MIME for matching: lowercase + strip `;...` params +
 *  trim. `text/plain; charset=utf-8` ⇒ `text/plain`. */
function normalizeMime(m: string): string {
  const semi = m.indexOf(";");
  return (semi >= 0 ? m.slice(0, semi) : m).trim().toLowerCase();
}

// Match an authoritative mime against one `accepts.file.mimeTypes`
// entry. Supports exact, subtype-wildcard ("image/" + star), and the
// "star/star" any-type wildcard. (Plain `//` comments here on purpose
// — a JSDoc block must not contain a literal star-slash.)
function mimeMatches(authoritative: string, accept: string): boolean {
  const a = normalizeMime(authoritative);
  const x = normalizeMime(accept);
  if (x === "*/*") return true;
  if (x === a) return true;
  if (x.endsWith("/*")) {
    const prefix = x.slice(0, -1); // "image/"
    return a.startsWith(prefix);
  }
  return false;
}

/** Best-effort parse of the persisted `classifier_signals` jsonb into the
 *  prompt-facing subset. Returns null on any shape surprise (the write path
 *  strict-validated it, but a hand-edited/legacy row must never crash the
 *  worker). */
function parseClassifierSignals(raw: unknown): ClassifierSignalsForPrompt | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  return obj as ClassifierSignalsForPrompt;
}

/** Org-scoped authoritative read (cinatra#1891 scope 1). Joins
 *  representation→resource→artifact_blobs→objects. Keys on ANY FILE-FORM
 *  artifact row (`data->>'artifactType' = 'file'`) that is not tombstoned — NO
 *  longer on the retired generic type (which matched nothing, keeping the
 *  chassis dormant). The retired generic id is kept as a DEFENSIVE exclusion.
 *  Registration of the row's declared type is validated by the caller against
 *  the in-memory registry AFTER `registerAllObjectTypes`. Also selects the
 *  persisted `classifier_signals` (scope 2) and the row's `type` (scope 4).
 *
 *  Returns null when the row is absent (orphan-assertion guard). THROWS
 *  `MatcherRetryableError` on a DB read error — a transient DB blip must retry
 *  the job, not be silently swallowed into a permanent no-classify (scope 6). */
function readAuthoritative(
  payload: ArtifactMatchJobPayload,
): AuthoritativeArtifact | null {
  const schema = q();
  let res;
  try {
    // `ensurePostgresSchema` is INSIDE the retryable try: on a cold worker whose
    // DB is momentarily unreachable, the schema-bootstrap DDL throws — that is a
    // TRANSIENT DB failure and must retry (cinatra#1891 scope 6), not fall to the
    // top-level non-retryable catch and silently complete the job.
    ensurePostgresSchema();
    [res] = runPostgresQueriesSync({
      connectionString: conn(),
      queries: [
        {
          text: `SELECT b.sha256 AS digest, r.mime AS mime,
       b.storage_key AS storage_key,
       o.type AS object_type,
       (o.data->>'originKind') AS origin_kind,
       rep.classifier_signals AS classifier_signals
FROM "${schema}"."representation" rep
JOIN "${schema}"."resource" r
  ON r.id = rep.resource_id AND r.org_id = rep.org_id
JOIN "${schema}"."artifact_blobs" b
  ON b.id = (r.metadata->>'blobId') AND b.org_id = r.org_id
JOIN "${schema}"."objects" o
  ON o.id = rep.artifact_id AND o.org_id = rep.org_id
WHERE rep.id = $1 AND rep.artifact_id = $2 AND rep.org_id = $3
  AND r.kind = 'blob'
  AND (o.data->>'artifactType') = 'file'
  AND o.type <> $4
  AND o.deleted_at IS NULL
LIMIT 1`,
          values: [
            payload.representationRevisionId,
            payload.artifactId,
            payload.orgId,
            RETIRED_GENERIC_ARTIFACT_TYPE,
          ],
        },
      ],
    });
  } catch (err) {
    throw new MatcherRetryableError(
      `authoritative read failed for ${payload.artifactId}`,
      err,
    );
  }
  const row = res?.rows?.[0] as
    | {
        digest?: string;
        mime?: string;
        storage_key?: string;
        object_type?: string;
        origin_kind?: string;
        classifier_signals?: unknown;
      }
    | undefined;
  if (!row?.digest || !row.mime || !row.storage_key || !row.object_type) return null;
  return {
    digest: row.digest,
    mime: row.mime,
    storageKey: row.storage_key,
    type: row.object_type,
    originKind: row.origin_kind || "upload",
    classifierSignals: parseClassifierSignals(row.classifier_signals),
  };
}

/** Pre-assert liveness re-check. The authoritative read happens BEFORE
 *  the (potentially slow) LLM call; an artifact can be tombstoned in
 *  that window. Re-checking `objects.deleted_at IS NULL` immediately
 *  before `assertSemanticType` shrinks the TOCTOU window to ~µs. The
 *  residual race (tombstone commits between this check and the
 *  assertion's own locked tx) is bounded and low-harm: a matcher DRAFT
 *  on a just-tombstoned artifact is precedence-irrelevant and
 *  GC-reclaimed. The complete fix is a locked-transaction conditional
 *  assert. */
function objectStillLive(orgId: string, artifactId: string): boolean {
  try {
    const schema = q();
    const [res] = runPostgresQueriesSync({
      connectionString: conn(),
      queries: [
        {
          text: `SELECT 1 FROM "${schema}"."objects"
WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL
LIMIT 1`,
          values: [artifactId, orgId],
        },
      ],
    });
    return Boolean(res?.rows && res.rows.length > 0);
  } catch {
    // On a read error, be conservative: do NOT assert (skip). This liveness
    // re-check is a TOCTOU narrowing, not the authoritative read — a transient
    // blip here safely degrades to "skip the assert" rather than retrying the
    // whole (already-classified) job.
    return false;
  }
}

// ---------------------------------------------------------------------------
// cinatra#3118 — the BATCHED classification contract.
//
// Until this slice the matcher issued ONE `runResolvedDeterministicLlmTask`
// call PER CANDIDATE: ten calls to classify one markdown upload with the
// current seed packs, each re-sending the same attachment. Now every surviving
// candidate's rubric is composed into ONE delimited, attributed request and the
// model answers with one verdict entry per candidate IDENTITY.
//
// The identity is `(extension, matcherSkillId)` — the CANDIDATE, not the kind —
// so a package declaring three matcher skills is still evaluated three times
// inside the single call. Evaluation is independent multi-label: any number of
// entries may come back `matches: true`, and none of them ranks the others.
// ---------------------------------------------------------------------------

/** ONE verdict entry, parsed on its own so a single bad entry never costs the
 *  others their verdict (criterion 3). */
const matcherVerdictSchema = z
  .object({
    extension: z.string(),
    matcherSkillId: z.string(),
    matches: z.boolean(),
    confidence: z.number().min(0).max(1),
    rationale: z.string().optional(),
  })
  .strict();

/** The response ENVELOPE. Entries stay `unknown` here on purpose: the envelope
 *  parse decides only whether the response is readable AT ALL (a whole-response
 *  failure is terminal and best-effort, exactly as before), while each entry is
 *  validated separately below. */
const batchedMatcherResponseSchema = z
  .object({ verdicts: z.array(z.unknown()) })
  .strict();

/** The JSON schema handed to the provider. `required` lists EVERY key at BOTH
 *  levels — the OpenAI strict `json_schema` rule (cinatra#1891 walk-2
 *  DEFECT-2), which now has a nested object to honour it in as well. */
const BATCHED_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["extension", "matcherSkillId", "matches", "confidence", "rationale"],
        properties: {
          extension: { type: "string" },
          matcherSkillId: { type: "string" },
          matches: { type: "boolean" },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          rationale: { type: "string" },
        },
      },
    },
  },
} as const;

/** Per-candidate rubric byte budget, the clamp MARKER INCLUDED: a composed
 *  rubric body can never exceed this, so `MAX_CANDIDATES` x this is a true
 *  bound on rubric COMPOSITION (criterion 1) — the single-call guarantee must
 *  not be conditional on prompt size. 24 x 4000 bytes is the worst case, and
 *  the clamp log line is literally true. Mirrors the defensive clamp the
 *  signals renderer already applies. */
const RUBRIC_BODY_MAX_BYTES = 4000;
const RUBRIC_CLAMP_MARKER = "\n[rubric clamped]";

/** The composition delimiters are STRUCTURAL: they carry the candidate identity
 *  the response is keyed back onto. Batching puts every pack's rubric body into
 *  ONE request, so a body containing the delimiter opener could close its own
 *  section early and write text that reads as part of ANOTHER candidate's
 *  section — inducing a well-keyed verdict for an extension it does not own.
 *  That cross-talk did not exist while each candidate had its own call, so the
 *  opener is neutralised in every body BEFORE composition. */
const RUBRIC_DELIMITER_OPENER = /\[\[\[/g;

function neutralizeRubricDelimiters(body: string): {
  text: string;
  neutralized: number;
} {
  const hits = body.match(RUBRIC_DELIMITER_OPENER)?.length ?? 0;
  if (hits === 0) return { text: body, neutralized: 0 };
  return { text: body.replace(RUBRIC_DELIMITER_OPENER, "[ [ ["), neutralized: hits };
}

function clampRubricBody(body: string): { text: string; clamped: boolean } {
  const buf = Buffer.from(body, "utf8");
  if (buf.byteLength <= RUBRIC_BODY_MAX_BYTES) return { text: body, clamped: false };
  // The marker is paid for INSIDE the budget, never added on top of it.
  const budget = RUBRIC_BODY_MAX_BYTES - Buffer.byteLength(RUBRIC_CLAMP_MARKER, "utf8");
  // Decode the truncated buffer and drop a trailing replacement character so a
  // multi-byte codepoint is never cut in half.
  const cut = buf
    .subarray(0, budget)
    .toString("utf8")
    .replace(/\uFFFD+$/, "");
  return { text: `${cut}${RUBRIC_CLAMP_MARKER}`, clamped: true };
}

/** The candidate identity used to key the response back onto the candidate
 *  list. NUL-joined so no package name or skill id can forge another's key. */
function candidateKey(extension: string, matcherSkillId: string): string {
  return `${extension}\u0000${matcherSkillId}`;
}

/**
 * Run the LLM meaning-matcher for a freshly-created artifact. The matcher layers
 * a MEANING assertion (a `matcher` DRAFT, surfaced by the presentation resolver)
 * on top of the row's structural type — it never changes `objects.type`. Resolves
 * cleanly for every terminal / best-effort outcome; RE-THROWS only a
 * `MatcherRetryableError` (a transient DB/LLM failure) so BullMQ retries the job
 * per `ARTIFACT_MATCH_RETRY_POLICY` (cinatra#1891 scope 6).
 */
export async function runArtifactMatch(
  payload: ArtifactMatchJobPayload,
  opts: { actorContext: ActorContext },
): Promise<void> {
  // TOP-LEVEL boundary guard with HONEST retry semantics (cinatra#1891
  // scope 6). Two failure classes:
  //   - TRANSIENT (`MatcherRetryableError`: a DB read/write blip, an LLM
  //     provider hiccup) is RE-THROWN so BullMQ retries the job per
  //     `ARTIFACT_MATCH_RETRY_POLICY`. The previous chassis swallowed
  //     EVERYTHING, so the attempts/backoff the enqueue declared never
  //     actually fired — a transient failure became a permanent no-classify.
  //   - TERMINAL / non-retryable (a registry-import boom, a frontmatter parse
  //     error, any other setup throw) is logged + swallowed: retrying it would
  //     fail identically, so the row simply stays at its structural identity.
  //     Per-candidate best-effort skips (a malformed LLM response) already
  //     degrade INSIDE the impl without throwing.
  try {
    await runArtifactMatchImpl(payload, opts);
  } catch (err) {
    if (isRetryable(err)) {
      console.warn(
        `[artifact-matcher] transient failure for ${payload.artifactId} — rethrowing for BullMQ retry:`,
        err instanceof Error ? err.message : err,
      );
      throw err;
    }
    console.error(
      `[artifact-matcher] non-retryable failure for ${payload.artifactId} (structural identity stands; job NOT retried):`,
      err instanceof Error ? err.message : err,
    );
  }
}

async function runArtifactMatchImpl(
  payload: ArtifactMatchJobPayload,
  opts: { actorContext: ActorContext },
): Promise<void> {
  // 1) Authoritative read FIRST (orphan-assertion guard).
  const authoritative = readAuthoritative(payload);
  if (!authoritative) {
    console.info(
      `[artifact-matcher] ${payload.artifactId} not resolvable (tombstoned / orphaned / missing) — skipping match`,
    );
    return;
  }

  // 2) Candidate discovery via the meaning-surface channel (cinatra#1891 A3).
  const { registerAllObjectTypes } = await import(
    "@/lib/register-all-object-types"
  );
  const { objectTypeRegistry, matcherManifestRegistry } = await import(
    "@cinatra-ai/objects/registry"
  );
  registerAllObjectTypes();

  // cinatra#1891 scope 1 (registration half): the authoritative read keys on any
  // file-form row; here we require the row's OWN declared type to still be a
  // REGISTERED artifact type. A row whose definer was uninstalled after the row
  // was minted is stale — skip it (no meaning classification on a dead type).
  const ownDef = objectTypeRegistry.resolve(authoritative.type);
  if (!ownDef || !ownDef.isArtifact) {
    console.info(
      `[artifact-matcher] ${payload.artifactId} type "${authoritative.type}" is not a registered artifact type (definer uninstalled?) — skipping match`,
    );
    return;
  }

  type Candidate = {
    extPackageName: string;
    matcherSkillId: string;
    threshold: number;
  };
  const candidates: Candidate[] = [];
  let capReached = false;
  // cinatra#1891 A3: candidates come from the MEANING-SURFACE channel, NOT
  // `objectTypeRegistry.listArtifacts()`. Post-#1785 the umbrella that once
  // carried `skills.matchers` on a listable descriptor is retired and
  // `declaredTypeArtifactDescriptor` strips the matcher surface off every
  // per-type descriptor, so the old list-source was ALWAYS empty for the 13
  // matcher-declaring packs (silent no-op). The channel is populated on the
  // same bridge pass keyed by package name and IS the provenance record — only
  // a pack that DECLARED matchers is in it — so `definerOf` is no longer needed
  // (the channel key IS the owning package). The threshold is already RESOLVED
  // on the entry (manifest value or the pack default).
  for (const entry of matcherManifestRegistry.list()) {
    if (capReached) break;
    const mimeOk = entry.fileMimeTypes.some((acc) =>
      mimeMatches(authoritative.mime, acc),
    );
    if (!mimeOk) continue; // file-form only (MVP)
    const extPackageName = entry.packageName;
    const threshold = entry.matcherConfidenceThreshold;
    // cinatra#1891 scope 5: run ALL declared matchers, not just the first —
    // one candidate PER matcher skill the extension declares.
    for (const matcherSkillId of entry.matcherSkillIds) {
      if (candidates.length >= MAX_CANDIDATES) {
        console.info(
          `[artifact-matcher] candidate cap (${MAX_CANDIDATES}) reached — remaining matcher candidates skipped this run`,
        );
        capReached = true;
        break;
      }
      candidates.push({ extPackageName, matcherSkillId, threshold });
    }
  }

  // CG-4 (cinatra#661) — install-active write gate on the ACTOR-LESS matcher.
  // The candidate set above is built purely from `matcherManifestRegistry
  // .list()` (in-memory channel membership). The channel is NOT the
  // only authz: a registered-but-archived pack (a stale process whose teardown
  // never fired, or a disk descriptor lingering past an archive) could otherwise
  // receive a `matcher`-asserted semantic type. Drop any candidate whose
  // canonical install row is archived/absent-and-governed — DB-status-driven, so
  // it holds even in a process that never received the in-memory teardown.
  // Ungoverned (no-row) bundled/disk artifact types stay matchable (CG-1).
  const { isArtifactExtensionWriteAllowed } = await import(
    "./artifact-extension-access"
  );
  const allowedFlags = await Promise.all(
    candidates.map((c) => isArtifactExtensionWriteAllowed(c.extPackageName, payload.orgId)),
  );
  const gatedCandidates = candidates.filter((_, i) => allowedFlags[i]);
  const droppedCount = candidates.length - gatedCandidates.length;
  if (droppedCount > 0) {
    console.info(
      `[artifact-matcher] ${droppedCount} candidate(s) dropped (install archived/absent) for ${payload.artifactId}`,
    );
  }
  candidates.length = 0;
  candidates.push(...gatedCandidates);

  if (candidates.length === 0) {
    console.info(
      `[artifact-matcher] no MIME-matching matcher extensions for ${authoritative.mime} (${payload.artifactId}) — structural identity stands`,
    );
    return;
  }

  // cinatra#3118 criterion 6 — the PRODUCER fast path.
  //
  // An agent-emitted artifact carries an ACTIVE `assertedBy:"agent"` assertion
  // for the extension its producer declared — the authoritative row written
  // inside artifact-creation's own transaction, NOT the defensively-parsed
  // `classifier_signals` blob (which this worker tolerates being legacy or
  // hand-edited and must never treat as control flow). Precedence in
  // `assertSemanticType` is SAME-EXTENSION only and `agent` outranks `matcher`,
  // so a matcher verdict for THAT extension can only ever come back
  // `blockedByPrecedence`: it is paid for and thrown away. Drop those
  // candidates BEFORE the call.
  //
  // Candidates for OTHER extensions are NOT wasted and stay in the batch — they
  // are the alternate-meaning drafts the materializer explicitly enqueues for.
  // A read failure degrades to classifying (at worst the old wasted verdict),
  // never to skipping.
  let producerExtensions = new Set<string>();
  try {
    const { listActiveAssertions } = await import("./semantic-assertion-store");
    producerExtensions = new Set(
      listActiveAssertions(payload.orgId, payload.artifactId)
        .filter((a) => a.assertedBy === "agent")
        .map((a) => a.extension),
    );
  } catch (err) {
    console.warn(
      `[artifact-matcher] active-assertion read failed for ${payload.artifactId} — classifying every candidate:`,
      err instanceof Error ? err.message : err,
    );
  }
  if (producerExtensions.size > 0) {
    const kept = candidates.filter((c) => !producerExtensions.has(c.extPackageName));
    const droppedByProducer = candidates.length - kept.length;
    if (droppedByProducer > 0) {
      console.info(
        `[artifact-matcher] ${droppedByProducer} candidate(s) dropped before the call for ${payload.artifactId} — the producer already asserted ${[
          ...producerExtensions,
        ].join(", ")} (provably blocked by precedence)`,
      );
      candidates.length = 0;
      candidates.push(...kept);
    }
  }
  if (candidates.length === 0) {
    console.info(
      `[artifact-matcher] every candidate for ${payload.artifactId} is an extension the producer already asserted — NO classification call made`,
    );
    return;
  }

  // 3) Resolve the LLM runtime once; prefetch the installed-skills map.
  //    A THROW here is transient (provider config read / network) → retry the
  //    job. A clean `null` return is TERMINAL (no runtime configured for the
  //    org) → skip without retry (cinatra#1891 scope 6).
  let runtime;
  try {
    const { resolveConfiguredLlmRuntime } = await import(
      "@cinatra-ai/llm"
    );
    runtime = await resolveConfiguredLlmRuntime();
  } catch (err) {
    throw new MatcherRetryableError(
      "resolveConfiguredLlmRuntime threw",
      err,
    );
  }
  if (!runtime) {
    console.info(
      "[artifact-matcher] no LLM runtime configured — skipping match (structural identity stands)",
    );
    return;
  }

  // cinatra#1891 scope 2: render the persisted classifier signals (chat
  // context, upload metadata, producer `produces`) into a compact prompt block
  // the matcher sees for EVERY candidate. Composed once — it does not vary by
  // candidate.
  const signalsBlock = renderClassifierSignalsForPrompt(
    authoritative.classifierSignals,
  );

  const { listInstalledSkills, parseFrontmatter } = await import(
    "@cinatra-ai/skills"
  );
  let skillMap = await loadSkillMap(listInstalledSkills);

  const { runResolvedDeterministicLlmTask } = await import(
    "@cinatra-ai/llm"
  );
  const { buildAttachmentResolverPorts } = await import(
    "./attachment-resolver-ports"
  );
  const { assertSemanticType } = await import("./semantic-assertion-store");

  // cinatra#1891 DEFECT-3: the attachment MUST carry a filename with a
  // provider-recognized extension. A provider may derive the file format from
  // the extension; the matcher previously sent no `filename`, so the
  // resolver fell back to the bare artifact UUID and EVERY classification call
  // 400'd ("context stuffing file type … but got none"). Prefer the persisted
  // upload filename (a real signal); synthesize from the authoritative mime
  // otherwise.
  const attachmentRef = {
    artifactId: payload.artifactId,
    representationRevisionId: payload.representationRevisionId,
    digest: authoritative.digest,
    mime: authoritative.mime,
    originKind:
      authoritative.originKind as "upload" | "email_attachment" | "agent_generated" | "external_link" | "live_generator",
    filename: resolveMatcherAttachmentFilename({
      artifactId: payload.artifactId,
      mime: authoritative.mime,
      persistedFilename: authoritative.classifierSignals?.upload?.filename,
      extensionForMime: extensionForIngestibleMime,
      extensionMatchesMime: filenameExtensionMatchesMime,
    }),
  };
  const ports = buildAttachmentResolverPorts({
    orgId: payload.orgId,
    reader: { withoutPerson: "no person asks: the matcher names the type of a stored file" },
  });

  // cinatra#2090 S3 — TRUST RE-KEYING. Resolve each candidate extension's
  // declared `role:"matcher"` skill edge ONCE (a filesystem scan per candidate
  // is the same substrate the rest of the skills package uses; the candidate
  // set is capped, and the resolution is needed before the first LLM call
  // either way). An extension that has been extracted resolves to the provider
  // package that now owns its rules; an extension still shipping its bundle
  // resolves to `null` and keeps the pre-extraction package-owned anchor.
  const declaredMatcherEdge = new Map<string, { skillId: string; packageName: string } | null>();
  for (const cand of candidates) {
    if (declaredMatcherEdge.has(cand.extPackageName)) continue;
    let resolved: { skillId: string; packageName: string } | null = null;
    let emptyReason: string | null = null;
    try {
      const { resolveDeclaredSkillEdgeForPackageWithReason } = await import("@cinatra-ai/skills");
      const outcome = await resolveDeclaredSkillEdgeForPackageWithReason(
        cand.extPackageName,
        "matcher",
      );
      resolved = outcome.resolution;
      emptyReason = outcome.reason;
    } catch (err) {
      // Never fail the job on a resolution hiccup — an unresolved edge simply
      // is not trust, and the package-owned anchor still applies. The import
      // lives INSIDE the try on purpose: this must degrade, never abort the
      // classification run.
      // NOT `extension-scan-failed`: this catch also covers the dynamic import
      // and any programming error inside the resolver, so a closed token naming
      // a cause the runtime cannot know would be a diagnostic that LIES - the
      // one thing this line exists to stop. The resolver owns
      // `extension-scan-failed`; the runtime records only what it can honestly
      // say, that the resolution did not complete.
      emptyReason = "declared-edge-resolution-failed";
      console.warn(
        `[artifact-matcher] declared matcher-edge resolution failed for ${cand.extPackageName}:`,
        err instanceof Error ? err.message : err,
      );
    }
    declaredMatcherEdge.set(cand.extPackageName, resolved);
    // WHICH ARM, AND WHY THE RESOLUTION WAS EMPTY (cinatra#3091, wave 3 of
    // #3087). A proof leg read this runtime's refusal line on a booted instance
    // and could not close the question it raised: the refusal names the anchor
    // that did not hold, but nothing said which anchor was even consulted, and
    // an empty resolution said nothing about WHY it was empty. The two anchors
    // are exclusive, so that one fact decides everything downstream — and it
    // was the one fact the log did not carry. It does now, on the ordinary
    // info channel beside the refusal warnings that already live here, one line
    // per candidate package, printed whether the trust decision later holds or
    // not (a line that only appeared on failure would still leave a successful
    // boot unable to say which road it took).
    console.info(
      resolved
        ? `[artifact-matcher] trust arm for ${cand.extPackageName}: declared-edge — the pack's declared matcher edge resolved to ${resolved.skillId} (owned by ${resolved.packageName}); the manifest names ${cand.matcherSkillId}`
        : `[artifact-matcher] trust arm for ${cand.extPackageName}: package-owned — no declared matcher edge resolved (reason: ${emptyReason ?? "unknown"}); the manifest names ${cand.matcherSkillId}`,
    );
  }

  // 4) ONE batched classification for the whole candidate set (cinatra#3118).
  //
  // Trust resolution, the boot-order lazy register, the empty-body skip and
  // every refusal log below are UNCHANGED — they simply run as a PREPARATION
  // pass now, because only a trusted, non-empty rubric may enter the composed
  // request. What changes is that the surviving candidates share one call.
  type PreparedCandidate = { cand: Candidate; system: string };
  const prepared: PreparedCandidate[] = [];

  for (const cand of candidates) {
    // Trust anchor — the matcher skill is either the RESOLVED TARGET of the
    // artifact extension's declared `matcher` edge (post-extraction) or ships
    // in the extension's OWN package (pre-extraction). Boot-order resilience:
    // a catalog miss triggers a one-shot co-located registration for the
    // OWNING package, then a single map reload + retry. Post-extraction the
    // owner is the PROVIDER, so the lazy register has to target it — lazily
    // registering the artifact package would re-scan a directory that no
    // longer has a `skills/` dir at all.
    //
    // The two anchors are EXCLUSIVE, not a widening OR (codex round 1): once a
    // declared edge resolves, it is the ONLY thing that confers trust. Leaving
    // the package-owned arm live alongside it would let a stale or forged
    // catalog row keyed by the PROVIDER's skill id but owned by the ARTIFACT
    // package pass — a row that positively DISAGREES with what the declared
    // edge resolved to.
    const resolvedEdge = declaredMatcherEdge.get(cand.extPackageName) ?? null;
    const trusted = (s: SkillEntry): boolean =>
      resolvedEdge
        ? skillMatchesResolvedEdge(s, cand.matcherSkillId, resolvedEdge)
        : skillPackageOwned(s, cand.matcherSkillId, cand.extPackageName);
    const owningPackage = resolvedEdge?.packageName ?? cand.extPackageName;
    let skill = skillMap.get(cand.matcherSkillId);
    if (!skill || !trusted(skill)) {
      const reloaded = await tryLazyRegisterAndReload(
        owningPackage,
        listInstalledSkills,
      );
      if (reloaded) {
        skillMap = reloaded;
        skill = skillMap.get(cand.matcherSkillId);
      }
    }
    if (!skill) {
      console.warn(
        `[artifact-matcher] matcher skill ${cand.matcherSkillId} not in catalog (even after lazy-register) — skipping ${cand.extPackageName}`,
      );
      continue;
    }
    if (!trusted(skill)) {
      console.warn(
        `[artifact-matcher] matcher skill ${cand.matcherSkillId} is not ${
          resolvedEdge
            ? `the resolved target of ${cand.extPackageName}'s declared matcher edge (${resolvedEdge.packageName}:${resolvedEdge.skillId})`
            : `package-owned by ${cand.extPackageName}`
        } (catalog packageName "${skill.packageName}") — refusing to honor it`,
      );
      continue;
    }

    let entry: Awaited<ReturnType<typeof runSkillEntry>>;
    try {
      entry = await runSkillEntry(skill, payload.orgId);
    } catch (err) {
      if (!isSkillNotInstalled(err)) throw err;
      console.warn(
        `[artifact-matcher] matcher skill ${cand.matcherSkillId} is not installed for this organization — skipping ${cand.extPackageName}`,
      );
      continue;
    }
    const system = parseFrontmatter(entry?.content ?? skill.content).body.trim();
    if (!system) {
      console.warn(
        `[artifact-matcher] matcher skill ${cand.matcherSkillId} has empty body — skipping ${cand.extPackageName}`,
      );
      continue;
    }

    prepared.push({ cand, system });
  }

  if (prepared.length === 0) {
    console.info(
      `[artifact-matcher] no trusted, non-empty matcher rubric survived for ${payload.artifactId} — NO classification call made`,
    );
    return;
  }

  // 5) Compose ONE delimited, attributed rubric per candidate. The delimiters
  //    carry the candidate identity so the model's answer can be keyed back
  //    onto the candidate list, and each body is byte-clamped so the
  //    single-call guarantee cannot be defeated by a large skill body.
  const rubricSections: string[] = [];
  const rosterLines: string[] = [];
  prepared.forEach(({ cand, system }, i) => {
    const n = i + 1;
    const { text: safeBody, neutralized } = neutralizeRubricDelimiters(system);
    if (neutralized > 0) {
      console.warn(
        `[artifact-matcher] ${neutralized} section-delimiter opener(s) neutralised in the rubric for ${cand.extPackageName} (${cand.matcherSkillId}) before composing the batched request for ${payload.artifactId}`,
      );
    }
    const { text, clamped } = clampRubricBody(safeBody);
    if (clamped) {
      console.info(
        `[artifact-matcher] rubric for ${cand.extPackageName} (${cand.matcherSkillId}) clamped to ${RUBRIC_BODY_MAX_BYTES} bytes in the batched request for ${payload.artifactId}`,
      );
    }
    const head = `[[[CANDIDATE ${n} extension="${cand.extPackageName}" matcherSkillId="${cand.matcherSkillId}"]]]`;
    rubricSections.push(`${head}\n${text}\n[[[END CANDIDATE ${n}]]]`);
    rosterLines.push(
      `${n}. extension="${cand.extPackageName}" matcherSkillId="${cand.matcherSkillId}"`,
    );
  });

  // One call cannot carry N system prompts, so the per-candidate bodies become
  // attributed SECTIONS of one composed rubric. Scoping each rubric to its own
  // verdict reduces cross-talk between rubrics; it cannot be claimed to
  // eliminate it, which is why the response CONTRACT below — not the prompt —
  // is what the tests hold.
  const system =
    `You are the artifact meaning-matcher. One artifact is attached, and below are ${prepared.length} INDEPENDENT candidate rubrics, each delimited and attributed to one candidate identity.\n` +
    `Judge every candidate SEPARATELY and only by its own rubric. A rubric's instructions govern its OWN verdict and nothing else: never let one rubric's wording change another candidate's answer.\n` +
    `This is not a ranking. Any number of candidates may match, or none.\n\n` +
    rubricSections.join("\n\n");

  const userPrompt =
    `Classify the attached artifact against EVERY candidate below, independently. For each one decide whether the artifact is that candidate's work product.\n` +
    `Candidates (answer with exactly one verdict entry per candidate):\n` +
    `${rosterLines.join("\n")}\n\n` +
    signalsBlock +
    `Respond ONLY with JSON: {"verdicts": [{"extension": string, "matcherSkillId": string, "matches": boolean, "confidence": number between 0 and 1, "rationale": short string}]} — one entry per candidate above, echoing its extension and matcherSkillId exactly, in the same order.`;

  // cinatra#1891 scope 6, unchanged in kind: the TRANSIENT invocation failure
  // (the call itself threw) rethrows as retryable so the whole job retries; a
  // TERMINAL malformed response (the provider answered, the parse failed) is
  // best-effort. What cinatra#3118 changes is the COST of the former — a
  // provider hiccup now costs ONE attempt per job attempt, not N.
  let llmText: string;
  try {
    const result = await runResolvedDeterministicLlmTask({
      runtime,
      system,
      user: userPrompt,
      attachments: [attachmentRef],
      attachmentResolverPorts: ports,
      declaredToolboxIds: [],
      outputSchema: BATCHED_OUTPUT_SCHEMA,
      logLabel: "artifact-matcher",
      actorContext: opts.actorContext,
    });
    llmText = String(result.text ?? "{}");
  } catch (err) {
    throw new MatcherRetryableError(
      `LLM classification call failed for ${prepared.length} candidate(s) on ${payload.artifactId}`,
      err,
    );
  }

  // 6) Read the response. A whole-response failure is TERMINAL and best-effort
  //    (the row keeps its structural identity) — never retried, exactly as a
  //    malformed single response was before.
  let envelope: z.infer<typeof batchedMatcherResponseSchema>;
  try {
    envelope = batchedMatcherResponseSchema.parse(JSON.parse(llmText));
  } catch (err) {
    console.warn(
      `[artifact-matcher] batched response unreadable for ${payload.artifactId} — no candidate classified:`,
      err instanceof Error ? err.message : err,
    );
    return;
  }

  // Per-ENTRY handling (criterion 3). Every malformed shape is explicit, logged
  // and survivable: the remaining entries still apply.
  const knownCandidates = new Set(
    prepared.map((p) => candidateKey(p.cand.extPackageName, p.cand.matcherSkillId)),
  );
  const verdicts = new Map<string, z.infer<typeof matcherVerdictSchema>>();
  for (const raw of envelope.verdicts) {
    let entry: z.infer<typeof matcherVerdictSchema>;
    try {
      entry = matcherVerdictSchema.parse(raw);
    } catch (err) {
      console.warn(
        `[artifact-matcher] malformed / out-of-range verdict entry dropped for ${payload.artifactId}:`,
        err instanceof Error ? err.message : err,
      );
      continue;
    }
    const key = candidateKey(entry.extension, entry.matcherSkillId);
    if (!knownCandidates.has(key)) {
      console.warn(
        `[artifact-matcher] verdict entry names an unknown candidate (${entry.extension} / ${entry.matcherSkillId}) — dropped for ${payload.artifactId}`,
      );
      continue;
    }
    if (verdicts.has(key)) {
      console.warn(
        `[artifact-matcher] duplicate verdict entry for ${entry.extension} / ${entry.matcherSkillId} — keeping the first for ${payload.artifactId}`,
      );
      continue;
    }
    verdicts.set(key, entry);
  }

  // 7) Apply in CANDIDATE-LIST order (criterion 4) — never in response order.
  //    When two matcher skills for the same extension both pass, the FIRST
  //    assertion lands and the second is precedence-blocked, so the order is
  //    what decides which one is recorded.
  for (const { cand } of prepared) {
    const parsed = verdicts.get(candidateKey(cand.extPackageName, cand.matcherSkillId));
    if (!parsed) {
      console.info(
        `[artifact-matcher] ${cand.extPackageName} (${cand.matcherSkillId}) has no verdict entry in the batched response — treated as NO MATCH on ${payload.artifactId}`,
      );
      continue;
    }

    if (!parsed.matches || parsed.confidence < cand.threshold) {
      console.info(
        `[artifact-matcher] ${cand.extPackageName} not matched (matches=${parsed.matches} confidence=${parsed.confidence} threshold=${cand.threshold}) for ${payload.artifactId}`,
      );
      continue;
    }

    // Re-check the object is still live right before asserting (it may
    // have been tombstoned during the LLM call). Skip the assert if
    // not.
    if (!objectStillLive(payload.orgId, payload.artifactId)) {
      console.info(
        `[artifact-matcher] ${payload.artifactId} tombstoned during classification — skipping ${cand.extPackageName} assertion`,
      );
      continue;
    }

    // The matcher write is a DRAFT (the store maps `assertedBy:"matcher"` →
    // `draft` eligibility) — it surfaces via the presentation resolver, never
    // by mutating `objects.type` (cinatra#1891 scope 8). A blocked-by-precedence
    // outcome is the EXPECTED no-op when a producer/user/authoring assertion
    // already exists. A THROW here is a transient DB write failure → rethrow as
    // retryable so the whole job retries rather than silently dropping the
    // classification (cinatra#1891 scope 6).
    let outcome;
    try {
      outcome = assertSemanticType({
        orgId: payload.orgId,
        artifactId: payload.artifactId,
        extension: cand.extPackageName,
        assertedBy: "matcher",
        confidence: parsed.confidence,
      });
    } catch (err) {
      throw new MatcherRetryableError(
        `assertSemanticType failed for ${cand.extPackageName} on ${payload.artifactId}`,
        err,
      );
    }
    console.info(
      outcome.inserted
        ? `[artifact-matcher] asserted ${cand.extPackageName} (matcher draft, conf=${parsed.confidence}) on ${payload.artifactId}`
        : `[artifact-matcher] ${cand.extPackageName} blocked by precedence on ${payload.artifactId} — expected no-op (producer/user/authoring already asserted)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Classifier-signals prompt renderer (cinatra#1891 scope 2).
//
// Turns the persisted `representation.classifier_signals` blob into a compact,
// human-readable block spliced into the matcher's user prompt. Bounded (a fixed
// number of short lines) so a large signals blob cannot dominate the prompt.
// Returns "" when there is nothing useful to say — the prompt then reads exactly
// as it did before signals existed.
// ---------------------------------------------------------------------------
function renderClassifierSignalsForPrompt(
  signals: ClassifierSignalsForPrompt | null,
): string {
  if (!signals || typeof signals !== "object") return "";
  const lines: string[] = [];

  const upload = signals.upload;
  if (upload && typeof upload === "object") {
    if (typeof upload.filename === "string" && upload.filename.trim()) {
      lines.push(`filename: ${upload.filename.trim().slice(0, 200)}`);
    }
    if (typeof upload.declaredMime === "string" && upload.declaredMime.trim()) {
      lines.push(`declared type: ${upload.declaredMime.trim().slice(0, 100)}`);
    }
    if (typeof upload.parentType === "string" && upload.parentType.trim()) {
      lines.push(`attached to: ${upload.parentType.trim().slice(0, 100)}`);
    }
    if (typeof upload.originKind === "string" && upload.originKind.trim()) {
      lines.push(`origin: ${upload.originKind.trim().slice(0, 60)}`);
    }
  }

  // Producer `produces` — the extension(s) the emitting run declared it produces
  // (scope 3 persists these). A strong hint about the intended meaning.
  if (Array.isArray(signals.produces)) {
    const exts = signals.produces
      .map((p) => (p && typeof p.extension === "string" ? p.extension.trim() : null))
      .filter((e): e is string => !!e)
      // Clamp EACH extension (not just the count): the write path byte-caps a
      // normally-composed row, but this renderer is the DEFENSIVE reader for a
      // hand-edited / legacy jsonb row, so a single multi-megabyte extension
      // string must not balloon the prompt (cinatra#1891 — a real per-string
      // bound, mirroring the upload/chat clamps above).
      .map((e) => e.slice(0, 200))
      .slice(0, 8);
    if (exts.length > 0) {
      lines.push(`producer declared it produces: ${exts.join(", ")}`);
    }
  }

  // Recent chat context — role-tagged, short. The upstream stripper already
  // capped these; re-clamp defensively.
  const messages = signals.chatContext?.messages;
  if (Array.isArray(messages) && messages.length > 0) {
    const rendered = messages
      .filter((m) => m && typeof m.content === "string" && m.content.trim())
      .slice(-3)
      .map((m) => {
        const role = m.role === "assistant" ? "assistant" : "user";
        return `  ${role}: ${String(m.content).trim().slice(0, 400)}`;
      });
    if (rendered.length > 0) {
      lines.push(`recent conversation context:\n${rendered.join("\n")}`);
    }
  }

  if (lines.length === 0) return "";
  return (
    `Context signals gathered when this artifact was created (use as supporting evidence, not proof):\n` +
    lines.join("\n") +
    `\n\n`
  );
}

type SkillEntry = {
  name?: string;
  packageId?: string;
  id: string;
  packageName: string;
  packageSlug: string;
  content: string;
};

async function loadSkillMap(
  listInstalledSkills: () => Promise<unknown[]>,
): Promise<Map<string, SkillEntry>> {
  const map = new Map<string, SkillEntry>();
  try {
    const skills = (await listInstalledSkills()) as SkillEntry[];
    for (const s of skills) {
      if (s && typeof s.id === "string") map.set(s.id, s);
    }
  } catch (err) {
    console.warn(
      "[artifact-matcher] listInstalledSkills failed — empty skill map:",
      err instanceof Error ? err.message : err,
    );
  }
  return map;
}

/** Package-owned trust: the matcher skill ships in the artifact
 *  extension's OWN package. BOTH halves must be same-package — the declared
 *  skill ID's namespace AND the catalog row's owner. Primary check is exact
 *  `packageName` equality; the slugified `packageSlug` is only a COMPAT
 *  fallback (never compare the slug raw against `@scope/pkg`).
 *
 *  The ID half matters as much as the row half (codex round 2): a MIGRATED
 *  artifact's manifest names a FOREIGN provider id, so if its declared edge
 *  fails to resolve — provider missing, tombstoned, ambiguous, or a transient
 *  scan failure — a stale or forged catalog row registered under that foreign
 *  id but OWNED by the artifact package would otherwise satisfy this anchor.
 *  Requiring the id to be self-namespaced keeps this anchor to exactly what it
 *  was built for: a bundle that genuinely ships inside the artifact.
 *
 *  This is the PRE-EXTRACTION anchor. It stays for exactly as long as a
 *  pinned artifact extension still SHIPS its matcher bundle: cinatra#2090's
 *  migration is rolling, one extension repo at a time, so during the wave the
 *  fleet holds both shapes at once. An extension that has been extracted no
 *  longer satisfies it (its matcher skill is owned by the provider package),
 *  which is precisely why the declared-edge anchor below exists. */
function skillPackageOwned(
  skill: SkillEntry,
  matcherSkillId: string,
  extPackageName: string,
): boolean {
  const idNamespace = matcherSkillId.split(":")[0] ?? "";
  const idIsSelfNamespaced =
    idNamespace === extPackageName || idNamespace === slugify(extPackageName);
  if (!idIsSelfNamespaced) return false;
  if (skill.packageName === extPackageName) return true;
  return skill.packageSlug === slugify(extPackageName);
}

/**
 * DECLARED-EDGE trust (cinatra#2090 S3): the matcher skill is honoured because
 * it is the RESOLVED TARGET of the artifact extension's own declared
 * `role:"matcher"` dependency edge — revision-pinned by whatever the install
 * closure materialized on disk — not because of where it happens to live.
 *
 * Fail-CLOSED and deliberately strict: BOTH the catalog id AND the owning
 * package of the catalog row must equal what the edge resolved to. Checking
 * the id alone would let a same-named row registered by some other package
 * satisfy a declared edge, which is the exact substitution the anchor exists
 * to refuse. A `null` resolution (no such edge declared, provider missing,
 * tombstoned, ambiguous, or not a one-bundle skill package) is NOT trust.
 */
function skillMatchesResolvedEdge(
  skill: SkillEntry,
  matcherSkillId: string,
  resolved: { skillId: string; packageName: string } | null,
): boolean {
  if (!resolved) return false;
  if (resolved.skillId !== matcherSkillId) return false;
  return (
    skill.packageName === resolved.packageName ||
    skill.packageSlug === slugify(resolved.packageName)
  );
}

/** Boot-order resilience: the dev/boot extension scan is
 *  fire-and-forget, so a first artifact-create right after restart can
 *  run the matcher before the owning package's co-located skills are
 *  registered. On a catalog miss, run a ONE-SHOT co-located
 *  registration for just that package, then reload the map once.
 *  Returns the reloaded map on success, or null when the package dir
 *  could not be located / registration produced nothing. */
async function tryLazyRegisterAndReload(
  extPackageName: string,
  listInstalledSkills: () => Promise<unknown[]>,
): Promise<Map<string, SkillEntry> | null> {
  try {
    const { registerArtifactExtensionSkillsForPackage } = await import(
      "@/lib/extensions-dev-watcher"
    );
    const n = await registerArtifactExtensionSkillsForPackage(extPackageName);
    if (n <= 0) return null;
    return await loadSkillMap(listInstalledSkills);
  } catch (err) {
    console.warn(
      `[artifact-matcher] lazy skill registration failed for ${extPackageName}:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}
