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
import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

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
  issued?: string[];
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
          { name: "started_by", type: "text", notNull: true },
        ],
      },
    ],
  });
  if (!plan) throw new Error("the fixture declares a table");
  const issued = input.issued ?? [];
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

/** The host's own name for the key of one column, spelled out here on its own. */
const ownName = (column: string) =>
  "cinatra_run_key_" + createHash("sha256").update(`${TABLE}.${column}`).digest("hex").slice(0, 32);
const ownKey = (column: string): RunKey => ({ name: ownName(column), column_name: column, cascades: true });
const add = (column: string) =>
  `ADD CONSTRAINT "${ownName(column)}" FOREIGN KEY ("${column}") ` +
  `REFERENCES "${SCHEMA}"."agent_runs" ("id") ON DELETE CASCADE NOT VALID`;
const drop = (column: string) => `DROP CONSTRAINT IF EXISTS "${ownName(column)}"`;
const ALTER = `ALTER TABLE "${SCHEMA}"."${TABLE}" `;
const keyStatements = (issued: string[]) => issued.filter((s) => s.startsWith("ALTER TABLE"));

describe("cinatra#6254 — a declared run column is bound to the run's own row", () => {
  it("a table with a run column gets the host's key to the run before the extension's role may write", async () => {
    const issued = await activate({ runColumn: "made_by" });
    const key = `${ALTER}${drop("made_by")}, ${add("made_by")}`;
    expect(keyStatements(issued)).toEqual([key]);
    const at = (start: string) => issued.findIndex((s) => s.startsWith(start));
    expect(issued.indexOf(key)).toBeGreaterThan(at("CREATE TABLE"));
    // Before every change of a privilege: a key that cannot be added changes none.
    expect(issued.indexOf(key)).toBeLessThan(at("REVOKE"));
    expect(issued.indexOf(key)).toBeLessThan(at("GRANT"));
  });

  // red-first-pin: a table without a run column gets none
  it("a table without a run column gets none", async () => {
    expect(keyStatements(await activate({}))).toEqual([]);
  });

  // red-first-pin: a table that already carries the key is left as it is
  it("a table that already carries the key is left as it is", async () => {
    const runKeys = [ownKey("made_by")];
    expect(keyStatements(await activate({ runColumn: "made_by", runKeys }))).toEqual([]);
  });

  it("the key moves to another run column in one statement", async () => {
    const runKeys = [ownKey("made_by")];
    expect(keyStatements(await activate({ runColumn: "started_by", runKeys }))).toEqual([
      `${ALTER}${drop("made_by")}, ${drop("started_by")}, ${add("started_by")}`,
    ]);
  });

  it("the host's key is taken away when the table no longer has a run column", async () => {
    const runKeys = [ownKey("made_by")];
    expect(keyStatements(await activate({ runKeys }))).toEqual([`${ALTER}${drop("made_by")}`]);
  });

  // red-first-pin: a key to the run that the host did not put there is never touched
  it("a key to the run that the host did not put there is never touched", async () => {
    const runKeys = [
      { name: "source_run_fk", column_name: "started_by", cascades: false },
      // The host's own name for another column, on this one: not the host's key.
      { name: ownName("made_by"), column_name: "started_by", cascades: true },
    ];
    expect(keyStatements(await activate({ runKeys }))).toEqual([]);
  });

  it("another key on the run column stays beside the host's own", async () => {
    const runKeys = [{ name: "made_by_fk", column_name: "made_by", cascades: false }];
    expect(keyStatements(await activate({ runColumn: "made_by", runKeys }))).toEqual([
      `${ALTER}${drop("made_by")}, ${add("made_by")}`,
    ]);
  });

  // red-first-pin: nothing changes while the run table or the new column is not in the database
  it("nothing changes while the run table or the new column is not in the database", async () => {
    const runKeys = [ownKey("made_by")];
    expect(keyStatements(await activate({ runColumn: "started_by", runKeys, bindable: false }))).toEqual([]);
  });
});

it("stops before each role, table, run key and privilege statement on lock loss", async () => {
  const lockModule = "@cinatra-ai/agents/extension-lifecycle-database-lock";
  const guard = await import(lockModule).catch(() => undefined);
  expect(guard).toBeDefined();
  const expected = await activate({ runColumn: "made_by" });
  for (let index = 0; index < expected.length; index++) {
    const issued: string[] = [];
    const spy = vi.spyOn(guard, "assertExtensionLifecycleLockHeld").mockImplementation(async () => {
      if (issued.length === index) throw new guard.ExtensionLockLost();
    });
    try {
      await expect(activate({ runColumn: "made_by", issued })).rejects.toBeInstanceOf(guard.ExtensionLockLost);
      expect(issued).toEqual(expected.slice(0, index));
    } finally {
      spy.mockRestore();
    }
  }
});
