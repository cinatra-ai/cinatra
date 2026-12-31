/**
 * WHICH STATEMENTS OF THE SETUP EVERY NEW PROCESS SENDS (cinatra#9008). They are marked where
 * they are declared, and the setup reads only the mark. This file reads the text of the built
 * list, so that a statement that changes rows without a mark, or a mark on a change of the
 * schema, does not pass unseen.
 */
import { describe, expect, it } from "vitest";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

const all = buildCreateStoreSchemaQueries("cinatra");
const marked = all.filter((statement) => statement.everyNewProcess).map(({ text }) => text);
const unmarked = all.filter((statement) => !statement.everyNewProcess).map(({ text }) => text);

/** Without its comments; a string literal keeps what looks like one. */
const code = (text: string) =>
  text.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (part) => (part.startsWith("'") ? part : " ")).trim();

/** A row change anywhere in the statement, a statement that is no DDL (a call, for one), or a
 *  block that runs a function or a text. What a function would do counts where it is called. */
function mayChangeRows(text: string): boolean {
  const all = code(text);
  const sql = /^create\s+(or\s+replace\s+)?(function|procedure)\b/i.test(all) ? all.replace(/(\$\w*\$)[\s\S]*?\1/g, "") : all;
  return (
    /\b(insert\s+into|delete\s+from|merge\s+into|truncate|copy)\b|(?<!\bon\s+)\bupdate\s+(?!(on|of|or)\b)/i.test(sql) ||
    !/^(create|alter|drop|comment|do)\b/i.test(sql) ||
    /^do\b[\s\S]*\b(perform|execute|call)\b/i.test(sql)
  );
}
const changesSchema = (text: string) => /\b(alter|create|drop|truncate|reindex|comment\s+on|lock\s+table)\b/i.test(code(text));

// They change rows and have no mark: each belongs to one step of the schema (a constraint, a
// column, an index, a renamed table) and has nothing to do once that step is done.
const ONLY_BEFORE_THE_SCHEMA_IS_COMPLETE = [
  'DELETE FROM "cinatra"."skill_co_owners"',
  'UPDATE "cinatra"."model_pricing"',
  'INSERT INTO "cinatra"."agent_campaign_overrides"',
  'DELETE FROM "cinatra"."agent_runs" r',
  'DELETE FROM "cinatra"."agent_versions" v',
  'DELETE FROM "cinatra"."agent_template_versions" tv',
  'DELETE FROM "cinatra"."agent_registry_entries" e',
  'DELETE FROM "cinatra"."agent_forks" f',
  'INSERT INTO "cinatra"."extension_dependency_edge"',
  'SELECT "cinatra"._decollide_team_slugs()',
  'SELECT "cinatra"._decollide_project_slugs()',
];

describe("the statements of the setup that every new process sends", () => {
  it("are all that may change rows, but for the named ones", () => {
    expect(unmarked.filter(mayChangeRows)).toEqual(ONLY_BEFORE_THE_SCHEMA_IS_COMPLETE.map((part) => expect.stringContaining(part)));
  });

  it("change no schema", () => {
    expect(marked).toHaveLength(24);
    expect(marked.filter(changesSchema)).toEqual([]);
  });

  it("would each be seen without the mark, in upper and in lower case", () => {
    expect(marked.filter((text) => !mayChangeRows(text) || !mayChangeRows(text.toLowerCase()))).toEqual([]);
  });

  it.each([
    "delete from t",
    "\n  Insert\n  Into t VALUES (1)",
    "-- a repair\nUPDATE t SET a = 1",
    "/* a repair */ UPDATE ONLY t SET a = 1",
    "WITH old AS (SELECT 1) DELETE FROM t USING old",
    "with gone as (delete from t returning id) select count(*) from gone",
    "MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE",
    "TRUNCATE t",
    "SELECT repair_rows()",
    "CALL repair_rows()",
    "DO $$ BEGIN update t set a = 1; END $$",
    "DO $$ BEGIN PERFORM repair_rows(); END $$",
    "DO $$ BEGIN EXECUTE format('%s', repair); END $$",
    "ALTER TABLE t ADD COLUMN a text; UPDATE t SET a = 'x'",
  ])("a row change is seen as %j", (text) => {
    expect(mayChangeRows(text)).toBe(true);
  });

  it.each([
    "CREATE TRIGGER g BEFORE INSERT OR UPDATE OR DELETE ON t FOR EACH ROW EXECUTE FUNCTION f()",
    "ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES s (a) ON UPDATE CASCADE ON DELETE SET NULL",
    "create or replace function f() returns trigger language plpgsql as $body$ begin delete from t; end $body$",
    "CREATE TABLE t (a text) -- UPDATE t SET a = 1",
  ])("a change of the schema alone is not taken for one: %j", (text) => {
    expect(mayChangeRows(text)).toBe(false);
    expect(changesSchema(text)).toBe(true);
    expect(changesSchema(text.toLowerCase())).toBe(true);
  });
});
