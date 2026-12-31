import "server-only";

import { randomUUID } from "node:crypto";
import { getPooledDb } from "@/lib/db/pooled";
import type { SubmissionKind } from "@/lib/submission-kinds";

// ---------------------------------------------------------------------------
// The three limits on submissions of extensions (cinatra#8895).
//
// A submission is an extension built in the chat that waits for approval: an
// agent (`agent_creation_request`), or a skill or an artifact type
// (`extension_creation_request`), at status `proposed`. All kinds count together.
//
// A limit that is not set is no limit, and none is set on a new instance.
//
// Whatever counts or adds does both in ONE transaction, under ONE database lock
// per organization, held until the commit (`underLock`). A person is counted
// within the organization, so that lock covers all three limits. Of two calls at
// the same moment, in any process, the second counts what the first committed.
//
//   writer                                          the lock
//   ----------------------------------------------  ------------------------------
//   the start of a check, of every kind             taken: counts the submissions
//     (`startSubmissionCheck`)                      and the checks, adds a check
//   a new agent, skill or artifact type             taken: counts the submissions,
//     (`writeSubmission`)                           adds one
//   a changed rejected one, of every kind           taken: the same
//     (`writeSubmission`)
//   an approval, a rejection                        not taken: they only take a
//                                                   submission away, so a count
//                                                   beside them is never too low
//   the publish after an approval, the record of a  not taken: they change no
//     built package or of a sent notification       count
//   a withdrawal, a deletion of a request           there is none
//   an install, archive or removal of an extension  changes no request
//
// The automatic check itself (the fixed rules, and for an agent the reviewer
// agents) runs between the two transactions and holds no lock and no place. When
// it starts, a reached limit saves the person the wait; for the two limits on open
// submissions the count that decides is the one of the write. The limit on checks
// is decided at the start, and a check stays counted for 24 hours whatever becomes of it.
// ---------------------------------------------------------------------------

export type SubmissionLimits = {
  openPerPerson: number | null;
  openInOrganization: number | null;
  checksPerPersonIn24Hours: number | null;
};

/** What the page "Submissions" calls each limit; a refusal names it the same way. */
export const SUBMISSION_LIMIT_LABELS: Record<keyof SubmissionLimits, string> = {
  openPerPerson: "Open submissions per person",
  openInOrganization: "Open submissions in the organization",
  checksPerPersonIn24Hours: "Automatic checks per person in 24 hours",
};

/** The stored setting, a connector-config row of the instance. */
export const SUBMISSION_LIMITS_METADATA_KEY = "connector_config:extension_submissions";

const schema = (process.env.SUPABASE_SCHEMA?.trim() || "cinatra").replaceAll('"', '""');
const CHECKS = `"${schema}"."extension_submission_check"`;

const pool = () => getPooledDb({ name: "extension-submission-limits" });

export type SubmissionLimitRefusal = {
  code: "extension_submission_limit_reached";
  limit: keyof SubmissionLimits;
  max: number;
  retryAfter?: string;
  error: string;
};

/** The limits a stored setting holds. A value that is no limit is an error, never "no limit". */
export function submissionLimitsOf(stored: string | null): SubmissionLimits {
  let setting: unknown = null;
  try {
    setting = stored === null ? {} : JSON.parse(stored);
  } catch {
    // Not JSON: no setting, so the error below.
  }
  if (typeof setting !== "object" || setting === null || Array.isArray(setting)) {
    throw new Error("The stored limits on submissions cannot be read.");
  }
  const read = (key: keyof SubmissionLimits): number | null => {
    const value = (setting as Record<string, unknown>)[key];
    if (value === undefined || value === null) return null;
    if (!Number.isSafeInteger(value) || (value as number) < 1) {
      throw new Error(`The stored limit "${SUBMISSION_LIMIT_LABELS[key]}" cannot be read.`);
    }
    return value as number;
  };
  return {
    openPerPerson: read("openPerPerson"),
    openInOrganization: read("openInOrganization"),
    checksPerPersonIn24Hours: read("checksPerPersonIn24Hours"),
  };
}

const atMost = (max: number, one: string) => `at most ${max} ${one}${max === 1 ? "" : "s"}`;

function refusal(limit: keyof SubmissionLimits, max: number, retryAt?: Date): SubmissionLimitRefusal {
  const reached = `The limit "${SUBMISSION_LIMIT_LABELS[limit]}" is reached: `;
  const change = " An administrator can change this limit.";
  const why = {
    openPerPerson:
      `one person can have ${atMost(max, "submission")} waiting for a decision at the same time. ` +
      "Wait until an administrator approves or rejects one of yours, then send this again.",
    openInOrganization:
      `all people together can have ${atMost(max, "submission")} waiting for a decision at the same time. ` +
      "Wait until an administrator approves or rejects one of them, then send this again.",
    checksPerPersonIn24Hours:
      `one person can run ${atMost(max, "check")} in 24 hours, and every submission and every change runs one. ` +
      `Send this again after ${retryAt?.toISOString().slice(0, 16).replace("T", " ")} UTC.`,
  }[limit];
  return {
    code: "extension_submission_limit_reached",
    limit,
    max,
    ...(retryAt ? { retryAfter: retryAt.toISOString() } : {}),
    error: reached + why + change,
  };
}

type Author = { orgId: string; authorId: string };
type Rows = { rows: Array<Record<string, unknown>> };
/** The open transaction, for the statements of a write. */
export type SubmissionTransaction = { query: (text: string, values?: unknown[]) => Promise<Rows> };

/** Run `work` in one transaction that holds the lock of the organization until its commit. */
async function underLock<T>(orgId: string, work: (tx: SubmissionTransaction) => Promise<T>): Promise<T> {
  const client = await pool().connect();
  let failed: Error | undefined;
  try {
    // Each statement then reads what is committed when it starts, so what follows
    // the lock sees everything its holder before this one wrote.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('cinatra-extension-submissions'), hashtext($1))", [orgId]);
    const answer = await work(client);
    await client.query("COMMIT");
    return answer;
  } catch (error) {
    failed = error instanceof Error ? error : new Error(String(error));
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release(failed);
  }
}

async function readLimits(tx: SubmissionTransaction): Promise<SubmissionLimits> {
  const { rows } = await tx.query(`SELECT value FROM "${schema}"."metadata" WHERE key = $1`, [SUBMISSION_LIMITS_METADATA_KEY]);
  return submissionLimitsOf((rows[0]?.value as string | undefined) ?? null);
}

/** The refusal when no further submission of this person may wait for a decision. */
async function openRefusal(tx: SubmissionTransaction, limits: SubmissionLimits, { orgId, authorId }: Author): Promise<SubmissionLimitRefusal | null> {
  const { rows } = await tx.query(
    `SELECT count(*) FILTER (WHERE author_id = $2)::int AS own, count(*)::int AS everyone FROM (
  SELECT author_id FROM "${schema}"."agent_creation_request" WHERE org_id = $1 AND status = 'proposed'
  UNION ALL
  SELECT author_id FROM "${schema}"."extension_creation_request" WHERE org_id = $1 AND status = 'proposed'
) AS open_submissions`,
    [orgId, authorId],
  );
  const { own, everyone } = rows[0] as { own: number; everyone: number };
  if (limits.openPerPerson !== null && own >= limits.openPerPerson) return refusal("openPerPerson", limits.openPerPerson);
  if (limits.openInOrganization !== null && everyone >= limits.openInOrganization) {
    return refusal("openInOrganization", limits.openInOrganization);
  }
  return null;
}

/**
 * Count the automatic check that is about to run, or answer with the limit that
 * is reached. Every person is bound, an administrator included.
 */
export function startSubmissionCheck({ kind, ...author }: Author & { kind: SubmissionKind }): Promise<SubmissionLimitRefusal | null> {
  return underLock(author.orgId, async (tx) => {
    const limits = await readLimits(tx);
    const full = await openRefusal(tx, limits, author);
    if (full) return full;

    if (limits.checksPerPersonIn24Hours !== null) {
      // The check that has to leave the 24 hours before there is room again. The sentence names
      // a whole minute, so the next one; rounded here, where the time still has its microseconds.
      const last = await tx.query(
        `SELECT date_trunc('minute', started_at + interval '24 hours 1 minute' - interval '1 microsecond') AS room_at FROM ${CHECKS}
WHERE org_id = $1 AND author_id = $2 AND started_at > clock_timestamp() - interval '24 hours'
ORDER BY started_at DESC OFFSET $3 LIMIT 1`,
        [author.orgId, author.authorId, limits.checksPerPersonIn24Hours - 1],
      );
      if (last.rows[0]) {
        return refusal("checksPerPersonIn24Hours", limits.checksPerPersonIn24Hours, last.rows[0].room_at as Date);
      }
    }

    // What no limit reads any more.
    await tx.query(`DELETE FROM ${CHECKS} WHERE org_id = $1 AND started_at <= clock_timestamp() - interval '24 hours'`, [author.orgId]);
    await tx.query(`INSERT INTO ${CHECKS} (id, org_id, author_id, kind, started_at) VALUES ($1, $2, $3, $4, clock_timestamp())`, [
      randomUUID(),
      author.orgId,
      author.authorId,
      kind,
    ]);
    return null;
  });
}

/**
 * Add one submission that waits for a decision: `write` runs in the transaction
 * that counted, or not at all when a limit is reached. Every statement that sets
 * a request to `proposed` goes through here.
 */
export function writeSubmission<T>(author: Author, write: (tx: SubmissionTransaction) => Promise<T>): Promise<T | SubmissionLimitRefusal> {
  return underLock(author.orgId, async (tx) => (await openRefusal(tx, await readLimits(tx), author)) ?? (await write(tx)));
}
