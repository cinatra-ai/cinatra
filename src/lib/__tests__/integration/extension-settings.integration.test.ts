import type { HostSettingsPort } from "@cinatra-ai/sdk-extensions";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { connect, createTestSchema, dropSchema, type Pg } from "./_fixture";

// The unit configuration replaces this module by a stub; these tests need the real one.
vi.mock("@/lib/database", () => vi.importActual("../../database"));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/extension-host-actor", () => ({
  requireExtensionOrganizationId: async () => "orgA",
  resolveExtensionActorContext: async () => null,
  resolveExtensionActorSummary: async () => null,
}));

const url = process.env.SUPABASE_DB_URL;
const pkg = "@fixture/settings";
const key = (name: string) => `connector_config:ext:${pkg}:orgA:${name}`;

const hasDb = url && !isPlaceholderDbUrl(url) && !url.includes("build:build@127.0.0.1:5432/build");

describe.skipIf(!hasDb)("settings.compareAndSet", () => {
  let client: Pg;
  let schema: string;
  let settings: HostSettingsPort;

  beforeAll(async () => {
    client = await connect();
    schema = await createTestSchema(client);
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    vi.resetModules();
    const config = await import("@/lib/postgres-config");
    expect(config.postgresSchema).toBe(schema);
    const { createExtensionHostContext } = await import("@/lib/extension-host-context");
    settings = createExtensionHostContext(pkg, ["settings"]).settings;
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (schema) await dropSchema(client, schema);
    await client?.end();
  });

  it("creates, replaces and deletes only matching values in the current package and organization", async () => {
    const otherOrg = key("pref").replace("orgA", "orgB");
    const otherPackage = key("pref").replace(pkg, "@fixture/other");
    const table = `"${schema}".metadata`;
    await client.query(`INSERT INTO ${table} (key, value) VALUES ($1, '1'), ($2, '2')`, [otherOrg, otherPackage]);
    const initial = { a: 1, b: 2 };
    const next = { a: 3, b: 4 };
    expect(await settings.compareAndSet!("pref", null, initial)).toBe(true);
    expect(await settings.compareAndSet!("pref", null, next)).toBe(false);
    expect(await settings.compareAndSet!("pref", next, next)).toBe(false);
    expect(await settings.get("pref")).toEqual(initial);
    const expected = { b: 2, a: 1 };
    expect(await settings.compareAndSet!("pref", expected, next)).toBe(true);
    expect(await settings.compareAndSet!("pref", initial, null)).toBe(false);
    expect(await settings.get("pref")).toEqual(next);
    expect(await settings.compareAndSet!("pref", next, null)).toBe(true);
    expect(await settings.get("pref")).toBeNull();
    const result = await client.query(
      `SELECT key, value FROM ${table} WHERE key = ANY($1) ORDER BY value`,
      [[key("pref"), otherOrg, otherPackage]],
    );
    expect(result.rows).toEqual([{ key: otherOrg, value: "1" }, { key: otherPackage, value: "2" }]);
  });

  it("matches JSON regardless of prototype, key order or undefined members", async () => {
    const stored = { a: 1, b: { x: 2, y: 3 } };
    await settings.set("json", stored);
    const dictionary = Object.assign(Object.create(null), stored);
    const reordered = { b: { y: 3, x: 2 }, a: 1 };
    expect(await settings.compareAndSet!("json", dictionary, stored)).toBe(true);
    expect(await settings.compareAndSet!("json", reordered, stored)).toBe(true);
    expect(await settings.compareAndSet!("json", { ...stored, omitted: undefined! }, [1, 2])).toBe(true);
    expect(await settings.compareAndSet!("json", [2, 1], null)).toBe(false);
    expect(await settings.get("json")).toEqual([1, 2]);
  });

  it("treats top-level undefined as null for both arguments", async () => {
    expect(await settings.compareAndSet!("missing", undefined!, 1)).toBe(true);
    expect(await settings.compareAndSet!("missing", 1, undefined!)).toBe(true);
    expect(await settings.get("missing")).toBeNull();
  });

  it("checks absence without writing and replaces a stored JSON null", async () => {
    expect(await settings.compareAndSet!("empty", null, null)).toBe(true);
    await settings.set("empty", null);
    expect(await settings.compareAndSet!("empty", null, null)).toBe(true);
    const result = await client.query(`SELECT value FROM "${schema}".metadata WHERE key = $1`, [key("empty")]);
    expect(result.rows).toEqual([{ value: "null" }]);
    expect(await settings.compareAndSet!("empty", null, 1)).toBe(true);
    expect(await settings.compareAndSet!("empty", null, null)).toBe(false);
    expect(await settings.get("empty")).toBe(1);
  });

  it("evicts a stale cached value after another session changes the row", async () => {
    await settings.set("cached", 1);
    await client.query(`UPDATE "${schema}".metadata SET value = '2' WHERE key = $1`, [key("cached")]);
    expect(await settings.compareAndSet!("cached", 1, null)).toBe(false);
    expect(await settings.get("cached")).toBe(2);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const initial = { a: 1, b: 2 };
  const reordered = '{"b":2,"a":1}';

  async function rewrite(name: string, expected: typeof initial | null, next: number | null, value: string) {
    const table = `"${schema}".metadata`;
    if (expected !== null) await settings.set(name, expected);
    await client.query("BEGIN");
    let pending: Promise<boolean> | undefined;
    try {
      // An uncommitted insert holds the unique key while the other insert waits.
      await client.query(expected === null
        ? `INSERT INTO ${table} (key, value) VALUES ($1, 'null')`
        : `SELECT key FROM ${table} WHERE key = $1 FOR UPDATE`, [key(name)]);
      pending = settings.compareAndSet!(name, expected, next);
      await Promise.race([
        pending.then(() => { throw new Error("The call finished before the lock was released"); }),
        vi.waitFor(async () => {
          const result = await client.query(
            `SELECT pid FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
          );
          expect(result.rows).toHaveLength(1);
        }, { timeout: 3000 }),
      ]);
      await client.query(`UPDATE ${table} SET value = $2 WHERE key = $1`, [key(name), value]);
      await client.query("COMMIT");
      return pending;
    } catch (error) {
      await client.query("ROLLBACK");
      await pending?.catch(() => {});
      throw error;
    }
  }

  async function rows(name: string) {
    const result = await client.query(`SELECT value FROM "${schema}".metadata WHERE key = $1`, [key(name)]);
    return result.rows;
  }

  it("updates after an equal rewrite", async () => {
    expect(await rewrite("update", initial, 2, reordered)).toBe(true);
    expect(await rows("update")).toEqual([{ value: "2" }]);
  });

  it("deletes after an equal rewrite", async () => {
    expect(await rewrite("remove", initial, null, reordered)).toBe(true);
    expect(await rows("remove")).toEqual([]);
  });

  it("updates a JSON null row that appears before an insert", async () => {
    expect(await rewrite("insert", null, 2, "null")).toBe(true);
    expect(await rows("insert")).toEqual([{ value: "2" }]);
  });

  it("keeps a different value written before an update", async () => {
    expect(await rewrite("changed", initial, 2, "3")).toBe(false);
    expect(await rows("changed")).toEqual([{ value: "3" }]);
  });

  it("keeps a different value written before a delete", async () => {
    expect(await rewrite("kept", initial, null, "3")).toBe(false);
    expect(await rows("kept")).toEqual([{ value: "3" }]);
  });

  it("keeps a different value written before an insert", async () => {
    expect(await rewrite("taken", null, 2, "3")).toBe(false);
    expect(await rows("taken")).toEqual([{ value: "3" }]);
  });

  const mark = (name: string) => `connector_config:ext-fixture-prov:${pkg}:orgA:${name}`;

  async function seedMark(name: string) {
    await client.query(`INSERT INTO "${schema}".metadata (key, value) VALUES ($1, 'true')`, [mark(name)]);
  }

  async function markRows(name: string) {
    const result = await client.query(`SELECT value FROM "${schema}".metadata WHERE key = $1`, [mark(name)]);
    return result.rows;
  }

  it("clears the fixture mark on create, replace and delete", async () => {
    await seedMark("marked");
    expect(await settings.compareAndSet!("marked", null, 1)).toBe(true);
    expect(await markRows("marked")).toEqual([]);
    await seedMark("marked");
    expect(await settings.compareAndSet!("marked", 1, 2)).toBe(true);
    expect(await markRows("marked")).toEqual([]);
    await seedMark("marked");
    expect(await settings.compareAndSet!("marked", 2, null)).toBe(true);
    expect(await markRows("marked")).toEqual([]);
  });

  it("keeps the fixture mark on refusal and on an absence check", async () => {
    await settings.set("untouched", null);
    await seedMark("untouched");
    expect(await settings.compareAndSet!("untouched", 1, 2)).toBe(false);
    expect(await markRows("untouched")).toEqual([{ value: "true" }]);
    expect(await settings.compareAndSet!("untouched", null, null)).toBe(true);
    expect(await markRows("untouched")).toEqual([{ value: "true" }]);
  });

  it("keeps the setting and fixture mark when the database rejects the expected text", async () => {
    await settings.set("invalid", 1);
    await seedMark("invalid");
    await expect(settings.compareAndSet!("invalid", "\u0000", 2)).rejects.toThrow();
    expect(await rows("invalid")).toEqual([{ value: "1" }]);
    expect(await markRows("invalid")).toEqual([{ value: "true" }]);
  });

  it("skips invalid JSON under another key during a sequential scan", async () => {
    const pooled = await import("@/lib/db/pooled");
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL enable_indexscan = off");
      await client.query("SET LOCAL enable_bitmapscan = off");
      await client.query("SET LOCAL enable_indexonlyscan = off");
      await client.query(`INSERT INTO "${schema}".metadata (key, value) VALUES ($1, 'oops'), ($2, '1')`,
        [key("broken"), key("scan")]);
      const run = vi.spyOn(pooled, "runPostgresQueriesAsync").mockImplementationOnce(async ({ queries }) => {
        const { text, values } = queries[0];
        const result = await client.query(text, values);
        return [{ rows: result.rows, rowCount: result.rowCount ?? 0 }];
      });
      expect(await settings.compareAndSet!("scan", 1, 2)).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
      expect(await rows("scan")).toEqual([{ value: "2" }]);
    } finally {
      await client.query("ROLLBACK");
    }
  });

  async function overlap(name: string, expected: number | null, second: number | null) {
    if (expected !== null) await settings.set(name, expected);
    const results = await Promise.all([
      settings.compareAndSet!(name, expected, 2),
      settings.compareAndSet!(name, expected, second),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await settings.get(name)).toBe(results[0] ? 2 : second);
  }

  it("allows only one overlapping insert", () => overlap("create", null, 3));
  it("allows only one overlapping update", () => overlap("replace", 1, 3));
  it("allows only one of an overlapping update and delete", () => overlap("delete", 1, null));
});
