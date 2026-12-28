// Bootstrap DDL for the structured assistant threads + turns tables (cinatra#1037
// P2a) — a pure string builder with ZERO imports (a synchronous leaf, safe for
// `drizzle-store.ts`'s synchronous `require()` composition; see the
// postgres-sync-leaf-imports test).
//
// The DDL is spread into `buildCreateStoreSchemaQueries` so a fresh DB provisions
// the two tables (per migrations/README.md); it lives here rather than inline
// because drizzle-store.ts is a baselined file-size-ratchet bottleneck at its
// ceiling (the same reason + pattern as `extension-grant-schema.ts`). These are
// NET-NEW tables (additive), so the fresh-install shape is born here and
// ledger-fakes core__0026; that migration carries the SAME creates onto the
// operator upgrade path.
//
// assistant_turns owns the #1037-P2 side of the unified assistant-stream
// boundary (@cinatra-ai/agent-ui-protocol CONTRACT.md §1): one row per AG-UI RUN
// in a thread, carrying the run POINTER (run_id keys the durable Redis-Streams
// AG-UI event log cinatra:a2a:events:{run_id}, which the stream contract owns) +
// the assistant principal attribution — it does NOT store the events, so there
// is no double persistence model. The legacy chat_threads JSON table stays inline
// in drizzle-store.ts and is untouched (rewired/deleted in P2b/P3).

/**
 * Add a constraint only when absent, resolved against an EXPLICIT schema.
 * Postgres has no `ADD CONSTRAINT IF NOT EXISTS`. This mirrors drizzle-store's
 * own bootstrap helper (information_schema lookup keyed by the explicit schema +
 * a schema-qualified ALTER) — the bootstrap DDL does NOT set search_path (unlike
 * the migration runner), so both the existence check and the ALTER must be
 * schema-qualified. All names are compile-time constants — nothing interpolates
 * runtime input beyond the app schema name.
 */
function addConstraintIfAbsentSql(schemaName: string, table: string, constraintName: string, ddl: string): string {
  const s = schemaName.replaceAll('"', '""');
  const sLit = schemaName.replaceAll("'", "''");
  return `IF NOT EXISTS (
          SELECT 1 FROM information_schema.table_constraints
          WHERE table_schema = '${sLit}'
            AND table_name = '${table}'
            AND constraint_name = '${constraintName}'
        ) THEN
          ALTER TABLE "${s}"."${table}" ADD CONSTRAINT ${constraintName} ${ddl};
        END IF;`;
}

/** Bootstrap DDL for `assistant_threads` (the structured thread) + `assistant_turns`
 * (one AG-UI run in a thread): the two tables, the thread FK (ON DELETE CASCADE),
 * the status/role CHECK invariants, and the org / per-thread read indexes. Spread
 * into `buildCreateStoreSchemaQueries`; unqualified names in the DO block resolve
 * to the runner's search_path schema. */
export function assistantThreadSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."assistant_threads" (
      id text PRIMARY KEY,
      assistant_user_id text,
      owner_user_id text,
      org_id text,
      project_id text,
      team_id text,
      origin text,
      scalars jsonb,
      title text,
      context_id text,
      assistant_package text,
      instance_id text,
      title_slug text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )` },
    // `project_id` (cinatra#1037 P5.6 drop-history PR2 CUTOVER): the project the
    // thread is scoped to — the structured twin of chat_threads.project_id, the
    // scoping key sealed-room / resource-project-move / project thread counts
    // move onto when the legacy table is retired. NULLABLE (ambient/legacy
    // threads carry NULL). A fresh install is born WITH the column; the ADD
    // COLUMN IF NOT EXISTS carries it onto a DB bootstrapped before this change
    // (bootstrap-upgrade parity). The OPERATOR migration half ships in the
    // core__0066 marker/fence migration — this is the bootstrap + code half.
    { text: `ALTER TABLE "${s}"."assistant_threads" ADD COLUMN IF NOT EXISTS project_id text` },
    // `assignment_scope_snapshot` (cinatra#2813 S1, epic #2812): the IMMUTABLE
    // scopes the thread was created under. It exists BECAUSE `project_id` above
    // is mutable — a person can move a thread into another project, and if
    // assignment scope were read from that column the move would silently
    // re-point the conversation at skills and artifacts it was never given. The
    // mutable column therefore never supplies assignment scope; this one does,
    // and is written once. Operator twin = migrations/core/core__0100.
    { text: `ALTER TABLE "${s}"."assistant_threads" ADD COLUMN IF NOT EXISTS assignment_scope_snapshot jsonb` },
    // `launch_scope_anchor` (cinatra#2809, per-scope surfaces S3, epic #2806):
    // the IMMUTABLE vantage the conversation was LAUNCHED from, which decides
    // its ONE canonical address. It exists for the same reason its neighbour
    // above does and then some: `project_id` is mutable, so a move would
    // silently re-address every bookmark to the conversation. Written once from
    // the launch route, never updated, never inferred, never backfilled — an
    // absent value means the thread stays on the flat `/chat` route.
    // Operator-upgrade twin = migrations/core/core__0102.
    { text: `ALTER TABLE "${s}"."assistant_threads" ADD COLUMN IF NOT EXISTS launch_scope_anchor jsonb` },
    // `team_id` (cinatra#1037 P5.6 drop-history PR2 CUTOVER, coordinator-authorized
    // Fork-B extension): the team the thread is owned by — the structured twin of
    // chat_threads' payload.teamId, the axis the list/http/classifier visibility
    // consumers move onto so team-owned threads SURVIVE the chat_threads write drop
    // (assistant_threads previously had NO team axis, so a team thread was
    // indistinguishable from a legacy-unowned one). NULLABLE (personal/legacy
    // threads carry NULL). Team threads mirror with org_id NULL
    // (resolveAssistantMirrorOrgId), so the team axis is org-agnostic by
    // construction. A fresh install is born WITH the column; the ADD COLUMN IF NOT
    // EXISTS carries it onto a DB bootstrapped before this change (bootstrap-upgrade
    // parity). The OPERATOR migration half rides the later PR2/PR3 marker/fence
    // migration — this is the bootstrap + code half only.
    { text: `ALTER TABLE "${s}"."assistant_threads" ADD COLUMN IF NOT EXISTS team_id text` },
    // `origin` (cinatra#1037 P5.6 drop-history PR2 CUTOVER — thread-origin
    // DISCRIMINATOR): the PROVENANCE of the thread, stamped by BOTH writers:
    //   - 'legacy-chat'      — a thread minted through the legacy chat_threads
    //     write path (the assistant_threads MIRROR write-through stamps it).
    //   - 'assistant-native' — a thread minted directly on the structured store
    //     by the assistant runtime (createAssistantThread stamps it).
    // The delete-all path (deleteAllChatThreadsFromDatabase) uses this axis to
    // restrict the wipe to the caller's OWN 'legacy-chat' threads, so a
    // runtime-native ('assistant-native') thread can never be erased by the
    // legacy "clear all" — the drop-history invariant is scoped, not global.
    // NULLABLE (rows written before this column existed carry NULL until their
    // writer re-stamps them; the mirror is self-backfilling). The CHECK below
    // pins the domain. A fresh install is born WITH the column; the ADD COLUMN
    // IF NOT EXISTS carries it onto a DB bootstrapped before this change. The
    // OPERATOR migration half rides core__0066.
    { text: `ALTER TABLE "${s}"."assistant_threads" ADD COLUMN IF NOT EXISTS origin text` },
    { text: `DO $$
      BEGIN
        ${addConstraintIfAbsentSql(schemaName, "assistant_threads", "assistant_threads_origin_domain_check", `CHECK (origin IS NULL OR origin IN ('legacy-chat', 'assistant-native'))`)}
      END $$` },
    // `scalars` (cinatra#1037 P5.6 drop-history PR2 CUTOVER): the durable
    // thread-level render-state the /chat client restores on load —
    // activeAssistantHandle / taggedAssistantUserIds / slackMode. These are STATE
    // (a cumulative tagged set, an explicitly-set active handle, a mode that can
    // be on with a single re-mentioned assistant), NOT losslessly derivable from
    // the messages (codex convergence), so the write path PROJECTS them here and
    // the read reconstruction reads them back directly. NULLABLE, JSON-object
    // CHECK when present. Operator-migration half rides the later PR2/PR3 migration.
    { text: `ALTER TABLE "${s}"."assistant_threads" ADD COLUMN IF NOT EXISTS scalars jsonb` },
    { text: `DO $$
      BEGIN
        ${addConstraintIfAbsentSql(schemaName, "assistant_threads", "assistant_threads_scalars_object_check", `CHECK (scalars IS NULL OR jsonb_typeof(scalars) = 'object')`)}
      END $$` },
    // Canonical thread BINDING `{assistantPackage, instanceId?}` (cinatra#1875 W2,
    // AC#4, core__0068): WHICH registered assistant package drives the thread
    // (package-keyed so the W1 registry reader's audience gate resolves it
    // directly), plus the OPTIONAL project/site instance the binding is scoped to.
    // A fresh install is born WITH the columns (the CREATE above); the ADD COLUMN
    // IF NOT EXISTS pair carries them onto a DB bootstrapped before this change
    // (bootstrap-upgrade parity), and core__0068 carries them onto the operator
    // migration path. NULLABLE — NULL == an unbound thread (implicit-@cinatra,
    // backward compatible).
    { text: `ALTER TABLE "${s}"."assistant_threads" ADD COLUMN IF NOT EXISTS assistant_package text` },
    { text: `ALTER TABLE "${s}"."assistant_threads" ADD COLUMN IF NOT EXISTS instance_id text` },
    // `title_slug` (cinatra#1878 W3, AC#2): the NET-NEW URL segment for a thread
    // (`/chat/<vendor>/<slug>/[<instance>/]<titleSlug>`). Minted ONCE by the
    // atomic allocator (thread-slug.ts + createAssistantThread/ensureThreadSlug)
    // from the thread's title; container-scoped-unique over
    // (assistant_package, instance_id); STABLE forever (a rename never re-slugs).
    // NULLABLE — NULL == a titleless thread whose slug has not been minted yet
    // (the first titled persist mints it; a titled row never commits slugless).
    // A fresh install is born WITH the column (the CREATE above carries it too);
    // the ADD COLUMN IF NOT EXISTS carries it onto a DB bootstrapped before this
    // change (bootstrap-upgrade parity), and core__0069 carries it onto the
    // operator migration path.
    { text: `ALTER TABLE "${s}"."assistant_threads" ADD COLUMN IF NOT EXISTS title_slug text` },
    // Container-scoped slug UNIQUENESS — the DB-level guarantee the allocator's
    // first-writer-wins retry relies on. PARTIAL over non-null title_slug (a
    // titleless thread is exempt). NULL package/instance collapse to '' so the
    // implicit-@cinatra (unbound) container is one namespace. Two DIFFERENT
    // threads with the same title in the same container are disambiguated by the
    // allocator's suffix retry when this index rejects the second write.
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS assistant_threads_container_slug_uniq ON "${s}"."assistant_threads" (COALESCE(assistant_package, ''), COALESCE(instance_id, ''), title_slug) WHERE title_slug IS NOT NULL` },
    // `content` (cinatra#1037 P5.6 drop-history PR1 EXPAND, core__0061): the
    // durable per-turn message content the legacy chat_threads.payload has held
    // — the FULL message object for faithful /chat reconstruction (not just
    // terminal text). NULLABLE (pre-existing content-less mirror shadows are
    // undisturbed) with a JSON-object CHECK when present. A fresh install is
    // born WITH the column; the ADD COLUMN IF NOT EXISTS in the DO block below
    // carries it onto a DB bootstrapped before this change (bootstrap-upgrade
    // parity), and core__0061 carries it onto the operator migration path.
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."assistant_turns" (
      id text PRIMARY KEY,
      thread_id text NOT NULL,
      run_id text,
      assistant_user_id text,
      role text NOT NULL DEFAULT 'assistant',
      status text NOT NULL DEFAULT 'running',
      content jsonb,
      ordinal integer,
      superseded_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )` },
    { text: `ALTER TABLE "${s}"."assistant_turns" ADD COLUMN IF NOT EXISTS content jsonb` },
    // `superseded_at` (cinatra#2823 S9j): the moment a
    // whole-transcript save DELETED the mirror rows that were showing this
    // run-bound turn — i.e. the moment the user deliberately removed it (edit and
    // resend, regenerate). NULLABLE, and NULL is the ordinary state.
    //
    // WHY A COLUMN AND NOT A DELETE. The truncating save must be able to say "the
    // user removed this turn" without destroying the server's only record of it:
    // that row is also the resume/authorization anchor (`findAssistantTurnByRunId`
    // → turn → thread → policy), so deleting it would break a reconnect to a run
    // still in flight. Only `reconstructThreadPayload` reads this column; every
    // other reader of assistant_turns is deliberately unaffected.
    //
    // Additive and nullable, so a DB bootstrapped before this change gains it via
    // the ADD COLUMN IF NOT EXISTS (bootstrap-upgrade parity, exactly as `content`
    // and `ordinal` did) with no rewrite of existing rows.
    { text: `ALTER TABLE "${s}"."assistant_turns" ADD COLUMN IF NOT EXISTS superseded_at timestamptz` },
    // `ordinal` (cinatra#1037 P5.6 drop-history PR2 CUTOVER): the legacy-mirror
    // turn's position in payload.messages[]. The structured read reconstruction
    // is now authoritative, so message ORDER must be faithful; created_at/id
    // alone do not preserve array order when message timestamps are absent/equal
    // (codex convergence). The mirror projects the array index; reconstruction
    // orders by it. NULLABLE (pre-PR2 mirror rows carry NULL → fall back to
    // created_at, id). Operator-migration half rides the later PR2/PR3 migration.
    { text: `ALTER TABLE "${s}"."assistant_turns" ADD COLUMN IF NOT EXISTS ordinal integer` },
    { text: `DO $$
      BEGIN
        ${addConstraintIfAbsentSql(schemaName, "assistant_turns", "assistant_turns_thread_id_fkey", `FOREIGN KEY (thread_id) REFERENCES "${s}"."assistant_threads" (id) ON DELETE CASCADE`)}
        ${addConstraintIfAbsentSql(schemaName, "assistant_turns", "assistant_turns_status_check", `CHECK (status IN ('running', 'completed', 'error'))`)}
        ${addConstraintIfAbsentSql(schemaName, "assistant_turns", "assistant_turns_role_check", `CHECK (role IN ('user', 'assistant'))`)}
        ${addConstraintIfAbsentSql(schemaName, "assistant_turns", "assistant_turns_content_object_check", `CHECK (content IS NULL OR jsonb_typeof(content) = 'object')`)}
      END $$` },
    { text: `CREATE INDEX IF NOT EXISTS assistant_threads_org_updated_idx ON "${s}"."assistant_threads" (org_id, updated_at DESC, id)` },
    // Project-scoped read/count index (the structured twin of
    // chat_threads_project_created_idx). PARTIAL over non-null project_id so only
    // project-scoped threads enter it (ambient threads carry NULL); covers the
    // sealed-room / project-thread-count predicates re-pointed off chat_threads.
    { text: `CREATE INDEX IF NOT EXISTS assistant_threads_project_updated_idx ON "${s}"."assistant_threads" (project_id, updated_at DESC, id) WHERE project_id IS NOT NULL` },
    // Team-scoped read/lookup index (the structured twin the ensureTeamThread /
    // team-visibility consumers use once re-pointed off chat_threads). PARTIAL over
    // non-null team_id so only team-owned threads enter it (personal/legacy threads
    // carry NULL).
    { text: `CREATE INDEX IF NOT EXISTS assistant_threads_team_updated_idx ON "${s}"."assistant_threads" (team_id, updated_at DESC, id) WHERE team_id IS NOT NULL` },
    { text: `CREATE INDEX IF NOT EXISTS assistant_turns_thread_created_idx ON "${s}"."assistant_turns" (thread_id, created_at, id)` },
    // run_id → turn lookup for the AG-UI run-stream authorization path
    // (cinatra#1216 S2). PARTIAL: legacy-mirror rows carry run_id NULL and
    // dominate the table — only runtime-minted turn rows enter the index.
    { text: `CREATE INDEX IF NOT EXISTS assistant_turns_run_id_idx ON "${s}"."assistant_turns" (run_id) WHERE run_id IS NOT NULL` },
    // THE SERVER OWNS THE ANSWER (cinatra#7964). The start-up half of the
    // migration `server-owned-answers`, which says what each column is for. The
    // indexes cover only rows with a value in one of the new columns, so answers
    // that an ended server left on `running` cannot make them fail.
    { text: `ALTER TABLE "${s}"."assistant_turns"
      ADD COLUMN IF NOT EXISTS message_id text,
      ADD COLUMN IF NOT EXISTS prompt_message_id text,
      ADD COLUMN IF NOT EXISTS answer_slot text,
      ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
      ADD COLUMN IF NOT EXISTS stop_requested_at timestamptz,
      ADD COLUMN IF NOT EXISTS end_reason text` },
    { text: `ALTER TABLE "${s}"."assistant_threads"
      ADD COLUMN IF NOT EXISTS write_version bigint NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS last_writer_id text,
      ADD COLUMN IF NOT EXISTS last_writer_seq bigint` },
    { text: `DO $$
      BEGIN
        ${addConstraintIfAbsentSql(schemaName, "assistant_turns", "assistant_turns_end_reason_check", `CHECK (end_reason IS NULL OR end_reason IN ('done', 'stopped', 'error', 'lost', 'left'))`)}
      END $$` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS assistant_turns_one_running_answer_uniq ON "${s}"."assistant_turns" (thread_id, answer_slot) WHERE status = 'running' AND answer_slot IS NOT NULL` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS assistant_turns_answer_message_uniq ON "${s}"."assistant_turns" (thread_id, message_id) WHERE run_id IS NOT NULL AND message_id IS NOT NULL AND end_reason IS DISTINCT FROM 'lost'` },
    { text: `CREATE INDEX IF NOT EXISTS assistant_turns_message_idx ON "${s}"."assistant_turns" (thread_id, message_id) WHERE message_id IS NOT NULL` },
    // Three columns that may be empty, so they need no numbered migration
    // (migrations/README.md, "Additive"). `read_by`: the other requests that read a running
    // answer, each with the time until when that counts (`readAgain`). `ran_tools`: the
    // tools of our own MCP server that ran for an answer, as `[{ id, name, failed? }]`
    // (`noteRanTool`). `stop_reason`: 'unseen' when the server asked an answer to stop that
    // nobody sees (`MAX_UNSEEN_ANSWERS`), and empty when a person did. 'late' when a person
    // did it after the end, which only the messages that wait want to know (`holdAfterStop`).
    { text: `ALTER TABLE "${s}"."assistant_turns"
      ADD COLUMN IF NOT EXISTS read_by jsonb,
      ADD COLUMN IF NOT EXISTS ran_tools jsonb,
      ADD COLUMN IF NOT EXISTS stop_reason text` },
    // THE WAITING MESSAGES (cinatra#7965): written while an answer runs, and sent by
    // the server later. Two new tables and two nullable columns, so this start-up DDL
    // is the whole story, also on an upgrade (migrations/README.md, "Additive").
    //
    // A lane is the row of messages of one place in a conversation (`answer_slot` of
    // `assistant_turns`). Its `version` goes up with every change of the lane or of a
    // message in it: a write names the version that it has read (assistant-waiting-store.ts).
    //   hold            why nothing is sent by itself: the last answer was stopped or
    //                   ended with an error, a card waits for a person, or the question
    //                   before got no answer at all (`unanswered`, which goes away when
    //                   that answer still comes). Empty = the end of the answer sends;
    //   send_next       the message of "Send now". It counts only while it waits;
    //   behind          the message of the answer that the page saw running;
    //   passed_turn_id  the person went on after this answer, so only a later one can
    //                   hold anything;
    //   known_cards     the cards that were open before the running answer began;
    //   look_after      when the server looks again;
    //   held_at         since when a card holds them;
    //   held_by         that card, and the state in which it was found (`holdLane`).
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."assistant_waiting_lanes" (
      thread_id text NOT NULL REFERENCES "${s}"."assistant_threads" (id) ON DELETE CASCADE,
      place text NOT NULL,
      version bigint NOT NULL DEFAULT 1,
      hold text CONSTRAINT assistant_waiting_lanes_hold_check CHECK (hold IN ('stopped', 'error', 'card', 'unanswered')),
      send_next text,
      behind text,
      passed_turn_id text,
      known_cards jsonb,
      look_after timestamptz,
      PRIMARY KEY (thread_id, place)
    )` },
    { text: `ALTER TABLE "${s}"."assistant_waiting_lanes" ADD COLUMN IF NOT EXISTS held_at timestamptz, ADD COLUMN IF NOT EXISTS held_by jsonb` },
    // `content` is the whole message with its files. `asked_by_user_id` and
    // `asked_in_org_id` say under whose rights it runs, `assistant` whom it asks (empty:
    // as a message that names nobody). A page that changes a message holds it until
    // `editing_until`. `refused_at`: that person had no right when it was to be sent. It
    // stands at the message, so the messages of other persons go on.
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."assistant_waiting_messages" (
      thread_id text NOT NULL,
      place text NOT NULL,
      message_id text NOT NULL,
      position integer NOT NULL,
      content jsonb NOT NULL CONSTRAINT assistant_waiting_messages_content_check CHECK (jsonb_typeof(content) = 'object'),
      asked_by_user_id text NOT NULL,
      asked_in_org_id text,
      assistant text,
      editing_by text,
      editing_until timestamptz,
      refused_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (thread_id, message_id),
      UNIQUE (thread_id, place, position),
      FOREIGN KEY (thread_id, place) REFERENCES "${s}"."assistant_waiting_lanes" (thread_id, place) ON DELETE CASCADE
    )` },
    // `asked_by_user_id`: under whose rights an answer ran that no page asked for.
    // `after_message_id`: the place of a message that waited and was sent. It names the
    // last QUESTION before it, because an answer that was lost is not shown.
    { text: `ALTER TABLE "${s}"."assistant_turns"
      ADD COLUMN IF NOT EXISTS asked_by_user_id text,
      ADD COLUMN IF NOT EXISTS after_message_id text` },
    // `assistant_thread_pause_state` (cinatra#1037 P5.6 PR1 EXPAND, core__0061):
    // structured pause/resume storage — one row per (thread, paused participant),
    // presence == paused, resume deletes the row. Post-cutover this is the
    // AUTHORITATIVE pause source: reconstructThreadPayload reads it (the legacy
    // chat_threads.payload is fenced/no-longer-written). FK → assistant_threads
    // ON DELETE CASCADE; per-thread read index.
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."assistant_thread_pause_state" (
      thread_id text NOT NULL,
      participant_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (thread_id, participant_id)
    )` },
    { text: `DO $$
      BEGIN
        ${addConstraintIfAbsentSql(schemaName, "assistant_thread_pause_state", "assistant_thread_pause_state_thread_id_fkey", `FOREIGN KEY (thread_id) REFERENCES "${s}"."assistant_threads" (id) ON DELETE CASCADE`)}
      END $$` },
    { text: `CREATE INDEX IF NOT EXISTS assistant_thread_pause_state_thread_idx ON "${s}"."assistant_thread_pause_state" (thread_id)` },
  ];
}

/**
 * Bootstrap DDL for `assistant_turn_skill_delivery` — the durable per-chat-turn
 * skill-DELIVERY record (cinatra#2240, finding F8 of the #2094 S7 acceptance
 * E2E). Lives in THIS leaf, beside the DDL for its own FK parent
 * (`assistant_turns`, created above), so the ordering requirement is structural
 * rather than a comment on a separate module a future edit could reorder — and
 * so the route graphs that reach `drizzle-store.ts` gain no module for it.
 *
 * The table is NET-NEW and purely ADDITIVE, so the idempotent bootstrap is the
 * whole story on both fresh installs and the operator upgrade path (it re-runs
 * at every boot) — no numbered migration, per migrations/README.md ("Additive
 * (no artifact required): A new table … New constraints and unique indexes
 * scoped to a table created in the same change").
 *
 * WHY A CHILD OF `assistant_turns` AND NOT `agent_run_skills_used`:
 * `agent_run_skills_used.run_id` is `NOT NULL REFERENCES agent_runs(id)`. A chat
 * turn has no `agent_runs` row, so the agent ledger cannot key it without
 * dropping that FK (losing the cascade guarantee for the agent path) or
 * inventing a synthetic agent run. This table is the chat-side SOURCE; the
 * efficacy ROLLUP stays single (`readSkillExposureAggregates` unions both
 * sources), so there is one exposure/efficacy ledger, not two.
 *
 * SHAPE NOTES:
 *  - `(turn_id, skill_id)` IS the primary key — a turn records each resolved
 *    skill exactly once, which is also the no-double-write property on a retry
 *    (the writer inserts `ON CONFLICT DO NOTHING`; a delivery fact is never
 *    rewritten).
 *  - `outcome` separates WHAT HAPPENED from HOW it travelled: only a
 *    `delivered` row carries a `vehicle` + `delivery_mode`; `dropped` and
 *    `refused` rows carry a `non_delivery_reason` instead. `refused` is the
 *    loud no-vehicle path (cinatra#2094 F11) — the assistant's skills existed
 *    and NOTHING could carry them, so the turn was refused. `dropped` is an
 *    ORDINARY loss (injection cap, inline byte budget, Anthropic
 *    rank-and-truncate, an unmountable OpenAI skill) and is never conflated
 *    with a refusal.
 *  - `vehicle = 'unknown'` is the FAIL-HONEST value for a delivery a future or
 *    connector-supplied adapter reports under a `delivery_mode` this build
 *    cannot classify. The delivery happened; only its transport name is
 *    unresolvable, and `delivery_mode` still holds the raw value.
 *  - `provider_skill_id` / `skill_version` are the Anthropic container
 *    reference actually named on the wire (`container.skills`). Other vehicles
 *    carry no version at this seam and leave them NULL.
 *  - NO `run_id` column: it would duplicate `assistant_turns.run_id` and could
 *    disagree with it. Read it through the parent (that column is indexed).
 *  - NO `skill_kind` column: the delivery ABI (`SkillExposureEntry`) carries no
 *    authoritative kind, and guessing one would put a fabricated value in an
 *    audit record.
 */
export function assistantTurnSkillDeliverySchemaQueries(
  schemaName: string,
): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    {
      text: `CREATE TABLE IF NOT EXISTS "${s}"."assistant_turn_skill_delivery" (
      turn_id text NOT NULL REFERENCES "${s}"."assistant_turns" (id) ON DELETE CASCADE,
      skill_id text NOT NULL,
      outcome text NOT NULL CHECK (outcome IN ('delivered', 'dropped', 'refused')),
      provider text NOT NULL,
      vehicle text CHECK (vehicle IS NULL OR vehicle IN ('container-skills', 'tool-mount', 'inline', 'unknown')),
      delivery_mode text,
      invocation_attributable boolean,
      provider_skill_id text,
      skill_version text,
      non_delivery_reason text,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (turn_id, skill_id),
      -- Three BICONDITIONALS, so an untruthful row is unrepresentable in BOTH
      -- directions: a delivered row must name its transport and must NOT carry
      -- a non-delivery reason; a dropped/refused row must carry a reason and
      -- must NOT name a transport. A one-way implication would still admit
      -- e.g. a 'dropped' row with a vehicle, or a 'delivered' row with an
      -- excuse attached.
      CONSTRAINT assistant_turn_skill_delivery_vehicle_shape_check CHECK (
        (outcome = 'delivered') = (vehicle IS NOT NULL)
      ),
      CONSTRAINT assistant_turn_skill_delivery_mode_shape_check CHECK (
        (outcome = 'delivered') = (delivery_mode IS NOT NULL)
      ),
      CONSTRAINT assistant_turn_skill_delivery_reason_shape_check CHECK (
        (outcome = 'delivered') = (non_delivery_reason IS NULL)
      )
    )`,
    },
    // Per-skill rollup index — the axis the efficacy aggregate groups on.
    {
      text: `CREATE INDEX IF NOT EXISTS assistant_turn_skill_delivery_skill_idx ON "${s}"."assistant_turn_skill_delivery" (skill_id)`,
    },
  ];
}

/** Bootstrap DDL for `assistant_handles` — the platform-unique handle registry
 * (cinatra#1037 P1.2 / P5.1 substrate): the normalized, collision-suffixed handle
 * an assistant PRINCIPAL is mentioned by, one row per principal (assistant_user_id
 * is the 1:1 key), with an owner-override flag distinguishing a chosen handle from
 * the username-derived default. `handle` is UNIQUE across the platform so mention
 * resolution is deterministic (retiring the old un-normalized raw-lowercase-username
 * match). NET-NEW table (additive), so the fresh-install shape is born here and
 * ledger-fakes core__0046; that migration carries the SAME create onto the operator
 * upgrade path AND backfills existing assistant principals from public."user".
 * assistant_user_id is a bare text column (no cross-schema FK to the Better Auth
 * `public."user"` table, exactly like assistant_threads.assistant_user_id). */
export function assistantHandleSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."assistant_handles" (
      assistant_user_id text PRIMARY KEY,
      handle text NOT NULL,
      is_override boolean NOT NULL DEFAULT false,
      origin text NOT NULL DEFAULT 'standalone',
      package_name text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS assistant_handles_handle_key ON "${s}"."assistant_handles" (handle)` },
    // cinatra#1874 W1: origin ('extension'|'standalone') + package_name — added
    // idempotently so an operator DB predating core__0065 converges to the same
    // shape (fresh installs are born with them via the CREATE above). The
    // twin migration carries the join-based backfill; the bootstrap defaults
    // fresh/unbackfilled rows to 'standalone'.
    { text: `ALTER TABLE "${s}"."assistant_handles" ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'standalone'` },
    { text: `ALTER TABLE "${s}"."assistant_handles" ADD COLUMN IF NOT EXISTS package_name text` },
    { text: `DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.table_constraints
          WHERE table_schema = '${schemaName.replaceAll("'", "''")}'
            AND table_name = 'assistant_handles'
            AND constraint_name = 'assistant_handles_origin_check'
        ) THEN
          ALTER TABLE "${s}"."assistant_handles" ADD CONSTRAINT assistant_handles_origin_check CHECK (origin IN ('extension', 'standalone'));
        END IF;
      END $$` },
    { text: `CREATE INDEX IF NOT EXISTS assistant_handles_package_name_idx ON "${s}"."assistant_handles" (package_name) WHERE package_name IS NOT NULL` },
  ];
}
