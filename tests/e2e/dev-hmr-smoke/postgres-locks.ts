import { Client } from "pg";
import type { LockLine } from "./smoke-walk";

// Keywords only: whatever else a statement holds cannot match, so its text, its
// parameters and its names never leave the database.
const STATEMENT_KIND = String.raw`(?:^|;)\s*((?:alter|create|drop)\s+(?:unique\s+)?(?:table|index|schema|trigger|function|type|view|sequence|extension)|select|insert|update|delete|with|begin|commit|rollback|lock|truncate|analyze|vacuum|reindex|do|set|grant|comment)\M`;

// Every lock a session waits for, and the locks that its blockers hold on the
// same object. Who blocks whom is Postgres's own answer, pg_blocking_pids: a
// session that only holds a compatible lock is not in it. It names the leader
// for a parallel worker, and 0 for a prepared transaction, which has no process
// (its pid in pg_locks is null). A session that waits ahead in the queue can
// block too; it stands here as a waiting line.
//
// pg_locks and pg_stat_activity are read once. pg_blocking_pids then looks at
// the lock table itself, once for each waiting line: when a lock is taken or
// released in between, a blocker can be missing, or a lock that does not block
// can stand here.
//
// All locks a blocker holds on the object are named, and with a 0 those of every
// prepared transaction on it: at most one line for each lock mode and statement.
// A lock that is not on a relation (an advisory lock, a transaction), or whose
// relation cannot be named from here (another database, not committed yet),
// shows its type in brackets. The statement of a holder is the last one its session sent;
// it need not be the one that took the lock. A prepared transaction shows
// "other". Equal lines are one line. The query has no row limit: the caller
// cuts, and says how many lines it left out.
const LOCKS_QUERY = `
  with locks as materialized (
    select l.*, a.query, coalesce(a.leader_pid, l.pid, 0) as session
    from pg_locks l
    left join pg_stat_activity a on a.pid = l.pid
    where l.pid is distinct from pg_backend_pid()
  ),
  waiting as materialized (
    select locks.*, pg_blocking_pids(pid) as blockers from locks where not granted
  ),
  named as (
    select granted, mode, locktype, database, relation, query from waiting
    union all
    select h.granted, h.mode, h.locktype, h.database, h.relation, h.query
    from locks h
    where h.granted
      and exists (
        select 1 from waiting w
        where h.session = any(w.blockers)
          and (w.locktype, w.database, w.relation, w.page, w.tuple, w.virtualxid, w.transactionid, w.classid, w.objid, w.objsubid)
            is not distinct from
              (h.locktype, h.database, h.relation, h.page, h.tuple, h.virtualxid, h.transactionid, h.classid, h.objid, h.objsubid)
      )
  )
  select distinct
    case when n.granted then 'holds' else 'waits' end as state,
    n.mode as mode,
    coalesce(c.relname::text, '(' || n.locktype || ')') as relation,
    coalesce((
      select string_agg(distinct upper(regexp_replace(m[1], '\\s+', ' ', 'g')), ', ')
      from regexp_matches(n.query, $1, 'gi') as m
    ), 'other') as statement
  from named n
  left join pg_class c on c.oid = n.relation
    and n.database in (0, (select oid from pg_database where datname = current_database()))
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
