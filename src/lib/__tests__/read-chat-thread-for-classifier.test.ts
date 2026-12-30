import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

// The chat-thread reader used by the classifier signal intake path. Its ONE
// statement holds the deny rules and returns the last messages or no row, so who
// may read which chat is proven on a real database:
// src/lib/artifacts/__tests__/place-of-chat-file.integration.test.ts. Here: what
// the reader asks for and that no row means nothing.

const runPostgresQueriesSyncMock = vi.fn();

vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: (...args: unknown[]) =>
    runPostgresQueriesSyncMock(...args),
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

process.env.SUPABASE_DB_URL ??= "postgres://test:test@localhost:5432/test";
process.env.SUPABASE_SCHEMA ??= "cinatra_test";

// Relative import bypasses the root vitest stub alias for `@/lib/database` (the
// stub is a minimal helper-only surface and doesn't carry this reader). The
// authorized branch requires the classifier leaf at run time, by a name that
// vitest cannot resolve here, so that branch is read from the source below.
import { readChatThreadForClassifier } from "../database";

const ACTOR = "user-actor-1";
const ORG = "org-x";
const TID = "thread-1";

describe("readChatThreadForClassifier tenant-safety", () => {
  beforeEach(() => {
    runPostgresQueriesSyncMock.mockReset();
  });

  it("asks once, with one statement for the chat, the actor and the organization; no row gives null", () => {
    runPostgresQueriesSyncMock.mockImplementation(() => [{ rows: [] }]);
    expect(
      readChatThreadForClassifier({ threadId: TID, actorUserId: ACTOR, activeOrgId: ORG }),
    ).toBeNull();
    expect(runPostgresQueriesSyncMock).toHaveBeenCalledTimes(1);
    const { queries } = runPostgresQueriesSyncMock.mock.calls[0]?.[0] as {
      queries: Array<{ text: string; values: unknown[] }>;
    };
    expect(queries).toHaveLength(1);
    expect(queries[0]?.values).toEqual([TID, ACTOR, ORG]);
    expect(queries[0]?.text).toContain('."assistant_turns"');
    expect(queries[0]?.text).not.toContain("chat_threads");
  });

  it("strips the messages via the classifier leaf (source-pinned)", () => {
    const source = readFileSync(
      path.join(process.cwd(), "src/lib/database.ts"),
      "utf8",
    );
    const fnStart = source.indexOf("export function readChatThreadForClassifier(");
    expect(fnStart).toBeGreaterThan(-1);
    const nextExport = source.indexOf("\nexport function", fnStart + 1);
    const body = source.slice(fnStart, nextExport === -1 ? undefined : nextExport);
    expect(body).toContain("leaf.stripChatMessagesForClassifier(row.messages");
  });
});
