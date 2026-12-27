import { randomBytes } from "node:crypto"
import { Client, Pool } from "pg"
import { isPlaceholderDbUrl } from "../../../../../vitest.placeholder-db-url"
import { readJson } from "./service"

export function freshDatabase(env: Record<string, string | undefined> = process.env) {
  const name = env.CONNECTOR_BEHAVIOUR_DATABASE
  const address = env.SUPABASE_DB_URL
  const url = address && URL.parse(address)
  if (address && url && name && /^connector_behaviour_[0-9a-f]{16}$/.test(name)
    && url.pathname === "/" + name && !url.searchParams.has("database")) {
    return { name, url: address }
  }
  throw new Error("A fresh database is required. Run pnpm test:connector-behaviour.")
}

export function adminUrl(original: string | undefined) {
  if (!original?.trim() || isPlaceholderDbUrl(original.trim())) {
    throw new Error("pnpm test:connector-behaviour requires a real SUPABASE_DB_URL on a scratch PostgreSQL server.")
  }
  const url = new URL(original)
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) throw new Error("Invalid SUPABASE_DB_URL")
  url.searchParams.delete("database")
  url.pathname = "/postgres"
  return url
}

export type Database = { name: string; url: string }

export async function connect<T>(database: Database, work: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: database.url })
  try {
    await client.connect()
    return await work(client)
  } finally {
    await client.end()
  }
}

export function databases() {
  const url = adminUrl(process.env.SUPABASE_DB_URL)
  const admin = new Pool({ connectionString: url.href, max: 1 })
  const created: string[] = []
  async function create(template?: Database) {
    const name = "connector_behaviour_" + randomBytes(8).toString("hex")
    await admin.query("CREATE DATABASE " + name + (template ? " TEMPLATE " + template.name : ""))
    created.push(name)
    await admin.query(`ALTER DATABASE ${name} SET synchronous_commit = off`)
    await admin.query(`ALTER DATABASE ${name} SET timezone = 'UTC'`)
    return { name, url: new URL("/" + name + url.search, url).href }
  }
  async function close() {
    try {
      for (const name of created) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`)
    } finally {
      await admin.end()
    }
  }
  return { create, close }
}

export async function installTriggers(client: Client) {
  await client.query(`
    CREATE SCHEMA recording;
    CREATE TABLE recording.changes (
      position bigint GENERATED ALWAYS AS IDENTITY, "table" text, change text, "row" jsonb,
      json_nulls text[] NOT NULL DEFAULT '{}'
    );
    CREATE FUNCTION recording.capture() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      source record;
      snapshot jsonb;
      field text;
      present boolean;
      names text[] := '{}';
    BEGIN
      IF TG_OP <> 'TRUNCATE' THEN
        IF TG_OP = 'DELETE' THEN source := OLD; ELSE source := NEW; END IF;
        snapshot := to_jsonb(source);
        FOR field IN SELECT key FROM jsonb_each(snapshot) WHERE value = 'null'::jsonb LOOP
          EXECUTE format('SELECT to_jsonb(($1).%I) IS NOT NULL', field) INTO present USING source;
          IF present THEN names := array_append(names, field); END IF;
        END LOOP;
      END IF;
      INSERT INTO recording.changes ("table", change, "row", json_nulls) VALUES (
        CASE WHEN TG_TABLE_SCHEMA = 'public' THEN 'public.' ELSE '' END || TG_TABLE_NAME,
        CASE TG_OP WHEN 'INSERT' THEN 'inserted' WHEN 'UPDATE' THEN 'updated'
                   WHEN 'DELETE' THEN 'deleted' ELSE 'emptied' END,
        snapshot, names
      );
      RETURN NULL;
    END $$;

    CREATE VIEW recording.tables AS
      SELECT c.oid, c.relispartition, format('%I.%I', n.nspname, c.relname) AS target,
             CASE WHEN n.nspname = 'public' THEN 'public.' ELSE '' END || c.relname AS label
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('cinatra', 'public') AND c.relkind IN ('r', 'p');
    DO $$
    DECLARE t record;
    BEGIN
      FOR t IN SELECT * FROM recording.tables LOOP
        -- PostgreSQL copies the parent's row trigger to each partition.
        IF NOT t.relispartition THEN
          EXECUTE format('CREATE TRIGGER record_row AFTER INSERT OR UPDATE OR DELETE ON %s
                          FOR EACH ROW EXECUTE FUNCTION recording.capture()', t.target);
        END IF;
        EXECUTE format('CREATE TRIGGER record_truncate AFTER TRUNCATE ON %s
                        FOR EACH STATEMENT EXECUTE FUNCTION recording.capture()', t.target);
      END LOOP;
    END $$;
  `)
}

type Change = { table: string; change: string; row: Record<string, unknown> | null }

export async function changes(client: Client) {
  const { rows: missing } = await client.query(`
    SELECT label FROM recording.tables t WHERE (
      SELECT count(*) FROM pg_trigger WHERE tgrelid = t.oid AND tgenabled IN ('O', 'A')
        AND tgfoid = 'recording.capture()'::regprocedure AND tgname IN ('record_row', 'record_truncate')
    ) <> 2`)
  if (missing.length) throw new Error("recording triggers on " + missing[0].label)
  const { rows } = await client.query<{ table: string; change: string; row: string | null; json_nulls: string[] }>(`
    SELECT "table", change, "row"::text, json_nulls FROM recording.changes ORDER BY position`)
  return rows.map(({ table, change, row: text, json_nulls }) => {
    const row = text === null ? null : readJson<Change["row"]>(text)
    if (table === "metadata" && row && typeof row.value === "string") {
      try { row.value = readJson(row.value) }
      catch { row.value = { "not JSON": row.value } }
    }
    return { table, change, row, ...(json_nulls.length > 0 && { "JSON null": json_nulls.sort() }) }
  })
}
