import { Client } from "pg";
import type { LockLine } from "./smoke-walk";

// Keywords only: whatever else a statement holds cannot match, so its text, its
// parameters and its names never leave the database.
const STATEMENT_KIND = String.raw`(?:^|;)\s*((?:alter|create|drop)\s+(?:unique\s+)?(?:table|index|schema|trigger|function|type|view|sequence|extension)|select|insert|update|delete|with|begin|commit|rollback|lock|truncate|analyze|vacuum|reindex|do|set|grant|comment)\M`;

// Every lock a session waits for, and every lock held on the same object. A lock
// that is not on a relation (an advisory lock, a transaction) shows its type in
// brackets. The statement of a holder is the last one its session sent; it need
// not be the one that took the lock. A prepared transaction has no session; its
// locks count too, with the statement "other". Equal lines are one line. The
// query has no row limit: the caller cuts, and says how many lines it left out.
const LOCKS_QUERY = `
  select distinct
    case when l.granted then 'holds' else 'waits' end as state,
    l.mode as mode,
    coalesce(c.relname::text, '(' || l.locktype || ')') as relation,
    coalesce((
      select string_agg(distinct upper(regexp_replace(m[1], '\\s+', ' ', 'g')), ', ')
      from regexp_matches(a.query, $1, 'gi') as m
    ), 'other') as statement
  from pg_locks l
  left join pg_stat_activity a on a.pid = l.pid
  left join pg_class c on c.oid = l.relation
    and l.database in (0, (select oid from pg_database where datname = current_database()))
  where l.pid is distinct from pg_backend_pid()
    and exists (
      select 1 from pg_locks w
      where not w.granted
        and (w.locktype, w.database, w.relation, w.page, w.tuple, w.virtualxid, w.transactionid, w.classid, w.objid, w.objsubid)
          is not distinct from
            (l.locktype, l.database, l.relation, l.page, l.tuple, l.virtualxid, l.transactionid, l.classid, l.objid, l.objsubid)
    )
  order by state, relation, mode`;

/** Reads the locks once, over a connection of its own with short limits. */
export async function readPostgresLocks(): Promise<LockLine[]> {
  const client = new Client({
    connectionString: process.env.SUPABASE_DB_URL,
    connectionTimeoutMillis: 3_000,
    query_timeout: 3_000,
    statement_timeout: 3_000,
  });
  // A connection that breaks later must not end the test process.
  client.on("error", () => undefined);
  try {
    await client.connect();
    return (await client.query<LockLine>(LOCKS_QUERY, [STATEMENT_KIND])).rows;
  } finally {
    void client.end().catch(() => undefined);
  }
}
