import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// service.ts lives in packages/notifications/src/service.ts and reaches Postgres through the
// injected NotificationsHostAdapters (no direct @/lib/database /
// @/lib/postgres-sync import). We register a mock adapter via
// `setNotificationsHostAdapters` (imported from the /server ergonomic
// re-export — the correct path for NON-boot test callers) in beforeEach and
// assert the SQL via the same lastSql()/lastValues() helper shape against
// the adapter's runPostgresQueriesSync mock.
import {
  countUnreadForUser,
  createBackgroundProgressNotification,
  createNotificationForRecipient,
  listNotificationsForUser,
  listNotificationsKeysetForUser,
  markAllNotificationsReadForUser,
  markNotificationsReadThroughForUser,
  markNotificationReadForUser,
  markNotificationUnreadForUser,
  markNotificationsReadByHrefPrefixForUser,
  setNotificationsHostAdapters,
} from "@cinatra-ai/notifications/server";
import type { NotificationsHostAdapters } from "@cinatra-ai/notifications/server";

const runQueriesMock =
  vi.fn<NotificationsHostAdapters["runPostgresQueriesSync"]>();

/** The awaited runner of the list (cinatra#9008). */
const runAsyncMock =
  vi.fn<NonNullable<NotificationsHostAdapters["runPostgresQueriesAsync"]>>();

function registerAdapter(): void {
  setNotificationsHostAdapters({
    getPostgresConnectionString: () => "postgres://stub",
    ensurePostgresSchema: vi.fn(),
    postgresSchema: "cinatra_test",
    runPostgresQueriesSync: runQueriesMock,
    runPostgresQueriesAsync: runAsyncMock,
    // Not exercised by service.ts, but required by the adapter contract.
    getAuthSession: async () => null,
    buildActorContext: async () => {
      throw new Error("not used in service.test.ts");
    },
  });
}

function lastSql(): string {
  const calls = runQueriesMock.mock.calls;
  const last = calls[calls.length - 1]![0];
  return last.queries[0]!.text;
}

function lastValues(): unknown[] {
  const calls = runQueriesMock.mock.calls;
  const last = calls[calls.length - 1]![0];
  return last.queries[0]!.values ?? [];
}

beforeEach(() => {
  runQueriesMock.mockReset();
  runAsyncMock.mockReset();
  registerAdapter();
});

describe("listNotificationsForUser", () => {
  // The synchronous runner stops the whole server, so the list never calls it. It
  // answers with no rows here, so that a call shows in what the cases expect.
  beforeEach(() => {
    runQueriesMock.mockReturnValue([{ rows: [] }]);
  });
  afterEach(() => {
    expect(runQueriesMock).not.toHaveBeenCalled();
  });

  it("returns [] when userId is empty", async () => {
    expect(await listNotificationsForUser("")).toEqual([]);
    expect(runAsyncMock).not.toHaveBeenCalled();
  });

  it("issues a scoped SELECT and maps rows to NotificationRecord", async () => {
    runAsyncMock.mockResolvedValueOnce([
      {
        rows: [
          {
            id: "n-1",
            user_id: "u-1",
            recipient_kind: "user",
            recipient_id: "u-1",
            topic: "user:u-1",
            kind: "error",
            title: "Job failed",
            body: "boom",
            href: "/jobs/1",
            metadata: { tag: "x" },
            source_job_id: "j-1",
            source_job_name: "blog-post-idea-generation",
            created_at: new Date("2026-01-01T00:00:00Z"),
            read_at: null,
          },
        ],
      },
    ]);
    const records = await listNotificationsForUser("u-1");
    expect(runAsyncMock).toHaveBeenCalledTimes(1);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: "n-1",
      userId: "u-1",
      kind: "error",
      title: "Job failed",
      body: "boom",
      href: "/jobs/1",
      sourceJobId: "j-1",
      sourceJobName: "blog-post-idea-generation",
    });
    expect(records[0]!.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(records[0]!.readAt).toBeUndefined();
    const query = runAsyncMock.mock.lastCall![0].queries[0]!;
    expect(query.text).toContain("WHERE user_id = $1");
    expect(query.values).toEqual(["u-1", 200]);
  });

  it("drops rows missing id or user_id (defensive)", async () => {
    runAsyncMock.mockResolvedValueOnce([
      { rows: [{ id: null, user_id: "u-1" }, { id: "n-2", user_id: null }] },
    ]);
    expect(await listNotificationsForUser("u-1")).toEqual([]);
  });
});

describe("countUnreadForUser", () => {
  it("returns 0 when userId is empty", () => {
    expect(countUnreadForUser("")).toBe(0);
    expect(runQueriesMock).not.toHaveBeenCalled();
  });

  it("returns the SELECT COUNT(*) result", () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [{ n: 4 }] }]);
    expect(countUnreadForUser("u-1")).toBe(4);
    expect(lastSql()).toContain("WHERE user_id = $1 AND read_at IS NULL");
  });
});

describe("createNotificationForRecipient", () => {
  it("inserts exactly one row for a {kind:user} recipient with sourceJobId dedupe", async () => {
    runQueriesMock.mockReturnValueOnce([
      {
        rows: [
          {
            id: "n-x",
            user_id: "u-1",
            recipient_kind: "user",
            recipient_id: "u-1",
            topic: "user:u-1",
            kind: "success",
            title: "Done",
            body: "ok",
          },
        ],
      },
    ]);
    const out = await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      {
        title: "Done",
        body: "ok",
        kind: "success",
        sourceJobId: "j-7",
        sourceJobName: "blog-post-idea-generation",
      },
    );
    expect(out).toHaveLength(1);
    expect(runQueriesMock).toHaveBeenCalledTimes(1);
    const sql = lastSql();
    expect(sql).toContain("INSERT INTO");
    expect(sql).toContain("ON CONFLICT (user_id, source_job_id, kind)");
    expect(sql).toContain("DO NOTHING");
    const values = lastValues();
    // params: id, user_id, recipient_kind, recipient_id, topic, kind, title,
    //         body, href, metadata, source_job_id, source_job_name, dedupe_key
    expect(values[1]).toBe("u-1");
    expect(values[2]).toBe("user");
    expect(values[4]).toBe("user:u-1");
    expect(values[5]).toBe("success");
    expect(values[10]).toBe("j-7");
    expect(values[11]).toBe("blog-post-idea-generation");
  });

  it("returns [] when ON CONFLICT swallows a duplicate insert", async () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [] }]);
    const out = await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      { title: "dup", sourceJobId: "j-7" },
    );
    expect(out).toEqual([]);
  });

  it("returns [] when an admins recipient has zero matching users", async () => {
    // first call: resolveRecipientToUserIds → admins query → []
    runQueriesMock.mockReturnValueOnce([{ rows: [] }]);
    const out = await createNotificationForRecipient(
      { kind: "admins" },
      { title: "x" },
    );
    expect(out).toEqual([]);
  });

  it("autoMarkRead inlines read_at = now() in the INSERT", async () => {
    runQueriesMock.mockReturnValueOnce([
      {
        rows: [
          {
            id: "n-1",
            user_id: "u-1",
            recipient_kind: "user",
            recipient_id: "u-1",
            topic: "user:u-1",
            kind: "info",
            title: "Running",
            body: "Started.",
            read_at: new Date("2026-05-15T20:00:00Z"),
          },
        ],
      },
    ]);
    const out = await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      { title: "Running", body: "Started.", kind: "info", sourceJobId: "j-9" },
      { autoMarkRead: true },
    );
    expect(out).toHaveLength(1);
    const sql = lastSql();
    // The SQL must inline `now()` as the read_at value when autoMarkRead is on,
    // NOT a separate UPDATE statement — keeps the LISTEN/NOTIFY trigger
    // payload carrying the final read state to SSE flyout listeners on the
    // initial INSERT (drizzle-store.ts:573 has no AFTER UPDATE trigger).
    expect(sql).toContain("created_at, read_at");
    expect(sql).toContain("now(), now()");
    expect(sql).not.toContain("UPDATE");
  });

  it("default (no options) leaves read_at NULL in the INSERT", async () => {
    runQueriesMock.mockReturnValueOnce([
      {
        rows: [
          {
            id: "n-1",
            user_id: "u-1",
            recipient_kind: "user",
            recipient_id: "u-1",
            topic: "user:u-1",
            kind: "success",
            title: "Done",
            body: "ok",
          },
        ],
      },
    ]);
    await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      { title: "Done", kind: "success" },
    );
    const sql = lastSql();
    expect(sql).toContain("now(), NULL");
  });
});

// ---------------------------------------------------------------------------
// General dedupeKey (issue #50 — "notification flyout shows the same
// notification twice"). A stable dedupeKey makes repeated writes of the same
// LOGICAL notification collapse via ON CONFLICT (user_id, dedupe_key)
// DO NOTHING, so the flyout never receives two same-content rows with
// different ids.
// ---------------------------------------------------------------------------
describe("createNotificationForRecipient — general dedupeKey (issue #50)", () => {
  const insertedRow = {
    id: "n-1",
    user_id: "u-1",
    recipient_kind: "user",
    recipient_id: "u-1",
    topic: "user:u-1",
    kind: "info",
    title: "Writing files",
    body: "",
    dedupe_key: "agent-creation-progress:run-1:writing_files",
  };

  it("arbitrates on (user_id, dedupe_key) and binds the key when dedupeKey is set", async () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [insertedRow] }]);
    const out = await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      {
        title: "Writing files",
        kind: "info",
        dedupeKey: "agent-creation-progress:run-1:writing_files",
      },
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.dedupeKey).toBe(
      "agent-creation-progress:run-1:writing_files",
    );
    const sql = lastSql();
    expect(sql).toContain("ON CONFLICT (user_id, dedupe_key)");
    expect(sql).toContain("WHERE dedupe_key IS NOT NULL AND user_id IS NOT NULL");
    expect(sql).toContain("DO NOTHING");
    // The dedupeKey row must NOT arbitrate on the legacy job index — Postgres
    // accepts exactly one conflict target per INSERT.
    expect(sql).not.toContain("ON CONFLICT (user_id, source_job_id, kind)");
    const values = lastValues();
    expect(values[12]).toBe("agent-creation-progress:run-1:writing_files");
  });

  it("keeps the legacy job conflict target and a NULL dedupe_key when dedupeKey is absent", async () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [insertedRow] }]);
    await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      { title: "Done", kind: "success", sourceJobId: "j-7" },
    );
    const sql = lastSql();
    expect(sql).toContain("ON CONFLICT (user_id, source_job_id, kind)");
    expect(sql).not.toContain("ON CONFLICT (user_id, dedupe_key)");
    expect(lastValues()[12]).toBeNull();
  });

  it("normalizes a blank dedupeKey to NULL (an empty string must never become a unique key)", async () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [insertedRow] }]);
    await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      { title: "Done", kind: "success", dedupeKey: "   " },
    );
    const sql = lastSql();
    expect(sql).toContain("ON CONFLICT (user_id, source_job_id, kind)");
    expect(sql).not.toContain("ON CONFLICT (user_id, dedupe_key)");
    expect(lastValues()[12]).toBeNull();
  });

  it("returns [] when the dedupe_key conflict swallows the duplicate write (regression: issue #50)", async () => {
    // Second write of the same logical notification: ON CONFLICT DO NOTHING
    // returns no row — no second flyout entry, no SSE trigger fire.
    runQueriesMock.mockReturnValueOnce([{ rows: [] }]);
    const out = await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      {
        title: "Writing files",
        kind: "info",
        dedupeKey: "agent-creation-progress:run-1:writing_files",
      },
    );
    expect(out).toEqual([]);
  });
});

describe("createBackgroundProgressNotification", () => {
  it("emits an info-kind, auto-read row with metadata.progress.running", async () => {
    runQueriesMock.mockReturnValueOnce([
      {
        rows: [
          {
            id: "n-1",
            user_id: "u-1",
            recipient_kind: "user",
            recipient_id: "u-1",
            topic: "user:u-1",
            kind: "info",
            title: "Blog Post Idea Generation in progress",
            body: "Started.",
            source_job_id: "j-42",
            source_job_name: "blog-post-idea-generation",
            metadata: {
              category: "background_process",
              progress: { status: "running", jobId: "j-42" },
            },
            read_at: new Date("2026-05-15T20:00:00Z"),
          },
        ],
      },
    ]);
    const out = await createBackgroundProgressNotification({
      recipient: { kind: "user", userId: "u-1" },
      jobId: "j-42",
      jobName: "blog-post-idea-generation",
      title: "Blog Post Idea Generation in progress",
      body: "Started.",
    });
    expect(out).toHaveLength(1);
    const values = lastValues();
    // kind index is 5; metadata index is 9; source_job_id index is 10
    expect(values[5]).toBe("info");
    expect(values[10]).toBe("j-42");
    expect(values[11]).toBe("blog-post-idea-generation");
    const metadata = JSON.parse(values[9] as string) as {
      category: string;
      progress: { status: string; jobId: string; jobName: string };
    };
    expect(metadata.category).toBe("background_process");
    expect(metadata.progress.status).toBe("running");
    expect(metadata.progress.jobId).toBe("j-42");
    expect(metadata.progress.jobName).toBe("blog-post-idea-generation");
    const sql = lastSql();
    // autoMarkRead path → read_at = now() inline.
    expect(sql).toContain("now(), now()");
  });

  it("threads an optional href into the INSERT", async () => {
    runQueriesMock.mockReturnValueOnce([
      {
        rows: [
          {
            id: "n-1",
            user_id: "u-1",
            recipient_kind: "user",
            recipient_id: "u-1",
            topic: "user:u-1",
            kind: "info",
            title: "Agent run in progress",
            body: "Started.",
            href: "/agents/cinatra-ai/foo/R1",
            source_job_id: "j-99",
            read_at: new Date("2026-05-17T20:00:00Z"),
          },
        ],
      },
    ]);
    await createBackgroundProgressNotification({
      recipient: { kind: "user", userId: "u-1" },
      jobId: "j-99",
      jobName: "agent-builder-execution",
      title: "Agent run in progress",
      href: "/agents/cinatra-ai/foo/R1",
    });
    // href is param index 8.
    expect(lastValues()[8]).toBe("/agents/cinatra-ai/foo/R1");
  });
});

describe("markNotificationReadForUser", () => {
  it("UPDATE is scoped to the caller's userId AND notification id", () => {
    markNotificationReadForUser({ userId: "u-9", notificationId: "n-2" });
    expect(runQueriesMock).toHaveBeenCalledTimes(1);
    expect(lastSql()).toContain("UPDATE");
    expect(lastSql()).toContain("WHERE user_id = $1 AND id = $2");
    expect(lastValues()).toEqual(["u-9", "n-2"]);
  });

  it("no-ops when userId is empty", () => {
    markNotificationReadForUser({ userId: "", notificationId: "n-2" });
    expect(runQueriesMock).not.toHaveBeenCalled();
  });

  it("no-ops when notificationId is empty", () => {
    markNotificationReadForUser({ userId: "u-9", notificationId: "" });
    expect(runQueriesMock).not.toHaveBeenCalled();
  });
});

// The first non-monotonic read-state write (cinatra#2379): every mutation
// above only ever moves `read_at` forward via COALESCE(read_at, now()); this
// one sets it back to NULL unconditionally, scoped to the caller's own row.
describe("markNotificationUnreadForUser", () => {
  it("UPDATE sets read_at = NULL, scoped to the caller's userId AND notification id", () => {
    markNotificationUnreadForUser({ userId: "u-9", notificationId: "n-2" });
    expect(runQueriesMock).toHaveBeenCalledTimes(1);
    expect(lastSql()).toContain("UPDATE");
    expect(lastSql()).toContain("SET read_at = NULL");
    expect(lastSql()).toContain("WHERE user_id = $1 AND id = $2");
    expect(lastValues()).toEqual(["u-9", "n-2"]);
  });

  it("is unconditional — unlike the read-state writes, it does NOT COALESCE", () => {
    markNotificationUnreadForUser({ userId: "u-9", notificationId: "n-2" });
    expect(lastSql()).not.toContain("COALESCE");
  });

  it("no-ops when userId is empty", () => {
    markNotificationUnreadForUser({ userId: "", notificationId: "n-2" });
    expect(runQueriesMock).not.toHaveBeenCalled();
  });

  it("no-ops when notificationId is empty", () => {
    markNotificationUnreadForUser({ userId: "u-9", notificationId: "" });
    expect(runQueriesMock).not.toHaveBeenCalled();
  });

  it("is scoped to the CALLING viewer's userId — it can never target another user's row even if a foreign notificationId is supplied", () => {
    markNotificationUnreadForUser({ userId: "u-9", notificationId: "n-owned-by-someone-else" });
    expect(lastValues()).toEqual(["u-9", "n-owned-by-someone-else"]);
    // The WHERE clause always AND-scopes on user_id = $1 (the caller), so a
    // notification id belonging to a different user simply matches zero rows
    // instead of ever being reachable cross-user.
    expect(lastSql()).toContain("WHERE user_id = $1 AND id = $2");
  });

  it("unread -> read -> unread round-trips at the service layer (same id, same viewer)", () => {
    markNotificationReadForUser({ userId: "u-9", notificationId: "n-rt" });
    expect(lastSql()).toContain("SET read_at = COALESCE(read_at, now())");
    markNotificationUnreadForUser({ userId: "u-9", notificationId: "n-rt" });
    expect(lastSql()).toContain("SET read_at = NULL");
    markNotificationReadForUser({ userId: "u-9", notificationId: "n-rt" });
    expect(lastSql()).toContain("SET read_at = COALESCE(read_at, now())");
    expect(runQueriesMock).toHaveBeenCalledTimes(3);
  });
});

describe("markNotificationsReadByHrefPrefixForUser", () => {
  it("matches exact href OR href LIKE prefix/% scoped to userId", () => {
    markNotificationsReadByHrefPrefixForUser({
      userId: "u-9",
      hrefPrefix: "/jobs",
    });
    expect(runQueriesMock).toHaveBeenCalledTimes(1);
    expect(lastSql()).toContain("href = $2 OR href LIKE $3");
    expect(lastValues()).toEqual(["u-9", "/jobs", "/jobs/%"]);
  });

  it("no-ops on empty userId or empty prefix", () => {
    markNotificationsReadByHrefPrefixForUser({
      userId: "",
      hrefPrefix: "/x",
    });
    markNotificationsReadByHrefPrefixForUser({
      userId: "u-1",
      hrefPrefix: "",
    });
    expect(runQueriesMock).not.toHaveBeenCalled();
  });
});

describe("markAllNotificationsReadForUser", () => {
  it("UPDATE is scoped to the caller's unread rows only", () => {
    markAllNotificationsReadForUser("u-9");
    expect(runQueriesMock).toHaveBeenCalledTimes(1);
    expect(lastSql()).toContain("UPDATE");
    expect(lastSql()).toContain("WHERE user_id = $1 AND read_at IS NULL");
    expect(lastValues()).toEqual(["u-9"]);
  });

  it("no-ops when userId is empty", () => {
    markAllNotificationsReadForUser("");
    expect(runQueriesMock).not.toHaveBeenCalled();
  });
});

// The scoped mark-all-read watermark for the /notifications v2 feed
// (cinatra#1557). Bounding the UPDATE to the boundary row's FULL-precision
// `created_at` — resolved server-side from `boundaryId` — is what closes the
// read-state race. The predicate marks STRICTLY-older rows plus the boundary row
// itself (`n.created_at < b.created_at OR n.id = b.id`); it does NOT tie-break by
// the random-UUID `id`, so a notification inserted CONCURRENTLY at or after the
// boundary's microsecond is provably outside the WHERE regardless of its UUID,
// and this single atomic UPDATE can never mark it read.
describe("markNotificationsReadThroughForUser", () => {
  it("UPDATE is scoped to the caller's unread rows STRICTLY older than the boundary (plus the boundary itself), resolved from boundaryId", () => {
    markNotificationsReadThroughForUser({ userId: "u-9", boundaryId: "n-boundary" });
    expect(runQueriesMock).toHaveBeenCalledTimes(1);
    const sql = lastSql();
    expect(sql).toContain("UPDATE");
    expect(sql).toContain("n.user_id = $1");
    expect(sql).toContain("n.read_at IS NULL");
    // The boundary row is joined (its id is the PK) and BOTH sides are scoped to
    // the caller — no cross-user row is reachable, and the boundary can only be
    // the caller's own row.
    expect(sql).toContain("FROM");
    expect(sql).toContain("AS b");
    expect(sql).toContain("b.id = $2");
    expect(sql).toContain("b.user_id = $1");
    // Strict microsecond comparison + boundary identity — NO id tie-break (random
    // UUIDs can't order simultaneous rows), NO ms-truncation. A same-microsecond
    // concurrent insert is excluded regardless of its UUID.
    expect(sql).toContain("(n.created_at < b.created_at OR n.id = b.id)");
    expect(sql).not.toContain("(n.created_at, n.id) <=");
    expect(sql).not.toContain("date_trunc");
    expect(sql).not.toContain("interval '1 millisecond'");
    expect(lastValues()).toEqual(["u-9", "n-boundary"]);
  });

  it("never issues a blanket all-rows UPDATE — the boundary bound always follows read_at IS NULL", () => {
    markNotificationsReadThroughForUser({ userId: "u-9", boundaryId: "n-boundary" });
    // The blanket path (markAllNotificationsReadForUser) terminates at
    // `read_at IS NULL`. Here the strict-boundary bound must follow it, so a row
    // at/after the boundary's microsecond is never in scope.
    const normalized = lastSql().replace(/\s+/g, " ");
    expect(normalized).toContain(
      "n.read_at IS NULL AND (n.created_at < b.created_at OR n.id = b.id)",
    );
  });

  it("no-ops when userId is empty", () => {
    markNotificationsReadThroughForUser({ userId: "", boundaryId: "n-boundary" });
    expect(runQueriesMock).not.toHaveBeenCalled();
  });

  it("no-ops when the boundaryId is empty (fail-closed: never widens to all)", () => {
    markNotificationsReadThroughForUser({ userId: "u-9", boundaryId: "" });
    expect(runQueriesMock).not.toHaveBeenCalled();
  });
});

// The keyset ("seek") read for the unified /notifications feed (cinatra#1555).
// Proves the WHERE-clause construction for each of the three seek boundaries,
// the newest-first ORDER BY, the LIMIT param + clamp, and the empty-user
// short-circuit.
describe("listNotificationsKeysetForUser", () => {
  it("no boundary → user filter only, ms-truncated newest-first ORDER BY, clamped limit", () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [] }]);
    listNotificationsKeysetForUser({ userId: "u1", limit: 10 });
    expect(lastSql()).toContain("WHERE user_id = $1");
    expect(lastSql()).toContain("ORDER BY date_trunc('milliseconds', created_at) DESC, id DESC");
    expect(lastSql()).toContain("LIMIT $2");
    expect(lastValues()).toEqual(["u1", 10]);
  });

  it("row boundary → index-narrowed ms tuple seek", () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [] }]);
    listNotificationsKeysetForUser({
      userId: "u1",
      limit: 5,
      before: { boundary: "row", createdAt: "2026-01-01T00:00:00.000Z", id: "n9" },
    });
    expect(lastSql()).toContain("created_at < ($2::timestamptz + interval '1 millisecond')");
    expect(lastSql()).toContain("(date_trunc('milliseconds', created_at), id) < ($2::timestamptz, $3::text)");
    expect(lastValues()).toEqual(["u1", "2026-01-01T00:00:00.000Z", "n9", 5]);
  });

  it("createdAtInclusive → created_at < ($2 + 1ms) (whole cursor millisecond still ahead of a cross-stream cursor)", () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [] }]);
    listNotificationsKeysetForUser({
      userId: "u1",
      limit: 5,
      before: { boundary: "createdAtInclusive", createdAt: "2026-01-01T00:00:00.000Z" },
    });
    expect(lastSql()).toContain("created_at < ($2::timestamptz + interval '1 millisecond')");
    // No tuple seek (that's the `row` boundary); ORDER BY still ms-truncates.
    expect(lastSql()).not.toContain("(date_trunc('milliseconds', created_at), id)");
    expect(lastValues()).toEqual(["u1", "2026-01-01T00:00:00.000Z", 5]);
  });

  it("createdAtExclusive → created_at < $2 (cursor millisecond already past)", () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [] }]);
    listNotificationsKeysetForUser({
      userId: "u1",
      limit: 5,
      before: { boundary: "createdAtExclusive", createdAt: "2026-01-01T00:00:00.000Z" },
    });
    expect(lastSql()).toMatch(/WHERE user_id = \$1 AND created_at < \$2::timestamptz/);
    expect(lastSql()).not.toContain("interval");
    expect(lastValues()).toEqual(["u1", "2026-01-01T00:00:00.000Z", 5]);
  });

  it("clamps limit to [1, 200]", () => {
    runQueriesMock.mockReturnValue([{ rows: [] }]);
    listNotificationsKeysetForUser({ userId: "u1", limit: 9999 });
    expect(lastValues().at(-1)).toBe(200);
    listNotificationsKeysetForUser({ userId: "u1", limit: 0 });
    expect(lastValues().at(-1)).toBe(1);
    listNotificationsKeysetForUser({ userId: "u1", limit: -3 });
    expect(lastValues().at(-1)).toBe(1);
    runQueriesMock.mockReset();
    registerAdapter();
  });

  it("maps returned rows to records, newest-first order preserved from SQL", () => {
    runQueriesMock.mockReturnValueOnce([
      {
        rows: [
          { id: "n2", user_id: "u1", recipient_kind: "user", topic: "user:u1", kind: "info", title: "later", body: "", created_at: "2026-01-02T00:00:00Z" },
          { id: "n1", user_id: "u1", recipient_kind: "user", topic: "user:u1", kind: "success", title: "earlier", body: "", created_at: "2026-01-01T00:00:00Z" },
        ],
      },
    ]);
    const out = listNotificationsKeysetForUser({ userId: "u1", limit: 10 });
    expect(out.map((r) => r.id)).toEqual(["n2", "n1"]);
    expect(out[0]).toMatchObject({ id: "n2", title: "later", kind: "info" });
  });

  it("empty userId short-circuits with no query", () => {
    listNotificationsKeysetForUser({ userId: "", limit: 10 });
    expect(runQueriesMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// cinatra#2864 — the write-time precondition (`fence`).
//
// A notification whose subject can go terminal at any instant cannot be written
// on a check that ran BEFORE the write: the check is over the moment it returns.
// A `fence` moves the check into the write — the precondition becomes a CTE and
// the INSERT is driven from its rows, so zero rows write nothing, and a
// `FOR UPDATE` precondition additionally serialises the write against whoever
// else mutates that row. The review-gate instance is
// `buildAutoGateNotificationFence` in @cinatra-ai/agents/run-wait-notifier.
// ---------------------------------------------------------------------------

describe("createNotificationForRecipient — fenced write (cinatra#2864)", () => {
  const FENCE = {
    values: ["run-1", "auto-review-abc"],
    precondition:
      `SELECT id FROM "cinatra_test"."artifact_review_gates" ` +
      `WHERE run_id = $1 AND review_task_id = $2 AND status = 'pending' LIMIT 1 FOR UPDATE`,
  };

  it("drives the INSERT from the precondition's rows, in ONE statement", async () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [{ id: "n-1", user_id: "u-1", recipient_kind: "user", topic: "user:u-1", kind: "info", title: "t", body: "" }] }]);
    await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      { title: "A run produced an artifact awaiting review", dedupeKey: "k" },
      { recipientUserIds: ["u-1"], fence: FENCE },
    );

    const sql = lastSql();
    // The precondition is a CTE of the insert, not a query before it: that is
    // what makes the row lock it takes cover the insert it gates.
    expect(sql).toContain("WITH notification_write_fence AS (");
    expect(sql).toContain("FOR UPDATE");
    // The insert's source is a SELECT over that CTE — no rows, no write.
    expect(sql).toContain("FROM notification_write_fence");
    expect(sql).not.toContain("VALUES ($");
    // ONE statement, so it is atomic without needing a transaction wrapper.
    expect(runQueriesMock.mock.calls.at(-1)![0].queries).toHaveLength(1);
  });

  it("numbers the row values BEHIND the fence's own placeholders", async () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [] }]);
    await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      { title: "t", dedupeKey: "k" },
      { recipientUserIds: ["u-1"], fence: FENCE },
    );

    const values = lastValues();
    // The fence owns $1..$2; the row's 13 columns start at $3.
    expect(values.slice(0, 2)).toEqual(["run-1", "auto-review-abc"]);
    expect(values).toHaveLength(2 + 13);
    expect(lastSql()).toContain("$3, $4, $5");
    // The caller never has to know how many columns the insert carries.
    expect(lastSql()).toContain("$15");
  });

  it("returns null when the precondition matched nothing — no row was written", async () => {
    // Zero rows out of the CTE means zero rows inserted, so the RETURNING is
    // empty and the caller learns nothing was minted.
    runQueriesMock.mockReturnValueOnce([{ rows: [] }]);
    const out = await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      { title: "t", dedupeKey: "k" },
      { recipientUserIds: ["u-1"], fence: FENCE },
    );
    expect(out).toEqual([]);
  });

  it("keeps the UNFENCED insert byte-for-byte what it was — every other emitter is untouched", async () => {
    runQueriesMock.mockReturnValueOnce([{ rows: [] }]);
    await createNotificationForRecipient(
      { kind: "user", userId: "u-1" },
      { title: "t", dedupeKey: "k" },
      { recipientUserIds: ["u-1"] },
    );

    const sql = lastSql();
    expect(sql).not.toContain("notification_write_fence");
    expect(sql).toContain("VALUES ($1, $2, $3");
    expect(lastValues()).toHaveLength(13);
  });
});
