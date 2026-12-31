import "server-only";

import { randomUUID } from "node:crypto";
import { getPooledDb } from "@/lib/db/pooled";

// ---------------------------------------------------------------------------
// The three limits on submissions of extensions (cinatra#8895).
//
// A submission is an extension built in the chat that waits for approval: an
// agent (`agent_creation_request`), or a skill or an artifact type
// (`extension_creation_request`), at status `proposed`. All kinds count together.
//
// A limit that is not set is no limit, and none is set on a new instance.
//
// Every submission, and every change of a rejected one, runs one automatic
// check: the fixed rules, and for an agent also the reviewer agents. It calls
// `reserveSubmissionCheck` before that check. The call counts and writes one
// row of `extension_submission_check` under a database lock per organization,
// so of two calls that run at the same moment, in any process, only as many
// pass as there is room for. The row
//   - counts as a check of its author for 24 hours, whatever becomes of it;
//   - holds a place among the open submissions while the check runs. The write
//     of the submission takes the place in its own statement (`takePlaceSql`),
//     so the submission is counted at every moment, and once. Without a write
//     the place is given back (`endSubmissionPlace`), or it ends by itself after
//     PLACE_MINUTES when the process stopped. A submission is never written
//     without its place.
// ---------------------------------------------------------------------------

export type SubmissionKind = "agent" | "artifact" | "skill";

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

const PLACE_MINUTES = 30;
/** A place counts this much longer than a write may take it, so a write at its last moment is counted. */
const PLACE_GRACE = "interval '1 minute'";

const schema = (process.env.SUPABASE_SCHEMA?.trim() || "cinatra").replaceAll('"', '""');
const CHECKS = `"${schema}"."extension_submission_check"`;

const pool = () => getPooledDb({ name: "extension-submission-limits" });

/** The answer when a check ran longer than its place was held. */
export const SUBMISSION_CHECK_TOO_LONG = {
  code: "extension_submission_check_too_long",
  error: "Nothing was saved, because the automatic check took too long. Send this again.",
} as const;

export type SubmissionLimitRefusal = {
  code: "extension_submission_limit_reached";
  limit: keyof SubmissionLimits;
  max: number;
  retryAfter?: string;
  error: string;
};

/** The limits a stored setting holds. A value that is no limit is an error, never "no limit". */
export function submissionLimitsOf(stored: string | null): SubmissionLimits {
  const setting: unknown = stored === null ? {} : JSON.parse(stored);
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

/**
 * Count this automatic check and hold a place for its submission, or refuse by
 * the limit that is reached. Every person is bound, an administrator included.
 */
export async function reserveSubmissionCheck(input: {
  orgId: string;
  authorId: string;
  kind: SubmissionKind;
}): Promise<{ placeId: string } | SubmissionLimitRefusal> {
  const { orgId, authorId, kind } = input;
  const client = await pool().connect();
  let failed: Error | undefined;
  try {
    await client.query("BEGIN");
    // Each statement below reads what is committed when it starts, so it sees
    // everything the holder of the lock before this one wrote.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('cinatra-extension-submissions'), hashtext($1))", [orgId]);
    const answer = await countAndReserve(client, orgId, authorId, kind);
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

type Client = { query: (text: string, values: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };

async function countAndReserve(
  client: Client,
  orgId: string,
  authorId: string,
  kind: SubmissionKind,
): Promise<{ placeId: string } | SubmissionLimitRefusal> {
  const setting = await client.query(`SELECT value FROM "${schema}"."metadata" WHERE key = $1`, [SUBMISSION_LIMITS_METADATA_KEY]);
  const limits = submissionLimitsOf((setting.rows[0]?.value as string | undefined) ?? null);

  // What no limit reads any more: checks older than 24 hours that hold no place.
  await client.query(
    `DELETE FROM ${CHECKS} WHERE org_id = $1 AND started_at <= clock_timestamp() - interval '24 hours'
  AND (running_until IS NULL OR running_until <= clock_timestamp() - ${PLACE_GRACE})`,
    [orgId],
  );

  const open = await client.query(
    `SELECT count(*) FILTER (WHERE author_id = $2)::int AS own, count(*)::int AS everyone FROM (
  SELECT author_id FROM "${schema}"."agent_creation_request" WHERE org_id = $1 AND status = 'proposed'
  UNION ALL
  SELECT author_id FROM "${schema}"."extension_creation_request" WHERE org_id = $1 AND status = 'proposed'
  UNION ALL
  SELECT author_id FROM ${CHECKS} WHERE org_id = $1 AND running_until > clock_timestamp() - ${PLACE_GRACE}
) AS open_submissions`,
    [orgId, authorId],
  );
  const { own, everyone } = open.rows[0] as { own: number; everyone: number };
  if (limits.openPerPerson !== null && own >= limits.openPerPerson) return refusal("openPerPerson", limits.openPerPerson);
  if (limits.openInOrganization !== null && everyone >= limits.openInOrganization) {
    return refusal("openInOrganization", limits.openInOrganization);
  }

  if (limits.checksPerPersonIn24Hours !== null) {
    // The check that has to leave the 24 hours before there is room again.
    const last = await client.query(
      `SELECT started_at + interval '24 hours' AS room_at FROM ${CHECKS}
WHERE org_id = $1 AND author_id = $2 AND started_at > clock_timestamp() - interval '24 hours'
ORDER BY started_at DESC OFFSET $3 LIMIT 1`,
      [orgId, authorId, limits.checksPerPersonIn24Hours - 1],
    );
    if (last.rows[0]) {
      // The sentence names a whole minute, so the next one is named.
      const roomAt = (last.rows[0].room_at as Date).getTime();
      return refusal("checksPerPersonIn24Hours", limits.checksPerPersonIn24Hours, new Date(Math.ceil(roomAt / 60_000) * 60_000));
    }
  }

  const placeId = randomUUID();
  await client.query(
    `INSERT INTO ${CHECKS} (id, org_id, author_id, kind, started_at, running_until)
VALUES ($1, $2, $3, $4, clock_timestamp(), clock_timestamp() + interval '${PLACE_MINUTES} minutes')`,
    [placeId, orgId, authorId, kind],
  );
  return { placeId };
}

/**
 * The part of a write that takes the place of its check: it returns a row while
 * the place is held, and gives the place back. `param` is the place's id.
 */
export function takePlaceSql(param: string): string {
  return `UPDATE ${CHECKS} SET running_until = NULL WHERE id = ${param} AND running_until > clock_timestamp() RETURNING id`;
}

/**
 * Give the place back when nothing was written; the check stays counted. A
 * failure here never hides the answer of the submission: the place then ends by itself.
 */
export async function endSubmissionPlace(placeId: string): Promise<void> {
  try {
    await pool().query(`UPDATE ${CHECKS} SET running_until = NULL WHERE id = $1`, [placeId]);
  } catch (error) {
    console.error("[extension-submissions] a place was not given back:", error instanceof Error ? error.message : String(error));
  }
}
