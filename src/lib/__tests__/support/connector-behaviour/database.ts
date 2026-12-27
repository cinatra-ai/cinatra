import { Client } from "pg"
import { freshDatabase } from "./server"
import { readJson } from "./service"

type Change = { table: string; change: string; row: Record<string, unknown> | null }

export async function database(missing: (what: string) => never) {
  const connectionString = freshDatabase()
  const { ensurePostgresSchema } = await import("@/lib/postgres-schema-init")
  ensurePostgresSchema()
  const client = new Client({ connectionString })
  await client.connect()
  await client.query(`
    INSERT INTO public."user" (id, name, email, "emailVerified")
    SELECT id, id, replace(id, ' ', '-') || '@example.invalid', true
    FROM unnest(ARRAY['administrator', 'another administrator', 'member']) AS people(id);
    INSERT INTO public.organization (id, name, slug, "createdAt") VALUES ('sample', 'Sample', 'sample', now());

    CREATE SCHEMA recording;
    CREATE TABLE recording.changes (
      position bigint GENERATED ALWAYS AS IDENTITY, "table" text, change text, "row" jsonb
    );
    CREATE FUNCTION recording.capture() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO recording.changes ("table", change, "row") VALUES (
        CASE WHEN TG_TABLE_SCHEMA = 'public' THEN 'public.' ELSE '' END || TG_TABLE_NAME,
        CASE TG_OP WHEN 'INSERT' THEN 'inserted' WHEN 'UPDATE' THEN 'updated'
                   WHEN 'DELETE' THEN 'deleted' ELSE 'emptied' END,
        CASE TG_OP WHEN 'TRUNCATE' THEN NULL WHEN 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END
      );
      RETURN NULL;
    END $$;

    CREATE VIEW recording.tables AS
      SELECT c.oid, c.relispartition, format('%I.%I', n.nspname, c.relname) AS target,
             CASE WHEN n.nspname = 'public' THEN 'public.' ELSE '' END || c.relname AS label
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('cinatra', 'public') AND c.relkind IN ('r', 'p');
    CREATE TABLE recording.seeded (label text PRIMARY KEY);
    DO $$
    DECLARE t record;
    BEGIN
      FOR t IN SELECT * FROM recording.tables LOOP
        EXECUTE format('INSERT INTO recording.seeded SELECT %L WHERE EXISTS (SELECT FROM %s)', t.label, t.target);
        -- PostgreSQL copies the parent's row trigger to each partition.
        IF NOT t.relispartition THEN
          EXECUTE format('CREATE TRIGGER record_row AFTER INSERT OR UPDATE OR DELETE ON %s
                          FOR EACH ROW EXECUTE FUNCTION recording.capture()', t.target);
        END IF;
        EXECUTE format('CREATE TRIGGER record_truncate AFTER TRUNCATE ON %s
                        FOR EACH STATEMENT EXECUTE FUNCTION recording.capture()', t.target);
      END LOOP;
    END $$;
  `).catch(async error => {
    await client.end()
    throw error
  })

  async function checkTables() {
    const { rows } = await client.query(`
      SELECT label FROM recording.tables t WHERE (
        SELECT count(*) FROM pg_trigger WHERE tgrelid = t.oid AND tgenabled IN ('O', 'A')
          AND tgfoid = 'recording.capture()'::regprocedure AND tgname IN ('record_row', 'record_truncate')
      ) <> 2`)
    if (rows.length) missing("recording triggers on " + rows[0].label)
  }

  // Setup and earlier saves still count for reset.
  let start = "0"
  async function beginAttempt() {
    start = (await client.query("SELECT coalesce(max(position), 0) AS position FROM recording.changes")).rows[0].position
  }

  async function changes() {
    await checkTables()
    const { rows } = await client.query<{ table: string; change: string; row: string | null }>(`
      SELECT "table", change, "row"::text FROM recording.changes WHERE position > $1 ORDER BY position`, [start])
    return rows.map(({ table, change, row: text }) => {
      const row = text === null ? null : readJson<Change["row"]>(text)
      if (table === "metadata" && row && typeof row.value === "string") {
        try { row.value = readJson(row.value) }
        catch { row.value = { "not JSON": row.value } }
      }
      return { table, change, row }
    })
  }

  async function reset() {
    await checkTables()
    await client.query("BEGIN")
    try {
      await client.query("SET LOCAL session_replication_role = replica")
      const { rows } = await client.query(`
        SELECT DISTINCT c."table" AS label, t.target, s.label IS NOT NULL AS seeded
        FROM recording.changes c LEFT JOIN recording.tables t ON t.label = c."table"
        LEFT JOIN recording.seeded s ON s.label = c."table"`)
      for (const { label, target, seeded } of rows) {
        if (seeded || !target) missing("reset of " + label)
        await client.query(`DELETE FROM ONLY ${target}`)
      }
      await client.query("DELETE FROM recording.changes")
      await client.query("COMMIT")
      start = "0"
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    }
  }

  return { client, beginAttempt, changes, reset, close: () => client.end() }
}
