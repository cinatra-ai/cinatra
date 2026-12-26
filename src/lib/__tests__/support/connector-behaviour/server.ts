import { readFile } from "node:fs/promises"
import { Client } from "pg"
import { isPlaceholderDbUrl } from "../../../../../vitest.placeholder-db-url"

const name = "cinatra_connector_behaviour"

export default async function setup() {
  const original = process.env.SUPABASE_DB_URL
  if (!original?.trim() || isPlaceholderDbUrl(original.trim())) {
    throw new Error("test:connector-behaviour requires a real SUPABASE_DB_URL on a scratch PostgreSQL server.")
  }
  const url = new URL(original)
  url.searchParams.delete("database")
  url.pathname = "/postgres"
  const admin = new Client({ connectionString: url.href })
  await admin.connect()
  async function drop() {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  }
  async function teardown() {
    process.env.SUPABASE_DB_URL = original!
    try {
      await drop()
    } finally {
      await admin.end()
    }
  }
  try {
    await drop()
    await admin.query(`CREATE DATABASE ${name}`)
  } catch (error) {
    await admin.end()
    throw error
  }
  url.pathname = "/" + name
  const client = new Client({ connectionString: url.href })
  try {
    try {
      // The database is dropped after the run, so no commit has to wait for the disk.
      await admin.query(`ALTER DATABASE ${name} SET synchronous_commit = off`)
      await client.connect()
      await client.query(await readFile("tests/e2e/rbac/fixtures/public-schema.sql", "utf8"))
    } finally {
      await client.end()
    }
    process.env.SUPABASE_DB_URL = url.href
    return teardown
  } catch (error) {
    await teardown()
    throw error
  }
}
