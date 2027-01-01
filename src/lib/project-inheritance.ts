import "server-only";
// RELATIVE on purpose. This module is aliased into the
// `@cinatra-ai/objects` package's vitest resolver by an EXPLICIT per-path alias
// map; a `@/lib/...` specifier added here does not resolve there and takes that
// whole suite down at load, and the same bare alias breaks the image build.
// A sibling relative path resolves everywhere this module is loaded from.
import { buildSupersedeRunBoundTurnsQuery } from "./assistant-turn-supersede";
// The run-creation derivation of the frozen assignment scopes (cinatra#2815 S3,
// epic #2812). A workspace package specifier, so it resolves from this file's
// own location wherever this module is loaded from.
import {
  AssignmentScopeSnapshotError,
  buildRunCreationAssignmentScopeSnapshot,
  serializeAssignmentScopeSnapshot,
} from "@cinatra-ai/agents/assignment-scope-snapshot";

/**
 * Write-time project inheritance and substrate exclusion.
 *
 * The worker entry (`runAgentBuilderExecutionJob`) wraps an agent run's
 * execution body in `mcpRequestContextStorage.run({ projectContext:
 * { projectId } }, ...)`. Every artifact/object writer reads the frame here
 * and (when the type is NOT on the substrate-exclusion list) propagates
 * `projectId` to `objects.project_id` at INSERT time.
 *
 * Substrate exclusion: these types are pan-project catalog/CRM substrate
 * and MUST NOT be auto-tagged inside a project frame. Tagging them would
 * silently scope catalog/CRM rows to the project that happened to create
 * them, breaking sharing.
 *
 * Type strings: the exclusion list covers the "${vendor}/${kind}" prefix
 * (e.g. `@cinatra-ai/contact`, `@cinatra-ai/account`, `@cinatra-ai/skill`,
 * `@cinatra-ai/extension`). The actual registered object types are vendored
 * under longer namespaces (e.g. `@cinatra-ai/entity-contacts:contact`,
 * `@cinatra-ai/entity-accounts:account`) — we cover BOTH the exact prefix
 * literals AND the vendored variants registered in packages/entity-contacts
 * and packages/entity-accounts. Skills and extensions are not currently
 * stored as objects rows (they have their own tables outside the objects
 * layer), but keeping them in the set is defense-in-depth in case they later
 * become object rows.
 *
 * **Fail-closed unknown types:** if the type cannot be classified
 * positively (the registry of known project-scoped types has not been
 * threaded through here), the helper STILL propagates the project frame —
 * the substrate-exclusion list is exhaustive for substrate; everything
 * else is project-scoped-by-default per the nullable `objects.project_id`
 * refinement, and the writer only auto-tags when a project frame is active.
 * The console.warn surfaces the unrecognised type to the developer for the
 * case where they expected exclusion.
 */
export const SUBSTRATE_OBJECT_TYPES_NEVER_PROJECT_SCOPED: ReadonlySet<string> = new Set([
  // Exact prefix-literal list (defense-in-depth):
  "@cinatra-ai/contact",
  "@cinatra-ai/account",
  "@cinatra-ai/skill",
  "@cinatra-ai/extension",
  // Vendored canonical type strings actually registered by the
  // packages/* registers (cross-checked via
  // packages/entity-contacts/src/integration/register-object-types.ts and
  // packages/entity-accounts/src/integration/register-object-types.ts):
  "@cinatra-ai/entity-contacts:contact",
  "@cinatra-ai/entity-accounts:account",
]);

/**
 * Pure predicate — does this type allow project_id auto-tagging?
 * `true`  → propagate the active projectContext.projectId.
 * `false` → leave projectId NULL even inside a project frame (substrate).
 */
export function shouldAutoTagProject(objectType: string): boolean {
  return !SUBSTRATE_OBJECT_TYPES_NEVER_PROJECT_SCOPED.has(objectType);
}

/**
 * Resolver used by the canonical writers (`upsertObjectAndEnqueue`,
 * `upsertObject`, `artifact-creation.ts` objects-INSERT). Returns the
 * projectId the new row should be tagged with, or `null` to skip.
 *
 * `frameProjectId` is the projectContext.projectId from the current
 * mcpRequestContextStorage frame (already extracted by the caller — avoids
 * a duplicate `getStore()` per writer and lets unit tests inject the value
 * without async-local-storage gymnastics).
 *
 * `objectType` is the row's `type` field — the discriminator for substrate
 * exclusion.
 */
export function resolveProjectInheritanceForType(
  frameProjectId: string | null | undefined,
  objectType: string,
): string | null {
  // No project frame active OR frame is the explicit ambient signal — no
  // auto-tag.
  if (!frameProjectId) return null;

  // Substrate types are NEVER project-scoped — defense-in-depth at the
  // writer layer even if a project frame is active (e.g. a project-scoped
  // chat triggers contact discovery; the contact row STAYS pan-project).
  if (!shouldAutoTagProject(objectType)) return null;

  return frameProjectId;
}

// ---------------------------------------------------------------------------
// chat_threads payload→column lockstep query builder.
//
// Extracted as a pure builder so the SQL shape + parameter ordering can be
// unit-tested without a live `@/lib/database` module (the root vitest alias
// stubs that module, so the wired writer can't be exercised directly in
// unit tests). The real writer in src/lib/database.ts:upsertChatThreadInDatabase
// composes this builder into the same tx that writes the pin queries.
// ---------------------------------------------------------------------------

/**
 * Build the parameterised INSERT...ON CONFLICT statement for chat_threads
 * that mirrors the payload's project_id/created_at/updated_at fields into
 * typed columns. Pure — takes the resolved scalar values + the JSON payload
 * string + the SQL schema identifier. RETAINED for its SQL-shape unit test
 * ONLY: the final teardown dropped the legacy chat_threads INSERT, so this
 * builder has NO product call site and is fenced at the DB; it is removed with
 * chat_threads in PR3. Historically emitted the query the writer executed
 * verbatim.
 *
 * The COALESCE on UPDATE preserves established column values when a
 * partial payload omits a field (lockstep doctrine: column NEVER ahead of
 * payload, NEVER lags behind a payload write).
 */
export function buildChatThreadUpsertQuery(args: {
  schemaName: string;
  threadId: string;
  payloadJson: string;
  projectId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}): { text: string; values: unknown[] } {
  const schema = args.schemaName.replaceAll('"', '""');
  return {
    text: `INSERT INTO "${schema}"."chat_threads" (id, payload, project_id, created_at, updated_at)
VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), COALESCE($5::timestamptz, now()))
ON CONFLICT (id) DO UPDATE SET
  payload    = EXCLUDED.payload,
  project_id = EXCLUDED.project_id,
  -- created_at is immutable post-INSERT (mirror payload only on INSERT)
  updated_at = COALESCE(EXCLUDED.updated_at, now())`,
    values: [
      args.threadId,
      args.payloadJson,
      args.projectId,
      args.createdAt,
      args.updatedAt,
    ],
  };
}

/**
 * Extract a typed string field from a chat thread payload. Returns the
 * trimmed string, or null when the field is missing/blank/wrong-type.
 * Defensive: chat thread payloads are arbitrary JSON from many writers;
 * tolerating shape drift is required.
 */
export function extractStringFieldFromThread(
  thread: Record<string, unknown>,
  field: string,
): string | null {
  const value = thread[field];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extract a timestamp field from a chat thread payload. Accepts ISO 8601
 * strings and Date instances. Returns the ISO string or null. Date.parse
 * validation guards against arbitrary strings landing in timestamptz
 * columns.
 */
export function extractTimestampFieldFromThread(
  thread: Record<string, unknown>,
  field: string,
): string | null {
  const value = thread[field];
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? value.toISOString() : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// ---------------------------------------------------------------------------
// Legacy chat_threads -> structured assistant_threads/assistant_turns MIRROR
// (cinatra-ai/cinatra#1037 P2b — the persistence rewiring deferred from P2a).
//
// Every chat-thread write (all writers funnel through
// `upsertChatThreadInDatabase`) composes these builders into its single
// transaction. Post-cutover (final teardown) the legacy chat_threads INSERT is
// DROPPED, so these builders are the SOLE authoritative write of a thread — no
// longer a projection alongside a legacy payload:
//
//   • assistant_threads — thread identity/ordering/ownership shadow
//     (id, owner_user_id, org_id set-once, title raw bytes, timestamps).
//     `assistant_user_id` / `context_id` are NEVER touched here — those
//     columns are owned by the AG-UI cutover (#1216 S2).
//   • assistant_turns   — one METADATA + attribution + durable CONTENT row per
//     legacy message. `run_id` stays NULL (no AG-UI run exists on the bespoke
//     wire; the unified stream contract owns the durable event log and this
//     mirror NEVER fabricates a run pointer). Message CONTENT is now COPIED into
//     the `content` jsonb column (cinatra#1037 P5.6 drop-history PR1 EXPAND) —
//     the full message object, so the structured store holds what /chat needs
//     for faithful reconstruction. Post-cutover the structured store is the
//     AUTHORITATIVE source for BOTH read (reconstructThreadPayload) and write
//     (the legacy chat_threads INSERT is dropped) — the read swap and the
//     write cutover have both landed.
//   • assistant_thread_pause_state — structured pause/resume rows projected from
//     payload.pausedParticipants (PR1 EXPAND), presence-gated so a partial write
//     never clears pause state it did not carry.
//
// Mirror rows are IDEMPOTENT and SELF-BACKFILLING: turn ids are deterministic
// (`legacy:`-namespaced, injective length-prefixed encoding below), inserts
// are ON CONFLICT DO NOTHING, and a reconcile DELETE scoped to the mirror
// namespace removes rows for messages dropped by edit/regenerate truncation.
// The namespace guarantees a legacy write can never delete a structured-store
// row minted by the assistant runtime (which mints bare UUIDs and fail-loud
// rejects the reserved prefix — see assistant-thread-store.ts).
//
// These builders are PURE (SQL text + parameter assembly only) and live in
// this module alongside `buildChatThreadUpsertQuery` deliberately: the
// route-graph ratchet counts every module reachable from database.ts
// (require() edges included), so a new module here would raise the locked
// route ceilings. Design codex-converged (AGREE, 2026-07-11).
// ---------------------------------------------------------------------------

/** Reserved id namespace for mirror-originated assistant_turns rows. The
 *  assistant-thread-store's `appendAssistantTurn` rejects explicit ids under
 *  this prefix (equality pinned by a unit test on both sides). */
export const LEGACY_MIRROR_TURN_ID_PREFIX = "legacy:";

/**
 * Deterministic, INJECTIVE mirror-turn id: `legacy:{len(threadId)}:{threadId}:{messageId}`.
 * The explicit length prefix makes the encoding injective for arbitrary text
 * ids (colons embedded in either component cannot produce a collision:
 * decode by parsing the decimal length, taking exactly that many chars as the
 * threadId, skipping one `:`, remainder = messageId).
 */
export function buildLegacyMirrorTurnId(threadId: string, messageId: string): string {
  return `${LEGACY_MIRROR_TURN_ID_PREFIX}${threadId.length}:${threadId}:${messageId}`;
}

/**
 * Extract a string field from a chat thread payload PRESERVING exact bytes
 * (no trim — the mirror must not normalize user-visible values like `title`).
 */
export function extractRawStringFieldFromThread(
  thread: Record<string, unknown>,
  field: string,
): string | null {
  const value = thread[field];
  return typeof value === "string" ? value : null;
}

export type AssistantTurnMirrorRow = {
  /** Deterministic `legacy:`-namespaced id (see buildLegacyMirrorTurnId). */
  id: string;
  /** Principal attribution passthrough (message.authorUserId), or null. */
  assistantUserId: string | null;
  role: "user" | "assistant";
  /** Validated ISO timestamp, or null (SQL falls back to now()). */
  createdAt: string | null;
  /**
   * The message's position in payload.messages[] (cinatra#1037 P5.6 drop-history
   * PR2 CUTOVER): the durable, faithful message ORDER the read reconstruction
   * orders by, because created_at/id do not preserve array order when message
   * timestamps are absent/equal (codex convergence). This is the index among the
   * EMITTED (valid) rows, so skipped invalid messages never leave gaps that
   * reorder the survivors. Refreshed on conflict (edit/regenerate).
   */
  ordinal: number;
  /**
   * Durable per-turn message CONTENT (cinatra#1037 P5.6 drop-history PR1
   * EXPAND): the FULL message object serialized to a JSON string, so /chat can
   * reconstruct the turn faithfully (role, content, parts, thinking, toolCalls,
   * citations, attachments, mentions — not just terminal text). Cast to jsonb at
   * write time; the assistant_turns_content_object_check keeps it a JSON object.
   * Legacy content home stays chat_threads.payload until the PR2 cutover — this
   * is a write-through PROJECTION, not the read source.
   */
  content: string | null;
};

/**
 * Map a legacy thread payload's messages[] to mirror turn rows. Defensive:
 * payloads are arbitrary JSON from many writers — messages without a
 * non-empty string id or with an out-of-domain role are skipped (the turn
 * table's CHECK constraints would abort the whole transaction otherwise).
 * The FULL message object is captured as durable `content` (PR1 EXPAND) so the
 * structured store holds what /chat needs for faithful reconstruction.
 */
export function extractAssistantTurnMirrorRowsFromThread(
  thread: { id: string } & Record<string, unknown>,
): AssistantTurnMirrorRow[] {
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  const rows: AssistantTurnMirrorRow[] = [];
  const seen = new Set<string>();
  for (const raw of messages) {
    if (typeof raw !== "object" || raw === null) continue;
    const msg = raw as Record<string, unknown>;
    if (typeof msg.id !== "string" || msg.id.length === 0) continue;
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const id = buildLegacyMirrorTurnId(thread.id, msg.id);
    if (seen.has(id)) continue; // defensive: duplicate message ids in one payload
    seen.add(id);
    rows.push({
      id,
      assistantUserId:
        typeof msg.authorUserId === "string" && msg.authorUserId.length > 0
          ? msg.authorUserId
          : null,
      role: msg.role,
      createdAt: extractTimestampFieldFromThread(msg, "createdAt"),
      // Position among the EMITTED rows == faithful payload.messages[] order.
      ordinal: rows.length,
      // The whole message object is the durable content — faithful by
      // construction (parse(content) deep-equals payload.messages[i]). The
      // messages came from JSON (chat_threads.payload), so they re-serialize
      // safely. The CHECK requires a JSON object; a message is always an object.
      content: JSON.stringify(msg),
    });
  }
  return rows;
}

/**
 * Extract the structured pause set (cinatra#1037 P5.6 PR1 EXPAND). Presence is
 * an OWN-PROPERTY check so ABSENCE (a partial write) is distinguished from a
 * present-but-malformed value (codex convergence):
 *   - field ABSENT → `null`: the mirror leaves the structural pause rows
 *     UNTOUCHED (a partial write must not clear pause state it never saw;
 *     lockstep "column never lags a payload write" doctrine, presence-gated like
 *     buildChatThreadUpsertQuery's COALESCE);
 *   - field PRESENT as an array → the de-duplicated, non-empty-string ids; an
 *     empty array is a real "no one paused" state that CLEARS the rows;
 *   - field PRESENT but malformed (null / object / string) → an empty set, so
 *     the reconcile CLEARS stale rows (fail-closed: never silently PRESERVE a
 *     stale pause set behind a corrupt payload — treat an uninterpretable
 *     present value as "no valid paused participants").
 */
export function extractPausedParticipantsFromThread(
  thread: Record<string, unknown>,
): string[] | null {
  if (!Object.prototype.hasOwnProperty.call(thread, "pausedParticipants")) {
    return null; // absent → leave the structural rows untouched
  }
  const raw = thread.pausedParticipants;
  const arr = Array.isArray(raw) ? raw : []; // present-but-malformed → clear
  const seen = new Set<string>();
  for (const v of arr) {
    if (typeof v === "string" && v.length > 0) seen.add(v);
  }
  return Array.from(seen);
}

/**
 * Extract the durable thread-level render-state scalars (cinatra#1037 P5.6 PR2
 * CUTOVER) the /chat client restores on load — `activeAssistantHandle`,
 * `taggedAssistantUserIds`, `slackMode`. These are STATE, not losslessly
 * derivable from the messages (codex convergence: the tagged set is cumulative,
 * the active handle can be set without retained mention metadata, and slackMode
 * can be true with a single re-mentioned assistant), so the write path persists
 * the EXACT values and the read reconstruction reads them back directly.
 *
 * Only present, well-typed fields are captured (defensive against payload drift);
 * returns null when NONE are present so the column stays NULL for a plain thread.
 * The full-snapshot /chat POST always carries the current values, so the mirror's
 * overwrite keeps the column a lockstep twin of the payload; the tagged set only grows.
 */
export function extractThreadScalarsFromThread(
  thread: Record<string, unknown>,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  if (typeof thread.activeAssistantHandle === "string" && thread.activeAssistantHandle.length > 0) {
    out.activeAssistantHandle = thread.activeAssistantHandle;
  }
  if (Array.isArray(thread.taggedAssistantUserIds)) {
    out.taggedAssistantUserIds = thread.taggedAssistantUserIds.filter(
      (x): x is string => typeof x === "string" && x.length > 0,
    );
  }
  if (typeof thread.slackMode === "boolean") {
    out.slackMode = thread.slackMode;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Resolve the org tenancy anchor the mirror persists for this write.
 * Central, payload-derived policy (codex-converged):
 *   - team-owned threads (payload.teamId set) mirror with org NULL — the
 *     team→org anchoring decision is deferred to the S2 cutover; set-once
 *     SQL semantics keep it repairable.
 *   - otherwise the caller's EXPLICIT `assistantMirrorOrgId` option (which
 *     never falls back to the artifact-pin `orgId` option — option presence
 *     distinguishes explicit null from unspecified).
 */
export function resolveAssistantMirrorOrgId(
  thread: Record<string, unknown>,
  explicitMirrorOrgId: string | null,
): string | null {
  const teamId = extractStringFieldFromThread(thread, "teamId");
  if (teamId) return null;
  return explicitMirrorOrgId;
}

/**
 * The assignment scopes the mirror freezes when it CREATES a conversation
 * (cinatra#2815 S3, epic #2812), as the JSON text the column carries, or `null`
 * when there is nothing this build can vouch for.
 *
 * THE MIRROR IS THE SEAM THAT CAN VOUCH FOR THE PROJECT. The /chat client saves
 * the thread before it routes, so in the field this upsert usually INSERTs the
 * row, and it holds the three fields the run-creation derivation needs at the
 * moment the row comes into being: the organization it anchors, the project the
 * conversation is created in, and its owner. Read later, `project_id` could no
 * longer be trusted for this: a conversation moves between projects, and the
 * column would answer where it is rather than where it was created.
 *
 * THE CREATOR'S TEAMS COME FROM THE CALLER. This module builds queries and
 * reads no database, so the membership the freeze needs is supplied by the
 * route that already resolves it for this person, under this conversation's
 * own organization. It is the same read the first-turn freeze derives its
 * teams from. An empty list is what the snapshot used to carry
 * unconditionally, and it cost a conversation every skill somebody assigned at
 * its creator's team: the column is written once, so a later turn cannot
 * repair it.
 *
 * NEVER THROWS. A conversation with no organization has no scopes to freeze,
 * and one whose project belongs elsewhere is a caller defect the builder
 * refuses. The row is created either way; the column simply stays NULL and
 * delivery resolves the sole legacy fallback.
 */
export function buildMirrorAssignmentScopeSnapshotText(args: {
  ownerUserId: string | null;
  orgId: string | null;
  projectId: string | null;
  creatorTeamIds?: readonly string[] | null;
}): string | null {
  const orgId = typeof args.orgId === "string" ? args.orgId.trim() : "";
  if (orgId === "") return null;
  const ownerUserId = typeof args.ownerUserId === "string" ? args.ownerUserId.trim() : "";
  try {
    return serializeAssignmentScopeSnapshot(
      buildRunCreationAssignmentScopeSnapshot({
        orgId,
        projectId: args.projectId ?? undefined,
        // The conversation's own owner is the person it is created for. A row
        // with none carries no personal layer rather than a borrowed one.
        scopeActor: ownerUserId
          ? {
              principalType: "HumanUser",
              principalId: ownerUserId,
              teamIds: args.creatorTeamIds ?? [],
            }
          : null,
      }),
    );
  } catch (err) {
    console.warn(
      "[project-inheritance] assignment scope could not be frozen for a mirrored " +
        "thread. The conversation resolves the sole legacy fallback. reason:",
      err instanceof AssignmentScopeSnapshotError ? err.reason : err,
    );
    return null;
  }
}

/**
 * Whom a save marks and adds was read before its transaction. These queries go first into it:
 * the chat is locked, so nothing is waited for afterwards, and then it is noted whether that
 * still stands (`condition`). If not, the save is written without the marks that wait and without the
 * assistants that it adds (`unlessItStands`); what is stored of them stays (cinatra#7877).
 */
function buildAudienceStandsQueries(
  schemaName: string,
  threadId: string,
  condition: { text: string; values: unknown[] },
): Array<{ text: string; values: unknown[] }> {
  return [
    { text: `SELECT 1 FROM "${schemaName.replaceAll('"', '""')}"."assistant_threads" WHERE id = $1 FOR UPDATE`, values: [threadId] },
    { text: `SELECT set_config('cinatra.audience_moved', CASE WHEN ${condition.text} THEN '' ELSE 'yes' END, true)`, values: condition.values },
  ];
}

/** SQL: whether whom a save marks and adds stands no longer (`buildAudienceStandsQueries`). */
const STANDS_NO_LONGER = "COALESCE(current_setting('cinatra.audience_moved', true), '') = 'yes'";

/** SQL: takes `key` from an object (jsonb) of a save then. */
const unlessItStands = (key: string): string => ` - CASE WHEN ${STANDS_NO_LONGER} THEN ARRAY['${key}'] ELSE '{}'::text[] END`;

/**
 * Build the assistant_threads mirror upsert. Semantics (codex-converged):
 *   - title mirrors the server-sanitized payload wholesale (the payload is the
 *     full truth on every legacy write);
 *   - owner_user_id / team_id / org_id are the OWNERSHIP/AUTHORIZATION axes and
 *     are SET-ONCE (an established non-null value is never reassigned or cleared
 *     by a later write). Codex convergence (PR2 team-axis extension): team_id is
 *     an authz axis, NOT a mutable projection like project_id — a wholesale
 *     overwrite would let ANY partial-shaped writer (saveChatThread, an internal
 *     send path) that omits teamId silently NULL a team thread's ownership. The
 *     same reasoning applies to owner_user_id. A distinct trusted
 *     ownership-transition operation is the only way an established owner/team
 *     axis changes (there is none today — thread ownership is immutable
 *     per-thread in this model);
 *   - project_id is a MUTABLE SCOPE: a payload that names a project moves the
 *     thread there, and a payload that names none leaves it where it is
 *     (cinatra#7751). The chat page names one only until a chat
 *     that was opened in a project is stored (cinatra#7070);
 *   - created_at is immutable post-INSERT; updated_at mirrors the payload
 *     (falling back to now()) so activity ordering matches the legacy table;
 *   - assignment_scope_snapshot (cinatra#2815 S3) is written ON INSERT ONLY and
 *     named by no conflict clause: it records the scopes the conversation was
 *     CREATED under, and this writer is the one that can still tell the creation
 *     project from a later move;
 *   - assistant_user_id / context_id are never listed (S2-owned columns).
 */
export function buildAssistantThreadMirrorUpsertQuery(args: {
  schemaName: string;
  threadId: string;
  ownerUserId: string | null;
  orgId: string | null;
  projectId: string | null;
  /** The creator's team ids, for the creation-time freeze only (cinatra#2815
   *  S3). Resolved by the route under this conversation's organization; this
   *  module performs no read. Absent means the caller cannot name them, and
   *  the snapshot then carries no team layer. */
  creatorTeamIds?: readonly string[] | null;
  /** Team ownership axis (cinatra#1037 P5.6 PR2, coordinator-authorized Fork-B
   *  extension). SET-ONCE on conflict (authz axis, never wholesale-cleared). */
  teamId: string | null;
  /** Durable thread-level render-state scalars (extractThreadScalarsFromThread);
   *  null → the column is NULL. Mirrored WHOLESALE but for who takes part. */
  scalars: Record<string, unknown> | null;
  title: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}): { text: string; values: unknown[] } {
  const schema = args.schemaName.replaceAll('"', '""');
  return {
    text: `INSERT INTO "${schema}"."assistant_threads" (id, owner_user_id, org_id, project_id, team_id, origin, scalars, title, created_at, updated_at, assignment_scope_snapshot)
VALUES ($1, $2, $3, $4, $5, 'legacy-chat', $6::jsonb${unlessItStands("taggedAssistantUserIds")}, $7, COALESCE($8::timestamptz, now()), COALESCE($9::timestamptz, now()), $10::jsonb)
-- The frozen assignment scopes are written on INSERT and are NAMED BY NO CLAUSE
-- below (cinatra#2815 S3): they belong to the moment the row is created, and a
-- later write carries the project the conversation may since have moved to.
ON CONFLICT (id) DO UPDATE SET
  -- ownership axis is SET-ONCE: never reassign/clear an established owner
  owner_user_id = COALESCE(assistant_threads.owner_user_id, EXCLUDED.owner_user_id),
  -- org tenancy anchor is SET-ONCE: never reassign an established org
  org_id        = COALESCE(assistant_threads.org_id, EXCLUDED.org_id),
  -- project scope is MUTABLE: a named project moves the thread, none keeps its own
  project_id    = COALESCE(EXCLUDED.project_id, assistant_threads.project_id),
  -- team ownership axis is SET-ONCE: an omitting writer can never NULL a team
  -- thread's ownership (codex-converged — team_id is authz, not a projection)
  team_id       = COALESCE(assistant_threads.team_id, EXCLUDED.team_id),
  -- thread-origin DISCRIMINATOR is SET-ONCE PROVENANCE (cinatra#1037 PR2): the
  -- mirror always projects 'legacy-chat', but never overwrites an established
  -- origin — an assistant-native thread that a legacy write ever touches keeps
  -- its provenance, so the delete-all legacy-scope can never mis-erase it.
  origin        = COALESCE(assistant_threads.origin, EXCLUDED.origin),
  -- durable render-state scalars mirror the payload wholesale (lockstep twin), except
  -- who takes part: nobody leaves a conversation, so a save from an older copy of the
  -- page only adds to them (cinatra#7877)
  scalars       = CASE WHEN jsonb_typeof(assistant_threads.scalars->'taggedAssistantUserIds') = 'array' THEN
      COALESCE(EXCLUDED.scalars, '{}'::jsonb) || jsonb_build_object('taggedAssistantUserIds',
        (assistant_threads.scalars->'taggedAssistantUserIds') || COALESCE((
          SELECT jsonb_agg(added.id) FROM jsonb_array_elements(EXCLUDED.scalars->'taggedAssistantUserIds') AS added(id)
          WHERE NOT (assistant_threads.scalars->'taggedAssistantUserIds') @> jsonb_build_array(added.id)), '[]'::jsonb))
    ELSE EXCLUDED.scalars END,
  title         = EXCLUDED.title,
  -- created_at is immutable post-INSERT
  updated_at    = EXCLUDED.updated_at`,
    values: [
      args.threadId,
      args.ownerUserId,
      args.orgId,
      args.projectId,
      args.teamId,
      args.scalars != null ? JSON.stringify(args.scalars) : null,
      args.title,
      args.createdAt,
      args.updatedAt,
      buildMirrorAssignmentScopeSnapshotText({
        ownerUserId: args.ownerUserId,
        orgId: args.orgId,
        projectId: args.projectId,
        creatorTeamIds: args.creatorTeamIds ?? null,
      }),
    ],
  };
}

/**
 * The message ids a save EXPLICITLY ASSERTS it removed (cinatra#2823 S9j) — the
 * truncation intent, carried by the one caller that truly truncates.
 *
 * ABSENT (`null`) IS THE ORDINARY STATE and it means the save asserts NOTHING.
 * A whole-transcript save is silent about every message it does not carry,
 * because it may simply never have had it: the same thread open in a second tab
 * saves a transcript that predates a turn, and the reconcile DELETE drops that
 * turn's mirror row exactly as a real truncation would. The DELETE is keyed on
 * the payload; only this field is keyed on the writer's own intent.
 *
 * Defensive, like every other reader here: the payload is arbitrary JSON from
 * many writers, so a non-array field is "no assertion" and a non-string entry is
 * dropped rather than failing the user's save. An empty result asserts nothing
 * and supersedes nothing.
 */
export function extractRemovedMessageIdsFromThread(
  thread: Record<string, unknown>,
): string[] | null {
  const raw = thread.removedMessageIds;
  if (!Array.isArray(raw)) return null;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string" || value.length === 0) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    ids.push(value);
  }
  return ids;
}

/**
 * The RUN IDS a save EXPLICITLY ASSERTS it removed (cinatra#2823 S9j) — the
 * streaming half of the same truncation intent.
 *
 * A turn that never entered a saved transcript has NO mirror row, so naming its
 * message id asserts something the server has never seen: the id is client-minted
 * and nothing links it to the run-bound row the reload would fold back in. The
 * run id is the identity that turn genuinely has on BOTH sides — server-minted by
 * the turn route, delivered on the wire, and the run-bound row's own column — so
 * it is what the page asserts for the turns its transcript cannot name
 * (`packages/chat/src/turn-stream-registry.ts`).
 *
 * ABSENT (`null`) IS THE ORDINARY STATE, exactly as above: every save but an
 * edit-and-resend asserts nothing, and this reader is defensive about the shape
 * for the same reason the message-id reader is.
 */
export function extractRemovedRunIdsFromThread(
  thread: Record<string, unknown>,
): string[] | null {
  const raw = thread.removedRunIds;
  if (!Array.isArray(raw)) return null;
  const runIds: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string" || value.length === 0) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    runIds.push(value);
  }
  return runIds;
}

/**
 * SQL: whether two messages (jsonb) are the same question: a user says both and their text
 * is the same. An id alone can come back for another one (cinatra#7877).
 */
export const isSameQuestion = (stored: string, other: string): string =>
  `${stored}->>'role' = 'user' AND ${other}->>'role' = 'user' AND ${stored}->'content' = ${other}->'content'`;

/** SQL: the names of a message (jsonb) that is saved again: those of the save, and behind them
 *  each stored one of an assistant that the save does not name. An entry without an
 *  assistant stays only with the list that brings it. A list that is none counts as
 *  empty, and without a stored list the save's own value stands. */
const allNames = (stored: string, saved: string): string => {
  const list = (message: string) => `CASE WHEN jsonb_typeof(${message}->'mentions') = 'array' THEN ${message}->'mentions' ELSE '[]'::jsonb END`;
  return `CASE WHEN jsonb_typeof(${stored}->'mentions') = 'array' THEN jsonb_build_object('mentions', ${list(saved)} || COALESCE((
           SELECT jsonb_agg(name.value ORDER BY name.place) FROM jsonb_array_elements(${stored}->'mentions') WITH ORDINALITY AS name(value, place)
           WHERE jsonb_typeof(name.value->'assistantUserId') = 'string' AND name.value->>'assistantUserId' <> '' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${list(saved)}) AS own(value) WHERE own.value->'assistantUserId' IS NOT DISTINCT FROM name.value->'assistantUserId')), '[]'::jsonb))
         ELSE '{}'::jsonb END`;
};

/** SQL: what a message (jsonb) says for each assistant under `key`; a value that is no object says nothing. */
const objectAt = (message: string, key: "mentionState" | "askedBy"): string =>
  `CASE WHEN jsonb_typeof(${message}->'${key}') = 'object' THEN ${message}->'${key}' ELSE '{}'::jsonb END`;

/** SQL: whether a message (jsonb) names an assistant. */
const isNamed = (message: string, assistantUserId: string): string =>
  `COALESCE(${message}->'mentions' @> jsonb_build_array(jsonb_build_object('assistantUserId', ${assistantUserId})), false)`;

/** SQL: whether the mention of one assistant on a message (jsonb) has this state. A mark
 *  that is no object holds no state. */
export const mentionStateIs = (state: "pending" | "handled", message: string, assistantUserId: string): string =>
  `${message}->'mentionState'->${assistantUserId} = '"${state}"'::jsonb`;

/**
 * Build the assistant_turns mirror reconcile queries for one thread write:
 *   0. SUPERSEDE the run-bound turns this save ASSERTS it removed — the rows the
 *      DELETE cannot touch and the reload would otherwise fold back in
 *      (`buildSupersedeRunBoundTurnsQuery`). Ordered FIRST because it reads the
 *      rows the DELETE removes. EMITTED ONLY when the caller carried an explicit
 *      truncation intent — the removed message ids, the removed RUN ids, or
 *      both: an ordinary whole-transcript save asserts nothing about what it does
 *      not carry, so it emits no supersede at all and this is the [delete] /
 *      [delete, insert] pair it always was.
 *   1. DELETE mirror-namespace rows for messages no longer in the payload
 *      (edit/regenerate truncation). Scoped by `id LIKE 'legacy:%'` so a
 *      legacy write can NEVER delete a runtime-minted turn row. THE ANSWER OF AN
 *      OUTSIDE ASSISTANT STAYS (cinatra#7877): it is stored while the page may be
 *      writing a reply, so a page's copy can lack it. It is known by the question it
 *      names (`answerTo`) and by its author, whose mention on that question is "handled",
 *      and stays while the save keeps the question. A save that names it as removed and does not hold it removes it.
 *      What a save holds stays, whatever it names: an edit can name a reply that it keeps.
 *      Role and author are read from the message itself: the columns keep what was first
 *      stored under an id.
 *   2. Constant-parameter multi-row INSERT (parallel unnest arrays — no
 *      per-message parameters, so long histories cannot hit the parameter
 *      ceiling). run_id NULL, status 'completed', plus the durable per-turn
 *      `content` jsonb (PR1 EXPAND). ON CONFLICT (id) DO UPDATE SET content so a
 *      re-written message (edit/regenerate reusing the same id) refreshes its
 *      durable content. While the message stays the same question, its stored marks stay:
 *      the save's own (`namedAssistants` in assistant-thread-http.ts) add to them or say "handled", and
 *      the stored names stay with them (`allNames`), and so does who asked for each
 *      (`askedBy`): for a stored name only a save of that person makes it wait. The identity metadata
 *      (role/created_at/attribution) is immutable and left as first inserted.
 *      The outside answers that the DELETE kept and the save does not contain get new
 *      numbers with it: they stand behind the saved messages, in the order they had.
 * Returns [delete] / [delete, insert], with the supersede PREPENDED when — and
 * only when — the save carried an explicit truncation intent.
 */
export function buildAssistantTurnMirrorReconcileQueries(args: {
  schemaName: string;
  threadId: string;
  turns: AssistantTurnMirrorRow[];
  /**
   * The message ids this save ASSERTS it removed (cinatra#2823 round 4, F1), or
   * null when it asserts nothing — which is every save but an edit-and-resend.
   * Mapped here into this thread's mirror namespace, the only namespace a legacy
   * write may ever touch.
   */
  removedMessageIds?: string[] | null;
  /**
   * The RUN IDS this save ASSERTS it removed, for the turns its transcript could
   * never name — one still streaming, one whose reveal has not committed, one
   * aborted. NOT namespaced: a run id is the run-bound row's OWN column, minted
   * by the turn route, and it is matched against that column directly.
   */
  removedRunIds?: string[] | null;
  /** The TRANSPORT-VERIFIED acting writer, threaded from the route that derived
   *  it. The tombstone is authorized against it (self-harm only — see
   *  `buildSupersedeRunBoundTurnsQuery`); null authorizes nothing. */
  actorUserId?: string | null;
}): Array<{ text: string; values: unknown[] }> {
  const schema = args.schemaName.replaceAll('"', '""');
  const ids = args.turns.map((t) => t.id);
  const assertedRemovedIds = (args.removedMessageIds ?? []).map((messageId) =>
    buildLegacyMirrorTurnId(args.threadId, messageId),
  );
  const assertedRemovedRunIds = args.removedRunIds ?? [];
  const questions = args.turns.filter((t) => t.role === "user");
  const queries: Array<{ text: string; values: unknown[] }> = [
    ...(assertedRemovedIds.length > 0 || assertedRemovedRunIds.length > 0
      ? [
          buildSupersedeRunBoundTurnsQuery({
            schema,
            threadId: args.threadId,
            keptIds: ids,
            removedIds: assertedRemovedIds,
            removedRunIds: assertedRemovedRunIds,
            mirrorPrefix: LEGACY_MIRROR_TURN_ID_PREFIX,
            actorUserId: args.actorUserId ?? null,
          }),
        ]
      : []),
    {
      text: `DELETE FROM "${schema}"."assistant_turns"
WHERE thread_id = $1
  AND id LIKE '${LEGACY_MIRROR_TURN_ID_PREFIX}%'
  AND NOT (id = ANY($2::text[]))
  AND (id = ANY($3::text[]) OR content->>'role' IS DISTINCT FROM 'assistant' OR content->>'authorUserId' IS NULL OR NOT EXISTS (
    SELECT 1 FROM "${schema}"."assistant_turns" AS asked
    JOIN unnest($4::text[], $5::text[]) AS saved(id, content) ON saved.id = asked.id
    WHERE asked.thread_id = $1 AND asked.run_id IS NULL AND ${isSameQuestion("asked.content", "saved.content::jsonb")}
      AND asked.content->>'id' = "assistant_turns".content->>'answerTo'
      AND ${mentionStateIs("handled", "asked.content", `("assistant_turns".content->>'authorUserId')`)}
  ))`,
      values: [args.threadId, ids, assertedRemovedIds, questions.map((t) => t.id), questions.map((t) => t.content)],
    },
  ];
  if (args.turns.length > 0) {
    queries.push({
      text: `INSERT INTO "${schema}"."assistant_turns" (id, thread_id, run_id, assistant_user_id, role, status, content, ordinal, created_at, updated_at)
SELECT t.id, $1, NULL, t.assistant_user_id, t.role, 'completed', t.content::jsonb${unlessItStands("mentionState")}
         || CASE WHEN ${STANDS_NO_LONGER} THEN COALESCE((
           SELECT jsonb_build_object('mentionState', jsonb_object_agg(key, value)) FROM jsonb_each(${objectAt("t.content::jsonb", "mentionState")})
           WHERE value = '"handled"'::jsonb HAVING count(*) > 0), '{}'::jsonb) ELSE '{}'::jsonb END, t.ordinal::int,
       COALESCE(t.created_at::timestamptz, now()), COALESCE(t.created_at::timestamptz, now())
FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[]) AS t(id, assistant_user_id, role, created_at, content, ordinal)
UNION ALL
SELECT id, thread_id, NULL, assistant_user_id, role, status, content,
       cardinality($2::text[]) + row_number() OVER (ORDER BY ordinal, created_at, id)::int - 1, created_at, updated_at
FROM "${schema}"."assistant_turns"
WHERE thread_id = $1 AND id LIKE '${LEGACY_MIRROR_TURN_ID_PREFIX}%' AND NOT (id = ANY($2::text[]))
ON CONFLICT (id) DO UPDATE SET content = CASE
         WHEN ${isSameQuestion('"assistant_turns".content', "EXCLUDED.content")} THEN EXCLUDED.content
           - CASE WHEN jsonb_typeof(EXCLUDED.content->'mentionState') = 'object' THEN ARRAY['askedBy', 'mentionState'] ELSE ARRAY['askedBy'] END
           || ${allNames('"assistant_turns".content', "EXCLUDED.content")}
           || COALESCE((
           SELECT jsonb_build_object('askedBy', jsonb_object_agg(asked.key, asked.value)) FROM (
             SELECT key, value FROM jsonb_each(${objectAt("EXCLUDED.content", "askedBy")}) WHERE NOT ${isNamed('"assistant_turns".content', "key")}
             UNION ALL
             SELECT key, value FROM jsonb_each(${objectAt('"assistant_turns".content', "askedBy")})) AS asked
           HAVING count(*) > 0), '{}'::jsonb)
           || COALESCE((
           SELECT jsonb_build_object('mentionState', jsonb_object_agg(mark.key, mark.value ORDER BY mark.stored)) FROM (
             SELECT false AS stored, key, value FROM jsonb_each(${objectAt("EXCLUDED.content", "mentionState")})
             WHERE value = '"handled"'::jsonb OR NOT ${isNamed('"assistant_turns".content', "key")}
               OR "assistant_turns".content->'askedBy'->key IS NOT DISTINCT FROM EXCLUDED.content->'askedBy'->key
             UNION ALL
             SELECT true, key, value FROM jsonb_each(${objectAt('"assistant_turns".content', "mentionState")})
             WHERE value = '"handled"'::jsonb OR (value = '"pending"'::jsonb AND EXCLUDED.content->'mentionState'->key IS DISTINCT FROM '"handled"'::jsonb)) AS mark
           HAVING count(*) > 0), '{}'::jsonb)
         ELSE EXCLUDED.content END, ordinal = EXCLUDED.ordinal, updated_at = now()`,
      values: [
        args.threadId,
        ids,
        args.turns.map((t) => t.assistantUserId),
        args.turns.map((t) => t.role),
        args.turns.map((t) => t.createdAt),
        args.turns.map((t) => t.content),
        args.turns.map((t) => t.ordinal),
      ],
    });
  }
  return queries;
}

/**
 * Build the structured pause-state reconcile queries (cinatra#1037 P5.6 PR1
 * EXPAND) for one thread write, given the resolved pause set from
 * `extractPausedParticipantsFromThread` (call this ONLY when that returned
 * non-null — a null set means the payload omitted `pausedParticipants` and the
 * rows must be left untouched):
 *   1. DELETE the thread's pause rows whose participant is no longer paused
 *      (resume). An empty set clears them all.
 *   2. Constant-parameter unnest INSERT of the paused participants ON CONFLICT
 *      DO NOTHING (presence == paused; re-pausing is idempotent).
 * Written ALONGSIDE the legacy payload; the payload stays authoritative until
 * the PR2 cutover.
 */
export function buildAssistantPauseStateReconcileQueries(args: {
  schemaName: string;
  threadId: string;
  participantIds: string[];
}): Array<{ text: string; values: unknown[] }> {
  const schema = args.schemaName.replaceAll('"', '""');
  const queries: Array<{ text: string; values: unknown[] }> = [
    {
      text: `DELETE FROM "${schema}"."assistant_thread_pause_state"
WHERE thread_id = $1
  AND NOT (participant_id = ANY($2::text[]))`,
      values: [args.threadId, args.participantIds],
    },
  ];
  if (args.participantIds.length > 0) {
    queries.push({
      text: `INSERT INTO "${schema}"."assistant_thread_pause_state" (thread_id, participant_id)
SELECT $1, p FROM unnest($2::text[]) AS p
ON CONFLICT (thread_id, participant_id) DO NOTHING`,
      values: [args.threadId, args.participantIds],
    });
  }
  return queries;
}

/** The thread is still whose it was when the caller checked it (cinatra#7807); absent or
 *  changed, it is not found and nothing is written. $1 thread, $2 owner, $3 team. */
export const STILL_AS_CHECKED = `id = $1 AND owner_user_id IS NOT DISTINCT FROM $2::text AND team_id IS NOT DISTINCT FROM $3::text`;

/**
 * AUTHORITATIVE single-thread structured delete: removes the structured row, and its
 * assistant_turns via FK cascade, while the thread is still whose it was when the caller
 * checked it. It never asks for a chat_threads row: a thread has none since the cutover.
 */
export function buildAssistantThreadMirrorDeleteQuery(
  schemaName: string,
  threadId: string,
  checked: { ownerUserId: string | null; teamId: string | null },
): { text: string; values: unknown[] } {
  const schema = schemaName.replaceAll('"', '""');
  return {
    text: `DELETE FROM "${schema}"."assistant_threads"
WHERE ${STILL_AS_CHECKED}`,
    values: [threadId, checked.ownerUserId, checked.teamId],
  };
}

// buildAssistantThreadMirrorDeleteAllQuery (a GLOBAL mirror wipe keyed on the
// full chat_threads set) was RETIRED in the PR2 CUTOVER: the delete-all path is
// now OWNER + 'legacy-chat' scoped (deleteAllChatThreadsFromDatabase computes the
// id set directly from the mirror's owner_user_id + origin axes), closing the
// cross-tenant global-wipe vuln — a set-form mirror arm is no longer meaningful.

/**
 * One-call composition of the full P2b mirror for a legacy thread write: the
 * assistant_threads upsert followed by the assistant_turns reconcile pair,
 * with the org anchor resolved centrally (resolveAssistantMirrorOrgId).
 * database.ts spreads the result into the legacy upsert's transaction.
 */
export function buildAssistantThreadMirrorQueries(args: {
  schemaName: string;
  thread: { id: string } & Record<string, unknown>;
  /** The caller's EXPLICIT mirror-org option (null when unspecified). */
  explicitMirrorOrgId: string | null;
  /** The creator's team ids for the creation-time scope freeze (cinatra#2815
   *  S3), resolved by the route from its own membership read. Read by the
   *  thread upsert alone, and only on the INSERT that creates the row. */
  creatorTeamIds?: readonly string[] | null;
  /** The TRANSPORT-VERIFIED acting writer, from the route's own session /
   *  principal — NEVER a payload field. Only the tombstone reads it, and only
   *  to refuse itself on a thread this actor does not personally own. */
  actorUserId?: string | null;
  /** Condition (SQL) under which the save may mark and add assistants (`buildAudienceStandsQueries`). */
  stands?: { text: string; values: unknown[] };
}): Array<{ text: string; values: unknown[] }> {
  const { schemaName, thread } = args;
  // Structured pause set (PR1 EXPAND): null == payload omitted the field, so
  // the rows stay untouched (presence-gated write-through, never a blind clear).
  const pausedParticipants = extractPausedParticipantsFromThread(thread);
  // The structured mirror is now the SOLE writer (PR2 CUTOVER — the legacy
  // chat_threads INSERT is dropped), so it always projects full durable per-turn
  // content. The dormant-backfill `stripTurnContent` identity-only shadow path
  // was retired with the boot backfill it existed for.
  const turns = extractAssistantTurnMirrorRowsFromThread(thread);
  return [
    ...(args.stands ? buildAudienceStandsQueries(schemaName, thread.id, args.stands) : []),
    buildAssistantThreadMirrorUpsertQuery({
      schemaName,
      threadId: thread.id,
      ownerUserId: extractRawStringFieldFromThread(thread, "ownerUserId"),
      orgId: resolveAssistantMirrorOrgId(thread, args.explicitMirrorOrgId),
      // Same source + trimming as buildChatThreadUpsertQuery's project_id.
      projectId: extractStringFieldFromThread(thread, "projectId"),
      // The creator's teams, from the route's membership read. Never a payload
      // field: a team list a request could name would be a scope the caller
      // granted itself, frozen for the life of the conversation.
      creatorTeamIds: args.creatorTeamIds ?? null,
      // Team ownership axis (cinatra#1037 P5.6 PR2 team-axis extension): same
      // trimmed source as the org-null resolution above (resolveAssistantMirrorOrgId
      // reads payload.teamId). SET-ONCE at the SQL layer, so a write that omits
      // teamId (a personal thread, a partial writer) never NULLs an established
      // team thread's ownership.
      teamId: extractStringFieldFromThread(thread, "teamId"),
      // Durable render-state scalars (activeAssistantHandle/tagged/slackMode).
      scalars: extractThreadScalarsFromThread(thread),
      title: extractRawStringFieldFromThread(thread, "title"),
      createdAt: extractTimestampFieldFromThread(thread, "createdAt"),
      updatedAt: extractTimestampFieldFromThread(thread, "updatedAt"),
    }),
    // The thread row precedes its turn rows + pause rows (both FK → threads).
    ...buildAssistantTurnMirrorReconcileQueries({
      schemaName,
      threadId: thread.id,
      turns,
      // The save's EXPLICIT truncation intent. Null on every ordinary save, and
      // null is what makes it tombstone nothing.
      removedMessageIds: extractRemovedMessageIdsFromThread(thread),
      // ...and its STREAMING half: the runs whose turns never reached a saved
      // transcript, so no mirror row of theirs could ever carry the link.
      removedRunIds: extractRemovedRunIdsFromThread(thread),
      // ...and WHO is asserting it, so the tombstone can refuse itself on a
      // thread with other legitimate writers (self-harm only).
      actorUserId: args.actorUserId ?? null,
    }),
    // Structured pause/resume write-through — only when the payload carried the
    // field (a partial write must not clear pause state it never saw).
    ...(pausedParticipants !== null
      ? buildAssistantPauseStateReconcileQueries({
          schemaName,
          threadId: thread.id,
          participantIds: pausedParticipants,
        })
      : []),
  ];
}
