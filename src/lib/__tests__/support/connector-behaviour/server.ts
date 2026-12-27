import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { Client } from "pg"
import { isPlaceholderDbUrl } from "../../../../../vitest.placeholder-db-url"

export function freshDatabase() {
  const name = process.env.CONNECTOR_BEHAVIOUR_DATABASE
  const address = process.env.SUPABASE_DB_URL
  const url = address && URL.parse(address)
  if (address && url && name && /^connector_behaviour_[0-9a-f]{16}$/.test(name)
    && url.pathname === "/" + name && !url.searchParams.has("database")) {
    return address
  }
  throw new Error("A fresh database is required. Run pnpm test:connector-behaviour.")
}

export default async function setup() {
  const original = process.env.SUPABASE_DB_URL
  if (!original?.trim() || isPlaceholderDbUrl(original.trim())) {
    throw new Error("pnpm test:connector-behaviour requires a real SUPABASE_DB_URL on a scratch PostgreSQL server.")
  }
  const name = "connector_behaviour_" + randomBytes(8).toString("hex")
  const url = new URL(original)
  url.searchParams.delete("database")
  url.pathname = "/postgres"
  const admin = new Client({ connectionString: url.href })
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE ${name}`)
  } catch (error) {
    await admin.end()
    throw error
  }
  async function teardown() {
    process.env.SUPABASE_DB_URL = original!
    delete process.env.CONNECTOR_BEHAVIOUR_DATABASE
    try {
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`)
    } finally {
      await admin.end()
    }
  }
  try {
    url.pathname = "/" + name
    const client = new Client({ connectionString: url.href })
    try {
      // The database is dropped after the run, so no commit has to wait for the disk.
      await admin.query(`ALTER DATABASE ${name} SET synchronous_commit = off`)
      await admin.query(`ALTER DATABASE ${name} SET timezone = 'UTC'`)
      await client.connect()
      await client.query(await readFile("tests/e2e/rbac/fixtures/public-schema.sql", "utf8"))
    } finally {
      await client.end()
    }
    process.env.SUPABASE_DB_URL = url.href
    process.env.CONNECTOR_BEHAVIOUR_DATABASE = name
    return teardown
  } catch (error) {
    await teardown()
    throw error
  }
}
