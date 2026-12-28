// cinatra#7964: the statement that refuses a save from an old copy, without a
// database. `thread-write-version-7964.integration.test.ts` asks a real Postgres.
import { describe, expect, it } from "vitest";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { isThreadSaveOutOfDate } = (await import("@/lib/thread-write-version")
  .catch(() => ({}))) as typeof import("@/lib/thread-write-version");

describe("the version of a save", () => {
  it("knows its own refusal by the text that Postgres puts into the message", () => {
    expect(isThreadSaveOutOfDate, "the check exists").toBeTypeOf("function");
    const refusal = 'invalid input syntax for type bigint: "conversation-save-out-of-date: 0"';
    expect(isThreadSaveOutOfDate(new Error(refusal))).toBe(true);
    // A database that has not got the column yet is a fault, not an old copy.
    expect(isThreadSaveOutOfDate(new Error('column "write_version" does not exist'))).toBe(false);
    expect(isThreadSaveOutOfDate(refusal)).toBe(false);
  });
});
