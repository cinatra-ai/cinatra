import "server-only";
/**
 * Only a save that knows the last state may write a conversation (cinatra#7964).
 *
 * THE DEFECT. A page saves the whole conversation. Two saves can cross, and a tab
 * can hold an old copy: the one that arrives last won, and the text that only the
 * other one had was gone.
 *
 * THE RULE. The conversation has a version, and each save names the version that
 * it started from. It goes in when that is still the version. It also goes in
 * when the last save came from the same page and is not newer: a page may send
 * its next save before the answer to the one before arrived.
 *
 * A STATEMENT BUILDER, NOT AN EXECUTOR. The statement runs LAST in the transaction
 * of the save, after the row went in. It fails when the save is out of date, and
 * the transaction takes everything back.
 *
 * A conversation that was deleted meanwhile: the save makes the row again, with
 * version 0, and then fails here, because it started from a later version.
 */

/** What a save says about itself. */
export type ThreadSaveBase = {
  /**
   * The version that the save started from.
   *
   * TRANSITION (2026-12-27): null, a page from before this rule, still goes in.
   * Such a page can be open while the server is updated. Refuse it one release
   * after the page names its version.
   */
  readonly version: number | null;
  /** The page that saves, and the number of its save. */
  readonly writer: { readonly id: string; readonly seq: number } | null;
};

const OUT_OF_DATE = "conversation-save-out-of-date";

/** The check and the next version, in one statement. Returns `write_version`. */
export function buildThreadWriteVersionQuery(input: {
  schemaName: string;
  threadId: string;
  base: ThreadSaveBase;
}): { text: string; values: unknown[] } {
  const threads = `"${input.schemaName.replaceAll('"', '""')}"."assistant_threads"`;
  // The ELSE is text that is no number, so the statement fails with that text in
  // its message. The synchronous database road hands on nothing but the message.
  return {
    text: `UPDATE ${threads}
              SET write_version = CASE
                    WHEN $2::bigint IS NULL
                      OR write_version = $2::bigint
                      OR (last_writer_id = $3::text AND last_writer_seq <= $4::bigint)
                    THEN write_version + 1
                    ELSE ('${OUT_OF_DATE}: ' || id)::bigint
                  END,
                  last_writer_id = $3::text,
                  last_writer_seq = $4::bigint
            WHERE id = $1
            RETURNING write_version`,
    values: [input.threadId, input.base.version, input.base.writer?.id ?? null, input.base.writer?.seq ?? null],
  };
}

/** True for the failure of a save that was out of date, and for no other failure. */
export function isThreadSaveOutOfDate(error: unknown): boolean {
  return error instanceof Error && error.message.includes(OUT_OF_DATE);
}
