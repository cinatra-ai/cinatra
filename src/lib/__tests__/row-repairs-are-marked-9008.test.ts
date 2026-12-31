/**
 * WHICH STATEMENTS OF THE SETUP EVERY NEW PROCESS SENDS (cinatra#9008). They are marked where
 * they are declared, and the setup reads only the mark. This file reads the text of the built
 * list, so that a statement that changes rows without a mark, or a mark on a change of the
 * schema, does not pass unseen.
 */
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

const all = buildCreateStoreSchemaQueries("cinatra");
const marked = all.filter((statement) => statement.everyNewProcess).map(({ text }) => text);
const unmarked = all.filter((statement) => !statement.everyNewProcess).map(({ text }) => text);

/** Without its comments; a literal or a quoted name keeps what looks like one. */
const code = (text: string) =>
  text.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g, (part) => (/^['"]/.test(part) ? part : " ")).trim();

// The body of a trigger function runs when a row changes, never because the setup sent it.
// Every other function is judged where it is defined: the setup can call it.
const TRIGGER_FUNCTION = /^(create\s+(?:or\s+replace\s+)?function\b[^$]*\breturns\s+trigger\b[^$]*)(\$\w*\$)[\s\S]*?\2/i;

/** A row change anywhere in the statement, a function or a text that it runs, or a statement
 *  that is no DDL (a call, for one). */
function mayChangeRows(text: string): boolean {
  const sql = code(text).replace(TRIGGER_FUNCTION, "$1");
  return (
    /\b(insert\s+into|delete\s+from|merge\s+into|truncate|copy)\b|(?<!\bon\s+)\bupdate\b(?!\s*(on|of|or)\b)/i.test(sql) ||
    /\b(perform|call)\b|\bexecute\b(?!\s+(function|procedure)\b)/i.test(sql) ||
    !/^(create|alter|drop|comment|do)\b/i.test(sql)
  );
}
const changesSchema = (text: string) => /\b(alter|create|drop|truncate|reindex|comment\s+on|lock\s+table)\b/i.test(code(text));

const fingerprint = (text: string) => createHash("sha256").update(code(text).replace(/\s+/g, " ")).digest("hex").slice(0, 16);

// They may change rows and have no mark: each belongs to one step of the schema (a constraint,
// a column, an index, a renamed table) and has nothing to do once that step is done. Each is
// approved as a whole, by the fingerprint of its text. A changed one has to be read again:
// if a new process has to run it on an up-to-date database, it needs the mark instead.
const ONLY_BEFORE_THE_SCHEMA_IS_COMPLETE = new Map([
  ["663514ae86fa0d61", "skill_co_owners: rows of deleted skills, before their foreign key"],
  ["ea74ce10d8f7da6e", "model_pricing: renamed columns"],
  ["cb9df5185575d051", "agent_campaign_overrides: the renamed table"],
  ["32878daa9071e10a", "agent_runs: rows without a template, before the foreign key"],
  ["3995255fffba1ec7", "agent_versions: the same"],
  ["d59e0ff7e009f514", "agent_template_versions: the same"],
  ["c274a45f9d78fd41", "agent_registry_entries: the same"],
  ["4b90208c344af760", "agent_forks: the same"],
  ["1692b3bc1f5267b0", "extension_dependency_edge: filled from the old column"],
  ["fd19601e4868aa5d", "_decollide_team_slugs: the function"],
  ["b16c0a3a4884af42", "_decollide_team_slugs: its call, before the unique index"],
  ["df0e398702e3d6da", "_decollide_project_slugs: the function"],
  ["5e8bfbfc5a0bf758", "_decollide_project_slugs: its call, before the unique index"],
]);
/** The name of an approved statement, or the text of one that is not. */
const nameOf = (text: string) => ONLY_BEFORE_THE_SCHEMA_IS_COMPLETE.get(fingerprint(text)) ?? text;

describe("the statements of the setup that every new process sends", () => {
  it("are all that may change rows, but for the approved ones", () => {
    expect(unmarked.filter(mayChangeRows).map(nameOf)).toEqual([...ONLY_BEFORE_THE_SCHEMA_IS_COMPLETE.values()]);
  });

  const approved = unmarked.filter((text) => ONLY_BEFORE_THE_SCHEMA_IS_COMPLETE.has(fingerprint(text)));
  const last = (text: string, more: string) => text.replace(/(END\s*(?:\$\w*\$)?[\s;]*)$/i, `${more} $1`);
  it.each([
    { way: "a second row change in its block", change: (text: string) => last(text, "UPDATE t SET a = 1;") },
    { way: "a second call in its block", change: (text: string) => last(text, "PERFORM repair_rows();") },
    { way: "another statement after it", change: (text: string) => `${text}; delete from t` },
    { way: "another statement before it", change: (text: string) => `UPDATE t SET a = 1; ${text}` },
    { way: "a WITH around it", change: (text: string) => `WITH old AS (DELETE FROM t RETURNING id) ${text}` },
    { way: "another table", change: (text: string) => text.replaceAll('"cinatra"', '"other"') },
    { way: "another condition", change: (text: string) => text.replace(/\bIS\b|\(\)/, " IS NOT ") },
  ])("an approved statement with $way is approved no more", ({ change }) => {
    const changed = approved.map(code).map(change).filter((text) => nameOf(text) === text);
    // Some forms do not fit every statement: a call has no block, for one.
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.filter((text) => !mayChangeRows(text))).toEqual([]);
    expect(approved.map(code).filter((text) => change(text) !== text && nameOf(change(text)) !== change(text))).toEqual([]);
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
    'UPDATE"t"SET a = 1',
    'ALTER TABLE "a--b" ADD COLUMN a text; DELETE FROM t',
    "CREATE FUNCTION repair_rows() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DELETE FROM t; END $$",
    "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$; DO $$ BEGIN DELETE FROM t; END $$",
    "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$; DO $$ BEGIN PERFORM repair_rows(); END $$",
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
