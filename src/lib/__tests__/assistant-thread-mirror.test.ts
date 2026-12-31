// cinatra-ai/cinatra#1037 — the legacy chat_threads → structured
// assistant_threads/assistant_turns write-through MIRROR builders
// (src/lib/project-inheritance.ts).
//
// These pin the codex-converged mirror semantics:
//   - injective, `legacy:`-namespaced deterministic turn ids;
//   - metadata + attribution + (P5.6 drop-history PR1 EXPAND) durable per-turn
//     CONTENT — the full message object, written through so the structured store
//     holds what /chat needs for faithful reconstruction (run_id still NEVER
//     fabricated; the unified stream contract owns the durable event log);
//   - structured pause/resume rows projected from payload.pausedParticipants,
//     presence-gated so a partial write never clears pause state it didn't carry;
//   - reconcile DELETE scoped to the mirror namespace (a legacy write can
//     never delete a runtime-minted turn row);
//   - constant-parameter multi-row INSERT (no per-message parameters);
//   - org tenancy anchor SET-ONCE, team threads deferred to NULL;
//   - raw-byte title extraction (no trim normalization);
//   - guarded deletes (structured-only threads untouchable by legacy deletes).

import { describe, expect, it } from "vitest";
import {
  LEGACY_MIRROR_TURN_ID_PREFIX,
  buildLegacyMirrorTurnId,
  extractRawStringFieldFromThread,
  extractAssistantTurnMirrorRowsFromThread,
  extractPausedParticipantsFromThread,
  extractThreadScalarsFromThread,
  resolveAssistantMirrorOrgId,
  buildAssistantThreadMirrorUpsertQuery,
  buildAssistantTurnMirrorReconcileQueries,
  extractRemovedMessageIdsFromThread,
  extractRemovedRunIdsFromThread,
  buildAssistantPauseStateReconcileQueries,
  buildAssistantThreadMirrorQueries,
  buildAssistantThreadMirrorDeleteQuery,
} from "@/lib/project-inheritance";
// The delivery chain the frozen snapshot feeds, so a team case is proved by
// what a conversation RECEIVES rather than by the payload shape alone.
import { resolveEffectiveAssignedSkills } from "@cinatra-ai/agents/effective-assigned-skills";

const SCHEMA = "cinatra";

describe("mirror turn id", () => {
  it("is namespaced under the reserved prefix and length-prefixed", () => {
    expect(buildLegacyMirrorTurnId("t1", "m1")).toBe("legacy:2:t1:m1");
    expect(buildLegacyMirrorTurnId("t1", "m1").startsWith(LEGACY_MIRROR_TURN_ID_PREFIX)).toBe(true);
  });

  it("is INJECTIVE for ids with embedded colons (adversarial pair)", () => {
    // Without the length prefix these two pairs would both encode "a:b:c".
    const a = buildLegacyMirrorTurnId("a:b", "c"); // legacy:3:a:b:c
    const b = buildLegacyMirrorTurnId("a", "b:c"); // legacy:1:a:b:c
    expect(a).not.toBe(b);
  });

  // The store-side reserved-prefix constant equality is pinned in
  // assistant-thread-store.test.ts (which carries the store's DB mocks).
});

describe("extractRawStringFieldFromThread", () => {
  it("preserves exact bytes (no trim)", () => {
    expect(extractRawStringFieldFromThread({ title: "  padded  " }, "title")).toBe("  padded  ");
    expect(extractRawStringFieldFromThread({ title: "" }, "title")).toBe("");
  });
  it("returns null for missing/non-string", () => {
    expect(extractRawStringFieldFromThread({}, "title")).toBeNull();
    expect(extractRawStringFieldFromThread({ title: 7 }, "title")).toBeNull();
  });
});

describe("extractAssistantTurnMirrorRowsFromThread", () => {
  const thread = {
    id: "t1",
    messages: [
      { id: "m1", role: "user", content: "hi", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "m2", role: "assistant", content: "yo", createdAt: "2026-01-01T00:00:01.000Z", authorUserId: "asst-9", parts: [{ type: "text", text: "yo" }] },
      { id: "", role: "user", content: "no id" }, // skipped: empty id
      { role: "user", content: "missing id" }, // skipped: no id
      { id: "m3", role: "system", content: "bad role" }, // skipped: out-of-domain role
      { id: "m4", role: "user", content: "bad ts", createdAt: "not-a-date" },
      "not-an-object", // skipped
    ],
  };

  it("maps valid messages to rows, skipping invalid ones", () => {
    const rows = extractAssistantTurnMirrorRowsFromThread(thread as never);
    expect(rows.map((r) => r.id)).toEqual([
      "legacy:2:t1:m1",
      "legacy:2:t1:m2",
      "legacy:2:t1:m4",
    ]);
    expect(rows[0]).toEqual({
      id: "legacy:2:t1:m1",
      assistantUserId: null,
      role: "user",
      createdAt: "2026-01-01T00:00:00.000Z",
      ordinal: 0,
      content: JSON.stringify(thread.messages[0]),
    });
    // Attribution passthrough (I4 shadow).
    expect(rows[1].assistantUserId).toBe("asst-9");
    expect(rows[1].role).toBe("assistant");
    // ordinal is the EMITTED-row index: the skipped invalid messages between m2
    // and m4 leave NO gap, so m4 is ordinal 2 (faithful array order of survivors).
    expect(rows[1].ordinal).toBe(1);
    expect(rows[2].ordinal).toBe(2);
    // Invalid timestamp degrades to null (SQL falls back to now()).
    expect(rows[2].createdAt).toBeNull();
  });

  it("takes no delivery mark from a message", () => {
    // red-first-expect: to deeply equal
    const message = { id: "m1", role: "user", content: "hi", mentions: [{ handle: "acme" }] };
    const contents = [{ other: "pending" }, { other: "handled" }, null, "pending"].map((mentionState) =>
      extractAssistantTurnMirrorRowsFromThread({ id: "t1", messages: [{ ...message, mentionState }] })[0].content);
    expect(contents.map((content) => JSON.parse(content!))).toEqual([message, message, message, message]);
  });

  it("captures the FULL message object as durable content (faithful by construction)", () => {
    const rows = extractAssistantTurnMirrorRowsFromThread(thread as never);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([
        "assistantUserId",
        "content",
        "createdAt",
        "id",
        "ordinal",
        "role",
      ]);
    }
    // parse(content) deep-equals the source message (the fidelity contract).
    expect(JSON.parse(rows[1].content!)).toEqual(thread.messages[1]);
  });

  it("dedupes duplicate message ids defensively", () => {
    const rows = extractAssistantTurnMirrorRowsFromThread({
      id: "t1",
      messages: [
        { id: "m1", role: "user", content: "a" },
        { id: "m1", role: "user", content: "b" },
      ],
    } as never);
    expect(rows).toHaveLength(1);
  });

  it("returns [] for absent/non-array messages", () => {
    expect(extractAssistantTurnMirrorRowsFromThread({ id: "t1" } as never)).toEqual([]);
    expect(extractAssistantTurnMirrorRowsFromThread({ id: "t1", messages: "x" } as never)).toEqual([]);
  });
});

describe("extractPausedParticipantsFromThread", () => {
  it("returns null ONLY when the field is absent (own-property) — leave rows untouched", () => {
    expect(extractPausedParticipantsFromThread({})).toBeNull();
    expect(extractPausedParticipantsFromThread({ title: "x" })).toBeNull();
  });
  it("present-but-malformed clears (fail-closed, never silently preserve stale)", () => {
    // The field IS present, so we reconcile; a non-array value yields the empty
    // set (clears stale rows) rather than returning null (untouched).
    expect(extractPausedParticipantsFromThread({ pausedParticipants: "x" as never })).toEqual([]);
    expect(extractPausedParticipantsFromThread({ pausedParticipants: null as never })).toEqual([]);
    expect(extractPausedParticipantsFromThread({ pausedParticipants: { a: 1 } as never })).toEqual([]);
  });
  it("returns the deduped non-empty ids (empty array is a real 'clear all')", () => {
    expect(extractPausedParticipantsFromThread({ pausedParticipants: [] })).toEqual([]);
    expect(
      extractPausedParticipantsFromThread({ pausedParticipants: ["cinatra", "asst-9", "cinatra", "", 7] as never }),
    ).toEqual(["cinatra", "asst-9"]);
  });
});

describe("extractThreadScalarsFromThread (durable render-state, PR2)", () => {
  it("captures the present, well-typed render-state scalars", () => {
    expect(
      extractThreadScalarsFromThread({
        activeAssistantHandle: "alpha",
        taggedAssistantUserIds: ["asst-a", "asst-b"],
        slackMode: true,
      }),
    ).toEqual({ activeAssistantHandle: "alpha", taggedAssistantUserIds: ["asst-a", "asst-b"], slackMode: true });
  });
  it("filters malformed tagged ids and drops absent/blank fields", () => {
    expect(
      extractThreadScalarsFromThread({ taggedAssistantUserIds: ["asst-a", "", 7, null] as never, activeAssistantHandle: "" }),
    ).toEqual({ taggedAssistantUserIds: ["asst-a"] });
  });
  it("returns null when NO render-state scalar is present (column stays NULL)", () => {
    expect(extractThreadScalarsFromThread({ id: "t1", title: "x" })).toBeNull();
    expect(extractThreadScalarsFromThread({})).toBeNull();
  });
  it("slackMode must be a real boolean (ignores truthy non-booleans)", () => {
    expect(extractThreadScalarsFromThread({ slackMode: "yes" as never })).toBeNull();
    expect(extractThreadScalarsFromThread({ slackMode: false })).toEqual({ slackMode: false });
  });
});

describe("resolveAssistantMirrorOrgId", () => {
  it("team-owned threads mirror with NULL org (S2 decides team→org anchoring)", () => {
    expect(resolveAssistantMirrorOrgId({ teamId: "team-1" }, "org-1")).toBeNull();
  });
  it("personal threads use the explicit mirror org", () => {
    expect(resolveAssistantMirrorOrgId({ ownerUserId: "u1" }, "org-1")).toBe("org-1");
    expect(resolveAssistantMirrorOrgId({ ownerUserId: "u1" }, null)).toBeNull();
  });
});

describe("buildAssistantThreadMirrorUpsertQuery", () => {
  const q = buildAssistantThreadMirrorUpsertQuery({
    schemaName: SCHEMA,
    threadId: "t1",
    ownerUserId: "u1",
    orgId: "org-1",
    projectId: "proj-1",
    teamId: "team-1",
    scalars: { slackMode: true, taggedAssistantUserIds: ["asst-a"] },
    title: "  Title ",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
  });

  it("targets assistant_threads with the expected parameter order (incl. project_id + team_id + origin + scalars)", () => {
    expect(q.text).toContain(`INSERT INTO "${SCHEMA}"."assistant_threads"`);
    expect(q.text).toContain("(id, owner_user_id, org_id, project_id, team_id, origin, scalars, title, created_at, updated_at, assignment_scope_snapshot)");
    // origin is a SQL LITERAL ('legacy-chat'), not a bound parameter, so the
    // scalars/title/timestamp param positions are UNSHIFTED ($6::jsonb).
    expect(q.text).toContain("$5, 'legacy-chat', $6::jsonb");
    expect(q.text).toContain("$6::jsonb"); // scalars cast to jsonb (shifted by team_id)
    expect(q.values).toEqual([
      "t1",
      "u1",
      "org-1",
      "proj-1",
      "team-1",
      JSON.stringify({ slackMode: true, taggedAssistantUserIds: ["asst-a"] }),
      "  Title ",
      "2026-01-01T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
      // The frozen assignment scopes (cinatra#2815 S3) ride the same INSERT.
      JSON.stringify({
        v: 1,
        orgId: "org-1",
        projectId: "proj-1",
        teamIds: [],
        originatingHumanUserId: "u1",
      }),
    ]);
  });

  it("scalars is null → the jsonb param is null (not the string 'null')", () => {
    const qn = buildAssistantThreadMirrorUpsertQuery({
      schemaName: SCHEMA, threadId: "t1", ownerUserId: null, orgId: null, projectId: null,
      teamId: null, scalars: null, title: null, createdAt: null, updatedAt: null,
    });
    expect(qn.values[5]).toBeNull(); // scalars param (shifted by team_id)
  });

  it("org_id is SET-ONCE on conflict (existing anchor wins over EXCLUDED)", () => {
    expect(q.text).toContain("org_id        = COALESCE(assistant_threads.org_id, EXCLUDED.org_id)");
  });

  it("owner_user_id + team_id are SET-ONCE authz axes on conflict (codex: never wholesale-clear ownership)", () => {
    expect(q.text).toContain("owner_user_id = COALESCE(assistant_threads.owner_user_id, EXCLUDED.owner_user_id)");
    expect(q.text).toContain("team_id       = COALESCE(assistant_threads.team_id, EXCLUDED.team_id)");
  });

  it("origin is SET-ONCE PROVENANCE (mirror always projects 'legacy-chat' but never overwrites an established origin)", () => {
    // The mirror is the 'legacy-chat' writer; the conflict clause COALESCE-preserves
    // any established origin so a legacy write can never re-brand an
    // 'assistant-native' thread (which would let the delegate-all wipe reach it).
    expect(q.text).toContain("origin        = COALESCE(assistant_threads.origin, EXCLUDED.origin)");
  });

  it("a named project moves the thread and none keeps its own; scalars mirror the payload, and who takes part only grows", () => {
    expect(q.text).toContain("project_id    = COALESCE(EXCLUDED.project_id, assistant_threads.project_id)");
    // red-first-expect: to contain
    expect(q.text).toContain("scalars       = CASE WHEN jsonb_typeof(assistant_threads.scalars->'taggedAssistantUserIds') = 'array' THEN");
    expect(q.text).toContain("ELSE EXCLUDED.scalars END,");
  });

  it("created_at is immutable post-INSERT; updated_at mirrors the payload", () => {
    const updateClause = q.text.split("ON CONFLICT")[1];
    expect(updateClause).not.toContain("created_at =");
    expect(updateClause).toContain("updated_at    = EXCLUDED.updated_at");
  });

  it("never touches the S2-owned columns (assistant_user_id, context_id)", () => {
    expect(q.text).not.toContain("assistant_user_id");
    expect(q.text).not.toContain("context_id");
  });
});

describe("buildAssistantTurnMirrorReconcileQueries", () => {
  const turns = [
    { id: "legacy:2:t1:m1", assistantUserId: null, role: "user" as const, createdAt: "2026-01-01T00:00:00.000Z", ordinal: 0, content: '{"id":"m1","role":"user","content":"hi"}' },
    { id: "legacy:2:t1:m2", assistantUserId: "asst-9", role: "assistant" as const, createdAt: null, ordinal: 1, content: '{"id":"m2","role":"assistant","content":"yo"}' },
  ];

  it("emits reconcile DELETE scoped to the mirror namespace, then one INSERT", () => {
    const [del, ins] = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
    });
    expect(del.text).toContain(`DELETE FROM "${SCHEMA}"."assistant_turns"`);
    expect(del.text).toContain(`id LIKE '${LEGACY_MIRROR_TURN_ID_PREFIX}%'`);
    expect(del.text).toContain("NOT (id = ANY($2::text[]))");
    // Then what the save names as removed, nothing here, and its messages of a user.
    // red-first-expect: to deeply equal
    expect(del.values).toEqual(["t1", ["legacy:2:t1:m1", "legacy:2:t1:m2"], [], ["legacy:2:t1:m1"], [turns[0].content]]);

    // Constant parameter count regardless of history length: parallel arrays,
    // the durable content array as $6 and the faithful-order ordinal as $7.
    expect(ins.text).toContain(`INSERT INTO "${SCHEMA}"."assistant_turns"`);
    expect(ins.text).toContain("unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[])");
    expect(ins.values).toEqual([
      "t1",
      ["legacy:2:t1:m1", "legacy:2:t1:m2"],
      [null, "asst-9"],
      ["user", "assistant"],
      ["2026-01-01T00:00:00.000Z", null],
      ['{"id":"m1","role":"user","content":"hi"}', '{"id":"m2","role":"assistant","content":"yo"}'],
      [0, 1],
    ]);
  });

  it("run_id is NULL (never fabricated), status 'completed', ordinal projected", () => {
    const [, ins] = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
    });
    expect(ins.text).toContain("SELECT t.id, $1, NULL, t.assistant_user_id, t.role, 'completed', t.content::jsonb, t.ordinal::int");
  });

  it("writes durable content + ordinal (PR1/PR2) and refreshes them on conflict", () => {
    const [, ins] = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
    });
    // content + ordinal columns present, cast, and refreshed on a re-write
    // (edit/regenerate reusing the same message id).
    expect(ins.text).toContain("content");
    // red-first-expect: to contain
    expect(ins.text).toContain("ON CONFLICT (id) DO UPDATE SET content = EXCLUDED.content || CASE");
    expect(ins.text).toContain("ELSE '{}'::jsonb END, ordinal = EXCLUDED.ordinal, updated_at = now()");
    // Still never copies the raw legacy `payload` column name.
    for (const { text } of [ins]) {
      expect(text.toLowerCase()).not.toContain("payload");
    }
  });

  it("an empty message list emits ONLY the reconcile delete (full truncation)", () => {
    const queries = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns: [],
    });
    expect(queries).toHaveLength(1);
    expect(queries[0].values).toEqual(["t1", [], [], [], []]);
  });

  // ── the supersede half (cinatra#2823 S9j), scoped onto an EXPLICIT
  //    truncation intent ──────────────────────────────────────────────────────

  it("a save that ASSERTS NOTHING emits NO supersede at all", () => {
    // Round 4, F1 — the whole of the first fix. "The row is in the database and
    // absent from this payload" is not an assertion of removal: a tab whose
    // transcript predates a turn omits it without ever having had it, and its
    // ordinary save would otherwise have tombstoned that turn permanently.
    for (const removedMessageIds of [undefined, null, []]) {
      for (const removedRunIds of [undefined, null, []]) {
        const queries = buildAssistantTurnMirrorReconcileQueries({
          schemaName: SCHEMA,
          threadId: "t1",
          turns,
          removedMessageIds,
          removedRunIds,
        });
        expect(queries).toHaveLength(2); // delete + insert, and nothing else
        for (const q of queries) {
          expect(q.text).not.toContain("superseded_at = now()");
        }
      }
    }
  });

  it("SUPERSEDES the run-bound turns the save ASSERTS it removed, BEFORE the delete", () => {
    const [supersede, del] = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
      removedMessageIds: ["m9"],
    });
    // Ordered FIRST, because it reads the very rows the DELETE is about to take.
    expect(supersede.text).toContain(`UPDATE "${SCHEMA}"."assistant_turns" t`);
    expect(supersede.text).toContain("SET superseded_at = now()");
    expect(del.text).toContain(`DELETE FROM "${SCHEMA}"."assistant_turns"`);
    // Its `removed` set is the DELETE's predicate INTERSECTED with the assertion:
    // a row is tombstoned only when the writer both says it removed the message
    // AND no longer carries it. The intent can only ever NARROW the reconcile.
    expect(supersede.text).toContain(`id LIKE '${LEGACY_MIRROR_TURN_ID_PREFIX}%'`);
    expect(supersede.text).toContain("NOT (id = ANY($2::text[]))");
    expect(supersede.text).toContain("AND id = ANY($3::text[])");
    // The asserted ids are mapped into THIS thread's mirror namespace — the only
    // namespace a legacy write may ever touch, so an assertion can never name a
    // runtime-minted row.
    expect(supersede.values).toEqual([
      "t1",
      ["legacy:2:t1:m1", "legacy:2:t1:m2"],
      ["legacy:2:t1:m9"],
      null,
      [], // no streaming half asserted here
    ]);
  });

  // ── the STREAMING half: a turn that never had a mirror row ────────────────

  it("SUPERSEDES on an asserted RUN ID, with no mirror row to link through", () => {
    // Every key above is read out of the REMOVED MIRROR ROW, so none of them
    // reaches a turn that was still streaming, ended into a reveal no committed
    // transcript carries, or was aborted. Those turns have a run-bound row and no
    // mirror row ever, so the intent carries the identity they DO share with the
    // server: the run id, matched against the run-bound row's own column.
    const [supersede, del] = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
      removedRunIds: ["run-7"],
    });
    expect(supersede.text).toContain("SET superseded_at = now()");
    expect(supersede.text).toContain("t.run_id = ANY($5::text[])");
    expect(del.text).toContain(`DELETE FROM "${SCHEMA}"."assistant_turns"`);
    // NOT namespaced: a run id is the row's own column, not a mirror id.
    expect(supersede.values[4]).toEqual(["run-7"]);
    expect(supersede.values[2]).toEqual([]);
  });

  it("the run-id arm carries the SAME fences as every other arm", () => {
    const [supersede] = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
      removedRunIds: ["run-7"],
      actorUserId: "u-actor",
    });
    // Thread-scoped, so an edit in one thread can never reach another's turn.
    expect(supersede.text).toContain("WHERE t.thread_id = $1");
    // Self-harm only — the same ownership predicate, in the same statement.
    expect(supersede.text).toContain("th.owner_user_id = $4::text");
    expect(supersede.text).toContain("$4::text IS NOT NULL");
    // ...and the same "could this row even fold in" predicates.
    expect(supersede.text).toContain("t.run_id IS NOT NULL");
    expect(supersede.text).toContain("t.superseded_at IS NULL");
    expect(supersede.text).toContain("t.content->>'format' = 'assistant-turn-v1'");
  });

  it("both halves ride ONE statement — the truncation and the tombstone commit together", () => {
    const queries = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
      removedMessageIds: ["m9"],
      removedRunIds: ["run-7"],
    });
    expect(queries).toHaveLength(3); // supersede + delete + insert
    expect(queries[0].values[2]).toEqual(["legacy:2:t1:m9"]);
    expect(queries[0].values[4]).toEqual(["run-7"]);
  });

  it("is SELF-HARM ONLY: it reaches rows only on a thread the ACTOR personally owns", () => {
    // The reach argument the tombstone rests on — "a false assertion costs the
    // writer the repair of its own turn" — holds only where the thread has ONE
    // writer. A TEAM thread is writable by every member of the team's org and a
    // legacy UNOWNED thread by anyone who can reach it, so on either, one
    // member's edit-and-resend would permanently supersede rows belonging to
    // turns another member is still reading. The statement authorizes itself
    // against the thread row, inside the write's own transaction.
    const [supersede] = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
      removedMessageIds: ["m9"],
      actorUserId: "u-actor",
    });
    expect(supersede.text).toContain(`FROM "${SCHEMA}"."assistant_threads" th`);
    expect(supersede.text).toContain("th.owner_user_id IS NOT NULL");
    expect(supersede.text).toContain("th.owner_user_id = $4::text");
    // A team-owned row is never personal, even if an owner axis is also set.
    expect(supersede.text).toContain("th.team_id IS NULL");
    // And a caller that derived no actor authorizes nothing at all.
    expect(supersede.text).toContain("$4::text IS NOT NULL");
    expect(supersede.values[3]).toBe("u-actor");
  });

  it("touches ONLY run-bound, un-superseded, durable-format rows", () => {
    const [supersede] = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
      removedMessageIds: ["m9"],
    });
    expect(supersede.text).toContain("t.run_id IS NOT NULL");
    expect(supersede.text).toContain("t.superseded_at IS NULL");
    expect(supersede.text).toContain("t.content->>'format' = 'assistant-turn-v1'");
    // It never DELETES: the run-bound row is also the resume/authorization
    // anchor, so removing it would break a reconnect to a run still in flight.
    expect(supersede.text).not.toContain("DELETE");
  });

  it("links the two writers by SERVER-MINTED identity, in every shape it is recorded in", () => {
    const [supersede] = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
      removedMessageIds: ["m9"],
    });
    // The removed MIRROR rows: the ordinary trace, the Slack-mode layout that
    // omits it, and the cards folded onto their producing slot.
    expect(supersede.text).toContain("r.content->'parts'");
    expect(supersede.text).toContain("r.content->'thoughtGroups'");
    expect(supersede.text).toContain("p->'views'");
    // The surviving RUN-BOUND row, in the durable format's own vocabulary
    // (`type`, not `kind`), and its own copy of the slot stamp.
    expect(supersede.text).toContain("dp->>'type' = 'tool_call'");
    expect(supersede.text).toContain("t.content->'dataParts'");
    expect(supersede.text).toContain("t.content->'dataPartSlots'");
  });

  it("matches PER REMOVED ROW, on a view key BOUND TO THE PRODUCING CALL", () => {
    // The identities were once pooled thread-wide and a view-ref hit accepted
    // unconditionally — but a lifecycle `ref` names an ENTITY, so a later turn
    // re-rendering the same card had its row tombstoned by the removal of an
    // unrelated one. The discipline is `claimsDurableTurn`'s, verbatim: per
    // removed row, and on a key that names a TURN rather than an entity.
    const [supersede] = buildAssistantTurnMirrorReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      turns,
      removedMessageIds: ["m9"],
    });
    // Every identity token is keyed to the removed row that carried it — there is
    // no thread-wide union to match against.
    expect(supersede.text).toContain("r.id AS removed_id");
    expect(supersede.text).toContain("SELECT rc.token FROM removed_call rc WHERE rc.removed_id = r.id");
    expect(supersede.text).toContain("SELECT rv.token FROM removed_view rv WHERE rv.removed_id = r.id");
    expect(supersede.text).not.toContain("removed_identity");
    // The view token carries the SLOT — the tool call that produced the card —
    // on both sides, so a bare `viewType|ref` can never match. That is what makes
    // the arm safe to offer outright: the old "only when the removed row records
    // no tool call at all" fence existed to keep a WEAK key away from a row that
    // was not silent about its identity, and a slot-bound key is not weak.
    expect(supersede.text).toContain("|| '@' || (p->>'id')");
    expect(supersede.text).toContain(") ->> (dv.pos::int - 1)");
    // ...and the durable slots array is only trusted when it lines up with
    // `dataParts` one-for-one, exactly as the reload projection demands.
    expect(supersede.text).toContain("jsonb_array_length");
    expect(supersede.text).not.toContain(
      "NOT EXISTS (SELECT 1 FROM removed_call rc WHERE rc.removed_id = r.id)",
    );
  });
});

describe("extractRemovedMessageIdsFromThread", () => {
  // The truncation intent's own reader (round 4, F1). The payload is arbitrary
  // JSON from many writers, so absence and garbage must both mean "asserts
  // nothing" rather than failing the user's save.
  it("null when the field is absent or not an array — the ordinary save", () => {
    expect(extractRemovedMessageIdsFromThread({ id: "t1" })).toBeNull();
    expect(extractRemovedMessageIdsFromThread({ removedMessageIds: "m1" })).toBeNull();
    expect(extractRemovedMessageIdsFromThread({ removedMessageIds: 7 })).toBeNull();
    expect(extractRemovedMessageIdsFromThread({ removedMessageIds: null })).toBeNull();
  });

  it("keeps the asserted ids, drops non-strings and duplicates", () => {
    expect(
      extractRemovedMessageIdsFromThread({
        removedMessageIds: ["m1", "", "m2", 3, null, "m1", { id: "m4" }],
      }),
    ).toEqual(["m1", "m2"]);
  });

  it("an empty assertion is still an assertion of nothing", () => {
    expect(extractRemovedMessageIdsFromThread({ removedMessageIds: [] })).toEqual([]);
  });
});

describe("extractRemovedRunIdsFromThread", () => {
  // The STREAMING half's reader, defensive on exactly the same terms.
  it("null when the field is absent or not an array — the ordinary save", () => {
    expect(extractRemovedRunIdsFromThread({ id: "t1" })).toBeNull();
    expect(extractRemovedRunIdsFromThread({ removedRunIds: "run-1" })).toBeNull();
    expect(extractRemovedRunIdsFromThread({ removedRunIds: 7 })).toBeNull();
    expect(extractRemovedRunIdsFromThread({ removedRunIds: null })).toBeNull();
  });

  it("keeps the asserted runs, drops non-strings and duplicates", () => {
    expect(
      extractRemovedRunIdsFromThread({
        removedRunIds: ["run-1", "", "run-2", 3, null, "run-1", { id: "run-4" }],
      }),
    ).toEqual(["run-1", "run-2"]);
  });

  it("an empty assertion is still an assertion of nothing", () => {
    expect(extractRemovedRunIdsFromThread({ removedRunIds: [] })).toEqual([]);
  });
});

describe("buildAssistantPauseStateReconcileQueries", () => {
  it("clears rows not in the set, then upserts the paused participants", () => {
    const [del, ins] = buildAssistantPauseStateReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      participantIds: ["cinatra", "asst-9"],
    });
    expect(del.text).toContain(`DELETE FROM "${SCHEMA}"."assistant_thread_pause_state"`);
    expect(del.text).toContain("NOT (participant_id = ANY($2::text[]))");
    expect(del.values).toEqual(["t1", ["cinatra", "asst-9"]]);
    expect(ins.text).toContain(`INSERT INTO "${SCHEMA}"."assistant_thread_pause_state"`);
    expect(ins.text).toContain("ON CONFLICT (thread_id, participant_id) DO NOTHING");
    expect(ins.values).toEqual(["t1", ["cinatra", "asst-9"]]);
  });

  it("an empty set clears all pause rows (only the delete, no insert)", () => {
    const queries = buildAssistantPauseStateReconcileQueries({
      schemaName: SCHEMA,
      threadId: "t1",
      participantIds: [],
    });
    expect(queries).toHaveLength(1);
    expect(queries[0].values).toEqual(["t1", []]);
  });
});

describe("buildAssistantThreadMirrorQueries composition (pause presence-gating)", () => {
  it("omits pause reconcile when the payload has no pausedParticipants", () => {
    const queries = buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA,
      thread: { id: "t1", messages: [] },
      explicitMirrorOrgId: null,
    });
    expect(queries.some((q) => q.text.includes("assistant_thread_pause_state"))).toBe(false);
  });

  it("includes pause reconcile when pausedParticipants is present (even empty)", () => {
    const queries = buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA,
      thread: { id: "t1", messages: [], pausedParticipants: [] },
      explicitMirrorOrgId: null,
    });
    expect(queries.some((q) => q.text.includes("assistant_thread_pause_state"))).toBe(true);
  });
});

describe("structured-authoritative mirror deletes", () => {
  it("single delete targets the structured row directly (no EXISTS(chat_threads) guard)", () => {
    // PR2 CUTOVER: the EXISTS(chat_threads) guard was DROPPED — a post-cutover
    // structured-only thread has NO chat_threads row, so the guard would make
    // the structured delete a silent no-op. The delete is now
    // structured-authoritative; assistant_turns FK-cascade cleans the turns.
    const q = buildAssistantThreadMirrorDeleteQuery(SCHEMA, "t1");
    expect(q.text).toContain(`DELETE FROM "${SCHEMA}"."assistant_threads"`);
    expect(q.text).toContain("WHERE id = $1");
    expect(q.text).not.toContain("chat_threads");
    expect(q.values).toEqual(["t1"]);
  });

  // The GLOBAL set-form mirror-delete-all builder was RETIRED in the PR2 CUTOVER
  // (its wipe of the full chat_threads set was the cross-tenant vuln). The
  // delete-all path is now OWNER + 'legacy-chat' scoped inside
  // deleteAllChatThreadsFromDatabase — covered in the database delete tests.
});

describe("the mirror freezes assignment scopes AT CREATION (cinatra#2815 S3)", () => {
  // The mirror is the writer that, in the field's normal ordering, creates the
  // conversation people actually start. It is therefore the only seam that can
  // vouch for the PROJECT a conversation was created in: `project_id` is a
  // mutable projection, so a later turn reading that column could not tell the
  // creation project from a move.
  const q = buildAssistantThreadMirrorUpsertQuery({
    schemaName: SCHEMA,
    threadId: "t1",
    ownerUserId: "u1",
    orgId: "org-1",
    projectId: "proj-1",
    teamId: null,
    scalars: null,
    title: null,
    createdAt: null,
    updatedAt: null,
  });

  it("writes the frozen scopes in the same INSERT as the row", () => {
    expect(q.text).toContain("assignment_scope_snapshot");
    expect(JSON.parse(q.values[9] as string)).toEqual({
      v: 1,
      orgId: "org-1",
      projectId: "proj-1",
      teamIds: [],
      originatingHumanUserId: "u1",
    });
  });

  it("never re-writes them on conflict, so only creation decides", () => {
    const onConflict = q.text.slice(q.text.indexOf("DO UPDATE SET"));
    expect(onConflict).not.toContain("assignment_scope_snapshot");
  });

  it("freezes nothing when the mirror can name no organization", () => {
    const qn = buildAssistantThreadMirrorUpsertQuery({
      schemaName: SCHEMA, threadId: "t1", ownerUserId: "u1", orgId: null, projectId: "proj-1",
      teamId: null, scalars: null, title: null, createdAt: null, updatedAt: null,
    });
    expect(qn.values[9]).toBeNull();
  });

  it("carries the project through the composed mirror write", () => {
    const [upsert] = buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA,
      thread: { id: "t1", ownerUserId: "u1", projectId: "proj-1", messages: [] },
      explicitMirrorOrgId: "org-1",
    });
    expect(JSON.parse(upsert.values[9] as string).projectId).toBe("proj-1");
  });
});

describe("the mirror freezes the CREATOR'S TEAMS too (cinatra#2815 S3)", () => {
  // A conversation the mirror creates is frozen once, and the later turn cannot
  // correct it. So a creator who belongs to a team must have that team in the
  // frozen list, or every skill somebody assigned at that team is lost to this
  // conversation for good. The ids come from the SAME membership read the
  // first-turn freeze uses, resolved under the conversation's own organization,
  // and they are the caller's to supply: this module builds queries and reads
  // no database.
  it("carries the creator's team ids into the frozen snapshot", () => {
    const q = buildAssistantThreadMirrorUpsertQuery({
      schemaName: SCHEMA,
      threadId: "t1",
      ownerUserId: "u1",
      orgId: "org-1",
      projectId: null,
      teamId: null,
      creatorTeamIds: ["team-B", "team-A"],
      scalars: null,
      title: null,
      createdAt: null,
      updatedAt: null,
    });
    expect(JSON.parse(q.values[9] as string)).toEqual({
      v: 1,
      orgId: "org-1",
      teamIds: ["team-A", "team-B"],
      originatingHumanUserId: "u1",
    });
  });

  it("carries them through the composed mirror write", () => {
    const [upsert] = buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA,
      thread: { id: "t1", ownerUserId: "u1", messages: [] },
      explicitMirrorOrgId: "org-1",
      creatorTeamIds: ["team-A"],
    });
    expect(JSON.parse(upsert.values[9] as string).teamIds).toEqual(["team-A"]);
  });

  it("delivers a skill assigned at the creator's team on the conversation it created", () => {
    const [upsert] = buildAssistantThreadMirrorQueries({
      schemaName: SCHEMA,
      thread: { id: "t1", ownerUserId: "u1", messages: [] },
      explicitMirrorOrgId: "org-1",
      creatorTeamIds: ["team-A"],
    });
    const delivered = resolveEffectiveAssignedSkills(
      [{ skillId: "s-team", scopeKind: "team", scopeId: "team-A" }],
      { snapshot: upsert.values[9], durableOrgId: "org-1" },
    );
    expect(delivered.skillIds).toEqual(["s-team"]);
  });

  it("an absent list still freezes no team layer", () => {
    const q = buildAssistantThreadMirrorUpsertQuery({
      schemaName: SCHEMA, threadId: "t1", ownerUserId: "u1", orgId: "org-1", projectId: null,
      teamId: null, scalars: null, title: null, createdAt: null, updatedAt: null,
    });
    expect(JSON.parse(q.values[9] as string).teamIds).toEqual([]);
  });
});
