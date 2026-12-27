// cinatra#7964 — the statement that refuses a save from an old copy, without a
// database. `thread-write-version-7964.integration.test.ts` asks a real Postgres.
import { describe, expect, it } from "vitest";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { buildThreadWriteVersionQuery, isThreadSaveOutOfDate } = (await import("@/lib/thread-write-version")
  .catch(() => ({}))) as typeof import("@/lib/thread-write-version");

describe("the version of a save", () => {
  it("writes the next version and who saved, in one statement on one conversation", () => {
    expect(buildThreadWriteVersionQuery, "the statement exists").toBeTypeOf("function");
    const q = buildThreadWriteVersionQuery({
      schemaName: 'odd"name', threadId: "t-1", base: { version: 4, writer: { id: "page-1", seq: 9 } },
    });
    expect(q.text).toContain('UPDATE "odd""name"."assistant_threads"');
    expect(q.text).toMatch(/WHERE id = \$1\s+RETURNING write_version/);
    expect(q.values).toEqual(["t-1", 4, "page-1", 9]);
  });

  it("knows its own refusal by the text that Postgres puts into the message", () => {
    expect(isThreadSaveOutOfDate, "the check exists").toBeTypeOf("function");
    const refusal = 'invalid input syntax for type bigint: "conversation-save-out-of-date: t-1"';
    expect(isThreadSaveOutOfDate(new Error(refusal))).toBe(true);
    // A database that has not got the column yet is a fault, not an old copy.
    expect(isThreadSaveOutOfDate(new Error('column "write_version" does not exist'))).toBe(false);
    expect(isThreadSaveOutOfDate(refusal)).toBe(false);
  });
});
