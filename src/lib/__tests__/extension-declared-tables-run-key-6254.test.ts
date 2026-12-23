/**
 * cinatra#6254 — the rows of a declared table that belong to a run are deleted
 * with that run.
 *
 * The host puts a cascading foreign key to the run on the declared run column
 * when it puts the table in place, so every delete of a run reaches the rows in
 * the same statement. What is read here is the DDL the host issues, over a
 * client that answers the catalogue reads; the database's own answer (the rows
 * are gone) is in the integration test of the declared-tables activation.
 */
import { describe, expect, it } from "vitest";

import {
  ensureExtensionDatabaseObjects,
  planExtensionDeclaredTables,
} from "@/lib/extension-migration-host";

const PACKAGE = "@fixture-vendor/x6254-rows";
const TABLE = "ext_fixture_vendor_x6254_rows_items";
const SCHEMA = "app";

type RunKey = { name: string; column_name: string; cascades: boolean };

/** Activate one declared table and return every statement the host issued. */
async function activate(input: {
  runColumn?: string;
  /** The foreign keys to the run the table already carries. */
  runKeys?: RunKey[];
  /** Whether the run table and a text run column exist in the database. */
  bindable?: boolean;
}): Promise<string[]> {
  const plan = planExtensionDeclaredTables({
    packageName: PACKAGE,
    declaredTables: [
      {
        name: "items",
        organizationColumn: "org_id",
        ...(input.runColumn ? { runColumn: input.runColumn } : {}),
        columns: [
          { name: "id", type: "text", notNull: true, primaryKey: true },
          { name: "org_id", type: "text", notNull: true },
          { name: "made_by", type: "text", notNull: true },
        ],
      },
    ],
  });
  if (!plan) throw new Error("the fixture declares a table");
  const issued: string[] = [];
  await ensureExtensionDatabaseObjects({
    schemaName: SCHEMA,
    plan,
    client: {
      query: async (text) => {
        if (/^\s*SELECT/i.test(text)) {
          let rows: unknown[] = [];
          if (/pg_constraint/.test(text)) rows = input.runKeys ?? [];
          else if (/pg_attribute/.test(text)) rows = input.bindable === false ? [] : [{ bindable: true }];
          return { rows, rowCount: rows.length };
        }
        issued.push(text);
        return { rows: [], rowCount: null };
      },
    },
  });
  return issued;
}

const ADD_KEY =
  `ALTER TABLE "${SCHEMA}"."${TABLE}" ADD FOREIGN KEY ("made_by") ` +
  `REFERENCES "${SCHEMA}"."agent_runs" ("id") ON DELETE CASCADE NOT VALID`;
const keyStatements = (issued: string[]) => issued.filter((s) => s.startsWith("ALTER TABLE"));

describe("cinatra#6254 — a declared run column is bound to the run's own row", () => {
  it("a table with a run column gets a cascading key to the run, after the table exists", async () => {
    const issued = await activate({ runColumn: "made_by" });
    expect(keyStatements(issued)).toEqual([ADD_KEY]);
    const created = issued.findIndex((s) => s.startsWith("CREATE TABLE"));
    expect(issued.indexOf(ADD_KEY)).toBeGreaterThan(created);
  });

  // red-first-pin: a table without a run column gets none
  it("a table without a run column gets none", async () => {
    expect(keyStatements(await activate({}))).toEqual([]);
  });

  // red-first-pin: a table that already carries the key is left as it is
  it("a table that already carries the key is left as it is", async () => {
    const runKeys = [{ name: "items_made_by_fkey", column_name: "made_by", cascades: true }];
    expect(keyStatements(await activate({ runColumn: "made_by", runKeys }))).toEqual([]);
  });

  it("a key on a column that is no longer the run column is taken away", async () => {
    const runKeys = [{ name: 'old"key', column_name: "made_by", cascades: true }];
    expect(keyStatements(await activate({ runKeys }))).toEqual([
      `ALTER TABLE "${SCHEMA}"."${TABLE}" DROP CONSTRAINT IF EXISTS "old""key"`,
    ]);
  });

  // red-first-pin: nothing is added while the run table or the column is not in the database
  it("nothing is added while the run table or the column is not in the database", async () => {
    expect(keyStatements(await activate({ runColumn: "made_by", bindable: false }))).toEqual([]);
  });
});
