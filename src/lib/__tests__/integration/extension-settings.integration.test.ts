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

  async function rewriteBeforeWrite(name: string, ...rewrites: string[]) {
    const pooled = await import("@/lib/db/pooled");
    const run = pooled.runPostgresQueriesAsync;
    return vi.spyOn(pooled, "runPostgresQueriesAsync").mockImplementation(async (input) => {
      const raw = rewrites.shift();
      if (raw !== undefined) {
        await client.query(
          `INSERT INTO "${schema}".metadata (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [key(name), raw],
        );
      }
      return run(input);
    });
  }

  async function rows(name: string) {
    const result = await client.query(`SELECT value FROM "${schema}".metadata WHERE key = $1`, [key(name)]);
    return result.rows;
  }

  it("updates after an equal rewrite", async () => {
    await settings.set("update", initial);
    const attempts = await rewriteBeforeWrite("update", reordered);
    expect(await settings.compareAndSet!("update", initial, 2)).toBe(true);
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(await rows("update")).toEqual([{ value: "2" }]);
  });

  it("deletes after an equal rewrite", async () => {
    await settings.set("remove", initial);
    const attempts = await rewriteBeforeWrite("remove", reordered);
    expect(await settings.compareAndSet!("remove", initial, null)).toBe(true);
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(await rows("remove")).toEqual([]);
  });

  it("updates a JSON null row that appears before an insert", async () => {
    const attempts = await rewriteBeforeWrite("insert", "null");
    expect(await settings.compareAndSet!("insert", null, 2)).toBe(true);
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(await rows("insert")).toEqual([{ value: "2" }]);
  });

  it("keeps a different value written before an update", async () => {
    await settings.set("changed", initial);
    await rewriteBeforeWrite("changed", "3");
    expect(await settings.compareAndSet!("changed", initial, 2)).toBe(false);
    expect(await rows("changed")).toEqual([{ value: "3" }]);
  });

  it("keeps a different value written before a delete", async () => {
    await settings.set("kept", initial);
    await rewriteBeforeWrite("kept", "3");
    expect(await settings.compareAndSet!("kept", initial, null)).toBe(false);
    expect(await rows("kept")).toEqual([{ value: "3" }]);
  });

  it("keeps a different value written before an insert", async () => {
    await rewriteBeforeWrite("taken", "3");
    expect(await settings.compareAndSet!("taken", null, 2)).toBe(false);
    expect(await rows("taken")).toEqual([{ value: "3" }]);
  });

  it("throws after five equal rewrites and leaves the content unchanged", async () => {
    await settings.set("busy", initial);
    const original = JSON.stringify(initial);
    const attempts = await rewriteBeforeWrite("busy", reordered, original, reordered, original, reordered);
    await expect(settings.compareAndSet!("busy", initial, 2)).rejects.toThrow(
      "compareAndSet matched the expected content on all five tries but wrote nothing.",
    );
    expect(attempts).toHaveBeenCalledTimes(5);
    expect(await rows("busy")).toEqual([{ value: reordered }]);
  });

  async function overlap(name: string, expected: number | null, second: number | null) {
    if (expected !== null) await settings.set(name, expected);
    // Both synchronous snapshots precede the asynchronous statements.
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
