import "server-only";

import {
  readerIsAdmitted,
  schemaIdent,
  threadContentQueries,
  threadPayloadFromRows,
  threadRowQuery,
  type ThreadReader,
} from "@/lib/assistant-thread-store";
import { getPostgresAsyncPool } from "@/lib/postgres-async";
import { getPostgresConnectionString } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";

/**
 * ONE thread for ONE reader (cinatra#7807). The permission is asked about the row
 * whose messages are returned: in one `REPEATABLE READ` transaction the row is
 * read, the reader's rule is asked about it, and only after a yes are the
 * messages read, from the same snapshot.
 *
 * Returns null for a thread that is absent, refused or without durable content.
 */
export async function readAssistantThreadSnapshot(
  threadId: string,
  reader: ThreadReader,
): Promise<Record<string, unknown> | null> {
  ensurePostgresSchema();
  const schema = schemaIdent();
  const client = await getPostgresAsyncPool(getPostgresConnectionString()).connect();
  const run = async (query: { text: string; values: unknown[] }) =>
    (await client.query(query.text, query.values)).rows as Array<Record<string, unknown>>;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const [row] = await run(threadRowQuery(schema, threadId, reader));
    let payload: Record<string, unknown> | null = null;
    if (row && readerIsAdmitted(reader, row)) {
      const [turns, pause] = threadContentQueries(schema, threadId);
      payload = threadPayloadFromRows(row, await run(turns), await run(pause));
    }
    await client.query("COMMIT");
    client.release();
    return payload;
  } catch (error) {
    // Destroying the client ends the open transaction with it.
    client.release(true);
    throw error;
  }
}
