/**
 * THE LIMITS OF A TEST RUN (cinatra#6310). An agent that is installed only to be tried out before its proposal is
 * decided carries the id of that proposal's request on its own row (`agent_templates.test_of_request`), written by the
 * INSERT that creates the row. Everything else is read from there: a run is a test run when its agent carries the mark.
 *
 * A test run only reads, and writes only what is its own (`allowedInTestAgentRun` in ./inventory-augment). Anything
 * else runs only when a person released that call.
 */
import "server-only";

/** The code and the sentence a call of a test run is refused with. */
export const TEST_RUN_REFUSED = "test_run_only_reads";
export const TEST_RUN_REFUSED_SENTENCE =
  "This agent is being tried out before its approval. Its runs only read, and write only their own results, so this call was not made.";

export type PackageJobAgentRun = Readonly<{ runId: string; orgId: string; publishDecisionId: string | null }>;

/**
 * cinatra#6459: the agent run the running package job was queued from, read
 * from the package-job worker frame (`extension-job-dispatch.ts`) by its
 * globalThis key, with no import edge; undefined when no package job runs or
 * the job was not queued from a run.
 */
export function packageJobAgentRun(): PackageJobAgentRun | undefined {
  const frame = (globalThis as unknown as Record<symbol, { getStore(): unknown } | undefined>)[
    Symbol.for("@cinatra-ai/host:package-job-worker-frame")
  ]?.getStore() as { agentRun?: PackageJobAgentRun } | undefined;
  return frame?.agentRun;
}

/**
 * The run that the current call works for: the run its frame or actor names, otherwise the run that queued the running
 * package job, which names none. Every check of a test run that has no run of its own request asks this.
 */
export function runOfCall(named: string | null | undefined): string | undefined {
  return named || packageJobAgentRun()?.runId;
}

async function firstRow(text: (schema: string) => string, values: unknown[]): Promise<Record<string, unknown> | undefined> {
  const [{ runPostgresQueriesAsync }, { getPostgresConnectionString, postgresSchema }] = await Promise.all([
    import("@/lib/postgres-async"),
    import("@/lib/postgres-config"),
  ]);
  const [found] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{ text: text(`"${postgresSchema.replaceAll('"', '""')}"`), values }],
  });
  return found?.rows[0] as Record<string, unknown> | undefined;
}

/**
 * Whether a run is limited as a test run. Only a run that is found, with its agent, and whose agent carries no mark is
 * an ordinary one: an unknown run, a run without its agent and a failed look answer true. Never throws.
 */
export async function isTestAgentRun(runId: string): Promise<boolean> {
  try {
    const row = await firstRow((schema) => `SELECT t.test_of_request IS NULL AS ordinary
      FROM ${schema}."agent_runs" r JOIN ${schema}."agent_templates" t ON t.id = r.template_id
      WHERE r.id = $1`, [runId]);
    return row?.ordinary !== true;
  } catch {
    return true;
  }
}

/**
 * Whether the object is this run's own: the run created it, every recorded change of it names this run, and the content
 * that the caller read is what the last of them wrote. The object's row does not answer this: its `run_id` stays when
 * somebody else changes the object. An object without a recorded creation and a failed look answer false. Never throws.
 *
 * The caller's write pins the version it read (`collisionGuard`), so a change after that read refuses the write.
 */
export async function objectWrittenOnlyByRun(object: { id: string; data: unknown }, runId: string): Promise<boolean> {
  try {
    const row = await firstRow((schema) => `SELECT bool_or(operation = 'create') AND bool_and(run_id IS NOT DISTINCT FROM $2)
        AND (SELECT after_snapshot->'data' FROM ${schema}."object_change_event"
              WHERE object_id = $1 ORDER BY result_version DESC LIMIT 1) = $3::jsonb AS own
      FROM ${schema}."object_change_event" WHERE object_id = $1`, [object.id, runId, JSON.stringify(object.data)]);
    return row?.own === true;
  } catch {
    return false;
  }
}
