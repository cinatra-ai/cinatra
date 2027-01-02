import "server-only";
/**
 * The end of an answer, as the database knows it (cinatra#7964).
 *
 * THE END IS WRITTEN ONCE, and only while the answer runs. The caller hears whether the row
 * has it. A run is named by its own id, which only the server makes.
 */
import type { AssistantTurnContent } from "@/lib/assistant-thread-store";
import { runPostgresQueriesAsync } from "@/lib/postgres-async";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";

const TURNS = `"${postgresSchema.replaceAll('"', '""')}"."assistant_turns"`;

/**
 * Close the answer of a run with the text it has. Without `content` the stored text stays.
 *
 * True: the row has this end. It may be given a second time, for a caller that lost the
 * first reply. False: there is nothing to close. The conversation was deleted, and its
 * answer with it, or the answer has another end already.
 */
export async function endAnswer({ runId, status, content }: {
  runId: string;
  status: "completed" | "error";
  content?: AssistantTurnContent;
}): Promise<boolean> {
  const [closed] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{
      text: `UPDATE ${TURNS} SET status = $2, content = COALESCE($3::jsonb, content), updated_at = now()
              WHERE run_id = $1 AND (status = 'running' OR (status = $2 AND content IS NOT DISTINCT FROM COALESCE($3::jsonb, content)))`,
      values: [runId, status, content === undefined ? null : JSON.stringify(content)],
    }],
  });
  return closed?.rowCount === 1;
}
