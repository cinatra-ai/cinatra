/**
 * WHICH STATEMENTS OF THE SETUP EVERY NEW PROCESS SENDS (cinatra#9008). They are marked where
 * they are declared, and the setup reads only the mark. This file reads the text of the entries
 * without a mark, so that one that changes rows does not pass unseen. The entries with a mark
 * it does not judge: a person reads each of them, and this file holds the text that was read.
 */
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

const all = buildCreateStoreSchemaQueries("cinatra");
const marked = all.filter((statement) => statement.everyNewProcess).map(({ text }) => text);
const unmarked = all.filter((statement) => !statement.everyNewProcess).map(({ text }) => text);

// One piece of SQL: a comment, a literal, a quoted name, the start of a dollar quote, a word, a sign.
const PIECE = /--[^\n]*|'(?:''|[^'])*'|"(?:""|[^"])*"|\$(?:[A-Za-z_]\w*)?\$|[A-Za-z_][\w$]*|[\s\S]/y;
const UNREADABLE = "a form that this file does not read";

/** The single statements of a text, each without its comments and with '' for a literal. The
 *  body of a block or of a function is read the same way and stands in braces; only the body
 *  of a trigger function is left out: it runs when a row changes, not because the setup sent it.
 *
 *  This is no full reader of SQL. It knows the forms that the list uses, and a text with any
 *  other one (a block comment, an escape string, a quoted name that is not made of letters,
 *  digits, _, - and $, a body that is not in dollar quotes, a dollar quote, a block or a
 *  function in a body, a sign outside ASCII, a carriage return) is UNREADABLE and counts as one that may change rows. */
function statementsOf(sql: string, inBody = false): string[] {
  const found: string[] = [""];
  for (let at = 0; at < sql.length; ) {
    PIECE.lastIndex = at;
    const piece = PIECE.exec(sql)![0];
    const before = found.at(-1)!.trimStart();
    at += piece.length;
    if (piece.startsWith("--")) {
      if (piece.includes("\r")) return [UNREADABLE];
      found[found.length - 1] += " ";
    } else if (piece === ";") {
      found.push("");
    } else if (/^\$.*\$$/.test(piece)) {
      const end = sql.indexOf(piece, at);
      if (end < 0 || inBody) return [UNREADABLE];
      const isBody = /^do\s*$/i.test(before) || (isFunction(before) && /\bas\s*$/i.test(before));
      const body = isBody && !/\breturns\s+trigger\b/i.test(before) ? statementsOf(sql.slice(at, end), true) : [];
      if (body.includes(UNREADABLE)) return [UNREADABLE];
      found[found.length - 1] += isBody ? `{ ${body.join(" ; ")} }` : "''";
      at = end + piece.length;
    } else if (piece.length > 1 && /^['"]/.test(piece)) {
      if (/(\w|&)$/.test(before) || (piece.startsWith('"') && !/^"[\w$-]+"$/.test(piece))) return [UNREADABLE];
      found[found.length - 1] += piece.startsWith('"') ? piece : "''";
    } else {
      if (/^['"$\\]$|^[^\x20-\x7e\n\t]$/.test(piece) || (piece === "*" && before.endsWith("/"))) return [UNREADABLE];
      found[found.length - 1] += piece;
    }
  }
  const statements = found.map((statement) => statement.trim()).filter(Boolean);
  if (inBody && statements.some((one) => /\bdo\b(?!\s+(update|nothing)\b)|\bcreate\s+(or\s+replace\s+)?(function|procedure)\b/i.test(one))) return [UNREADABLE];
  // A block or a function whose body was not found is not read either.
  return statements.some((one) => (/^do\b/i.test(one) || isFunction(one)) && !one.includes("{")) ? [UNREADABLE] : statements;
}
const isFunction = (sql: string) => /^create\s+(or\s+replace\s+)?(function|procedure)\b/i.test(sql);

/** One of its statements changes rows, runs a function or a text, or is no DDL (a call, for one).
 *  Inside a block or a function it reads only these commands: INSERT INTO, UPDATE, DELETE FROM,
 *  MERGE INTO, TRUNCATE, COPY, PERFORM, CALL and EXECUTE. Every other command there is not seen. */
const mayChangeRows = (text: string) =>
  statementsOf(text).some(
    (sql) =>
      /\b(insert\s+into|delete\s+from|merge\s+into|truncate|copy)\b|(?<!\bon\s+)\bupdate\b(?!\s*(on|of|or)\b)/i.test(sql) ||
      /\b(perform|call)\b|\bexecute\b(?!\s+(function|procedure)\b)/i.test(sql) ||
      !/^(create|alter|drop|comment|do)\b/i.test(sql),
  );
/** The statements of a list that may change rows: also one that names, wherever it does, a
 *  function of the list that changes them, or a function that names such a one. */
function rowChangesIn(list: string[]): string[] {
  let found = list.filter(mayChangeRows);
  for (let before = -1; before !== found.length; ) {
    before = found.length;
    const names = found.flatMap((text) => statementsOf(text)).flatMap((sql) => (isFunction(sql) ? (/([\w$-]+)"?\s*\(/.exec(sql)?.[1] ?? []) : []));
    const isOne = (word: string) => names.some((name) => name.toLowerCase() === word.toLowerCase());
    found = list.filter((text) => mayChangeRows(text) || statementsOf(text).some((sql) => (sql.match(/[\w$-]+/g) ?? []).some(isOne)));
  }
  return found;
}

const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

// They may change rows and have no mark: each belongs to one step of the schema (a constraint,
// a column, an index, a renamed table) and has nothing to do once that step is done. Each is
// approved as a whole, by the fingerprint of its text. A changed one has to be read again:
// if a new process has to run it on an up-to-date database, it needs the mark instead.
const ONLY_BEFORE_THE_SCHEMA_IS_COMPLETE = new Map([
  ["6133181abffbbec7", "skill_co_owners: rows of deleted skills, before their foreign key"],
  ["5101f4c67b8a9e34", "model_pricing: renamed columns"],
  ["a2e9a6e7629657fc", "agent_campaign_overrides: the renamed table"],
  ["d277df555f2a5b1f", "agent_runs: rows without a template, before the foreign key"],
  ["2126f03166f7550d", "agent_versions: the same"],
  ["89b6cf52d6f52053", "agent_template_versions: the same"],
  ["06de1cff29351e42", "agent_registry_entries: the same"],
  ["43faaad50ae4e944", "agent_forks: the same"],
  ["f1495ce2eb654432", "extension_dependency_edge: filled from the old column"],
  ["4ab36d272fa28020", "_decollide_team_slugs: the function"],
  ["b16c0a3a4884af42", "_decollide_team_slugs: its call, before the unique index"],
  ["86a870ffd6b112b2", "_decollide_project_slugs: the function"],
  ["5e8bfbfc5a0bf758", "_decollide_project_slugs: its call, before the unique index"],
]);
// They have the mark: every new process sends them. Each was read as a whole and only changes
// rows; it is held by the fingerprint of its text, so a new or a changed one is read again.
const READ_AND_ONLY_CHANGES_ROWS = new Map([
  ["37bb04c28388bd8b", "metadata: the renamed key"],
  ["567ad7d50c020a8e", "agent_run_skills_used: the renamed kind"],
  ["6330493b8cbadc24", "agent_runs: created_at"],
  ["583526b8b6452737", "agent_runs: title"],
  ["4bb85f9d5015f916", "agent_templates: three old system templates deleted"],
  ["2bd70350fc87b982", "agent_runs: runs without an organization deleted"],
  ["028450a7e5cfecef", "agent_templates: package_name"],
  ["f77c4f3974eb7e56", "objects: owner_id"],
  ["041b2dbfd8a4fc63", "installed_extension: version"],
  ["8aa2e5ce581ef99d", "agent_templates: origin, in a block"],
  ["9add588b8e80d7ba", "skill_packages: origin"],
  ["76ad207a6ac905c9", "agent_templates: owner_level"],
  ["eef8dc4bdabe146e", "team: slug"],
  ["b4e3e44d88479249", "projects: slug"],
  ["60cc89010d9da5b0", "skill_packages: scopes"],
  ["b23b378597a93ba2", "agent_templates: first_run_at"],
  ["63c69bb84e8281c1", "member: duplicates deleted while their index is missing, in a block"],
  ["873c719a216a0d62", "extension_co_owners: from the runs"],
  ["145381235ac240b3", "extension_co_owners: from the skill packages"],
  ["b0e11f589cad42a1", "extension_co_owners: from the skills"],
  ["23e748418b8eb99b", "extension_access_policy: from the runs"],
  ["e308c9f4aabe5f62", "extension_access_policy: from the skill packages"],
  ["a5146f3b77ffe41d", "extension_access_policy: from the skills"],
  ["c6fd7acd31e11431", "assistant_cutover_marker: its one row"],
]);
const WHAT_TO_DO =
  "Read the whole text of each marked repair that is new or changed, confirm that it only changes rows (no change of the schema, no lock of its own on a table, no call of a function that does either), and enter its fingerprint in READ_AND_ONLY_CHANGES_ROWS; take out the line of a repair that is gone.";
/** The names of the marked repairs in their order; one that nobody has entered stands with its fingerprint and text. */
const marksOf = (list: string[]) => list.map((text) => READ_AND_ONLY_CHANGES_ROWS.get(fingerprint(text)) ?? `${fingerprint(text)}: ${text}`);

/** The name of an approved statement, or the text of one that is not. */
const nameOf = (text: string) => ONLY_BEFORE_THE_SCHEMA_IS_COMPLETE.get(fingerprint(text)) ?? text;

describe("the statements of the setup that every new process sends", () => {
  it("are all that may change rows, but for the approved ones", () => {
    expect(rowChangesIn(unmarked).map(nameOf)).toEqual([...ONLY_BEFORE_THE_SCHEMA_IS_COMPLETE.values()]);
  });

  // Each case is put into the real list. It fails when the change is taken for approved.
  const block = unmarked.find((text) => text.includes("SET model_name = model WHERE"))!;
  const slugs = unmarked.find((text) => text.includes("_decollide_team_slugs() RETURNS"))!;
  const inBlock = (more: string) => block.replace("END $$", `${more}\nEND $$`);
  const TRIGGER = "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS";
  it.each([
    ["a second row change in an approved block", block, inBlock("UPDATE t SET a = 1;")],
    ["one behind a nested comment", block, `/* outer /* inner */ -- */ UPDATE t SET a = 1; ${block}`],
    ["one behind a line comment and a new line", block, inBlock("-- a repair\nUPDATE t SET a = 1;")],
    ["a call in an approved block", block, inBlock("PERFORM repair_rows();")],
    ["another condition in an approved block", block, block.replace("WHERE model_name IS NULL", "WHERE true")],
    ["a row change after an approved block", block, `${block}; delete from t`],
    ["a WITH around an approved text", undefined, `WITH old AS (DELETE FROM t RETURNING id) ${block}`],
    ["a second row change in an approved function", slugs, slugs.replace("BEGIN", "BEGIN DELETE FROM t;")],
    ["an approved call a second time", undefined, 'SELECT "cinatra"._decollide_team_slugs()'],
    ["an approved call after a CREATE", undefined, 'CREATE TABLE t (a int); SELECT "cinatra"._decollide_team_slugs()'],
    ["an approved call in an expression", undefined, 'DO $$ DECLARE a text; BEGIN a := "cinatra"._decollide_team_slugs(); END $$'],
    ["an approved call in a function that a block calls", undefined, 'CREATE FUNCTION g() RETURNS void LANGUAGE plpgsql AS $$ DECLARE a text; BEGIN a := "cinatra"._decollide_team_slugs(); END $$'],
    ["a block after a trigger function", undefined, `${TRIGGER} $f$ BEGIN RETURN NEW; END $f$; DO $$ BEGIN DELETE FROM t; END $$`],
    ["a block after a trigger function in quotes", undefined, `${TRIGGER} 'BEGIN RETURN NEW; END'; DO $$ BEGIN DELETE FROM t; END $$`],
  ])("%s is not approved", (_way, instead, text) => {
    const changed = instead === undefined ? [...unmarked, text] : unmarked.map((statement) => (statement === instead ? text : statement));
    expect(changed).not.toEqual(unmarked);
    expect(rowChangesIn(changed).map(nameOf)).not.toEqual([...ONLY_BEFORE_THE_SCHEMA_IS_COMPLETE.values()]);
  });

  it("were each read and entered", () => {
    expect(marksOf(marked), WHAT_TO_DO).toEqual([...READ_AND_ONLY_CHANGES_ROWS.values()]);
  });

  const [first, ...others] = marked as [string, ...string[]];
  it.each([
    ["a new repair", [...marked, "UPDATE t SET a = 1"]],
    ["a new repair in the place of another", ["UPDATE t SET a = 1", ...others]],
    ["a changed repair", [`${first}; ANALYZE "cinatra".metadata`, ...others]],
    ["a repair with a changed condition", [first.replace("WHERE", "WHERE true OR"), ...others]],
    ["a removed repair", others],
    ["a removed repair, and another that stands twice", [others[0]!, ...others]],
  ])("%s has to be read and entered", (_way, list) => {
    expect(list).not.toEqual(marked);
    expect(marksOf(list)).not.toEqual([...READ_AND_ONLY_CHANGES_ROWS.values()]);
  });

  it("would each be seen without the mark, in upper and in lower case", () => {
    expect(marked.filter((text) => !mayChangeRows(text) || !mayChangeRows(text.toLowerCase()))).toEqual([]);
  });

  it.each([
    "delete from t",
    "\n  Insert\n  Into t VALUES (1)",
    "-- a repair\nUPDATE t SET a = 1",
    "UPDATE ONLY t SET a = 1",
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
    "COMMENT ON TABLE t IS E'it\\'s -- old'; DELETE FROM t",
    "COMMENT ON TABLE t IS $c$ -- $c$; DELETE FROM t",
    "CREATE FUNCTION repair_rows() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DELETE FROM t; END $$",
  ])("a row change is seen as %j", (text) => {
    expect(mayChangeRows(text)).toBe(true);
  });

  it.each([
    "CREATE TABLE t (a int) /* old */",
    "CREATE TABLE t (a int); -- note\rDELETE FROM t",
    "CREATE TABLE t (a int);\rDELETE FROM t",
    "DO 'BEGIN DELETE FROM t; END'",
    "DO E'BEGIN -- repair\\n DELETE FROM t; END'",
    "DO LANGUAGE plpgsql $$ BEGIN DELETE FROM t; END $$",
    "CREATE FUNCTION f() RETURNS void LANGUAGE sql AS 'DELETE '\n'FROM t'",
    "CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC SELECT 1; END",
    "COMMENT ON TABLE t IS E'it\\'s -- old'",
    "COMMENT ON TABLE t IS U&'\\0027'",
    'DO $$ DECLARE a text; BEGIN a := U&"repair\\005frows"(); END $$',
    "DO $$ BEGIN RAISE NOTICE $m$--$m$; ALTER TABLE t ADD COLUMN a text; END $$",
    "DO $$ BEGIN DO 'BEGIN DELETE FROM t; END'; END $$",
    "DO $$ BEGIN CREATE FUNCTION f() RETURNS void LANGUAGE sql AS 'DELETE FROM t'; END $$",
    "DO $$ BEGIN DO $b$ BEGIN DELETE FROM t; END $b$; END $$",
    'CREATE FUNCTION f("returns trigger" int) RETURNS void LANGUAGE sql AS $$ DELETE FROM t $$',
    'CREATE FUNCTION "f{}"() RETURNS void LANGUAGE sql AS \'DELETE FROM t\'',
    "ALTER TABLE t ADD CHECK (a <> $é$--$é$)",
    "ALTER TABLE t ADD CHECK (a <> $x$ open)",
    "ALTER TABLE é$x$ ADD COLUMN a text",
  ])("a text with a form that is not read counts as a row change: %j", (text) => {
    expect(mayChangeRows(text)).toBe(true);
  });

  it.each([
    "CREATE TRIGGER g BEFORE INSERT OR UPDATE OR DELETE ON t FOR EACH ROW EXECUTE FUNCTION f()",
    "ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES s (a) ON UPDATE CASCADE ON DELETE SET NULL",
    "create or replace function f() returns trigger language plpgsql as $body$ begin delete from t; end $body$",
    "CREATE TABLE t (a text) -- UPDATE t SET a = 1",
    "ALTER TABLE t ADD CHECK (a IN ('update', 'delete from'))",
  ])("a change of the schema alone is not taken for one: %j", (text) => {
    expect(mayChangeRows(text)).toBe(false);
  });
});
