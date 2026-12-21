import "server-only";
import { getPooledDb } from "@/lib/db/pooled";
import { getPostgresConnectionString } from "@/lib/postgres-config";

/** One query that locks the row a write depends on, or fails when the write may no longer land (cinatra#5983: a
 *  sender's reply, whose run must still hold that sender's token; packages/agents run-send-fence.ts). */
export type ArtifactWriteGuard = { text: string; values: unknown[] };

/**
 * cinatra#5983: run `write` while the guard's row lock is held. The guard is checked BEFORE anything is stored: when it
 * fails, `write` never starts, so a refused write leaves no ledger row, no resource, no blob row and no bytes. Its lock
 * is held until `write` has ended, so nothing can invalidate the guard between the separate transactions of one
 * artifact write (ledger claim, resource and blob, artifact rows): the change waits for the whole write.
 *
 * The holder has a pool of its own: `write` takes connections of the stores' pools, and a holder that waited for one of
 * those behind other holders could wait for ever. The lock is a share lock, so the write's own share locks on that row
 * pass it. A lost holder connection only drops the lock; the writer repeats the guard in its own transaction.
 */
export async function holdArtifactWriteGuard<T>(guard: ArtifactWriteGuard, write: () => Promise<T>): Promise<T> {
  const client = await getPooledDb({
    name: "artifact-write-guard",
    connectionString: () => getPostgresConnectionString(),
  }).connect();
  try {
    await client.query("BEGIN");
    await client.query(guard.text, guard.values);
    return await write();
  } finally {
    // Nothing was written on this connection: ending its transaction only releases the lock.
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}
