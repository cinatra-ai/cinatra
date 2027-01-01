// cinatra#7326. The rule runs through the gate, so the tests also check which files and names it receives.
import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string; message: string };
type Entry = { rule: string; key: string; reason: string };
type Gate = {
  KNOWN_RULES: Set<string>;
  FLOOR_FILE: string;
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[]; violations: Finding[]; stale: string[] };
};

const ROOT = path.join(__dirname, "..", "..", "..", "..");
const gate = (await import(pathToFileURL(path.join(ROOT, "scripts/ci/core-extension-border-gate.mjs")).href)) as unknown as Gate;
const RULE = "vendor-name-in-raw-sql-column";
const FILE = "src/lib/schema.ts";

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), `the gate has the rule ${RULE}`).toBe(true);
});

function scan(text: string, { file = FILE, entries = [] as Entry[], vendor = "quill" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "border-column-"));
  function put(name: string, content: string) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    const packages = ["@example-org/quill-connector"];
    const lock = JSON.stringify({ packages: packages.map((packageName) => ({ packageName })) });
    put("cinatra-required-extensions.lock.json", lock);
    put("cinatra-dev-extensions.lock.json", lock);
    put("src/app/page.tsx", "export default function Page() { return null; }");
    put("packages/agents/src/kind-table.ts", 'const RENDERER_KIND_TABLE = { "note-input": { renderer: C } };');
    put(file, text);
    put("ledger.json", JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
    const result = gate.scanRepository({
      repoRoot: root,
      baselinePath: path.join(root, "ledger.json"),
      ports: false,
      coreToolRegistrations: [],
      declaredTypeIds: new Map(),
      singleFamilyKinds: new Map(),
      vendorShortNames: new Map([[vendor, { packages, host: "fixture" }]]),
      providerShortNames: new Map([["ink", { packages, host: "fixture" }]]),
      connectionKeyShortNames: new Map([["nib", { packages, host: "fixture" }]]),
    });
    return {
      findings: result.findings.filter((f) => f.rule === RULE),
      violations: result.violations.filter((f) => f.rule === RULE).map((f) => f.detail),
      stale: result.stale,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const sql = (text: string) => `const COLUMN = "quill_id"; const COLUMNS = "id int, quill_id text"; const query = \`${text}\`;`;
const details = (text: string) => scan(text).findings.map((f) => f.detail);
const column = (name = "quill_id", table = "notes", vendor = "quill") => `column ${name} of ${table} carries ${vendor}`;
const index = (name = "quill_notes_idx") => `index ${name} carries quill`;

describe("columns and indexes that raw SQL in core names", () => {
  // One entry for each row of the border document's table: statements, and the finding or null.
  const ROWS: Record<string, [statements: string[], detail: string | null]> = {
    "A column of a new table": [
      [
        "CREATE TABLE notes (id int, quill_id text)",
        "create table notes(quill_id text)",
        'CREATE TABLE IF NOT EXISTS "${schema}"."notes" (\n  id int DEFAULT (1 + 2) CHECK (id IN (1, 2)),\n  "quill_id" text,\n  PRIMARY KEY (id)\n)',
        "CREATE TEMP TABLE notes (kind text DEFAULT 'a, b) c', quill_id text)",
        "CREATE TABLE notes (id int, -- the first one's id, and more)\n quill_id text)",
        "CREATE TABLE notes (/* a, b */ quill_id text)",
        "CREATE TABLE notes (id int); CREATE TABLE notes (id int, quill_id text);",
      ],
      column(),
    ],
    "A new column of a table, also one of several changes": [
      [
        "ALTER TABLE notes ADD COLUMN IF NOT EXISTS quill_id text",
        "ALTER TABLE IF EXISTS ONLY ${schema}.notes ADD quill_id text",
        'alter table "notes"\n  add column "quill_id" text;',
        "ALTER TABLE notes ADD COLUMN id numeric(1, 2), DROP COLUMN kind, ADD COLUMN quill_id text",
        "ALTER TABLE notes ADD CONSTRAINT one UNIQUE (id, kind), ADD COLUMN quill_id text",
        "ALTER TABLE notes ADD COLUMN quill_id ${type}",
      ],
      column(),
    ],
    "A new name for a column": [["ALTER TABLE notes RENAME COLUMN id TO quill_id", 'ALTER TABLE "app"."notes" RENAME id TO "quill_id"'], column()],
    "A new index": [
      [
        "CREATE INDEX IF NOT EXISTS quill_notes_idx ON notes (id)", "CREATE UNIQUE INDEX CONCURRENTLY quill_notes_idx ON ONLY notes (id)", 'create index\n  "quill_notes_idx"\n  on "${schema}".notes (id)',
        "CREATE TABLE notes (id int); CREATE INDEX quill_notes_idx ON notes (id)",
      ],
      index(),
    ],
    "A new name for an index": [["ALTER INDEX notes_idx RENAME TO quill_notes_idx", 'ALTER INDEX IF EXISTS "${schema}".notes_idx RENAME TO "quill_notes_idx"'], index()],
    "A name or a list of columns from a plain string or a constant with one in the same file, alone or as the only argument of a call": [
      [
        "ALTER TABLE notes ADD COLUMN ${COLUMN} text", "ALTER TABLE notes ADD COLUMN ${quoteIdent(COLUMN)} text", 'CREATE TABLE notes ("${COLUMN}" text)', "CREATE TABLE notes (${COLUMNS})",
        'ALTER TABLE ${q("notes")} RENAME COLUMN id TO ${"quill_id"}',
      ],
      column(),
    ],
    "A statement in a body or a string of the SQL": [
      [
        "DO $$ BEGIN ALTER TABLE notes ADD COLUMN quill_id text; END $$",
        "DO $$ BEGIN EXECUTE 'ALTER TABLE notes ADD COLUMN quill_id text'; END $$",
        "DO $$ BEGIN EXECUTE 'ALTER TABLE pages ADD COLUMN id text'; ALTER TABLE notes ADD a text DEFAULT 'x', ADD COLUMN quill_id text DEFAULT 'y'; END $$",
      ],
      column(),
    ],
    "The vendor's name as a whole word beside a substitution": [["ALTER TABLE notes ADD COLUMN quill_${kind} text", 'CREATE TABLE notes ("quill_${kind}" text)'], column("quill_${…}")],
    "A substitution that touches the vendor's name": [["ALTER TABLE notes ADD COLUMN quill${kind} text", "CREATE INDEX ${prefix}quill ON notes (id)", "CREATE TABLE notes (qu_${kind}_ill text)"], null],
    "A longer word": [["CREATE TABLE notes (quilled_at date)", "CREATE INDEX quills ON notes (id)"], null],
    "The vendor's name in a type, a default, a check, a key or a constraint": [
      [
        "CREATE TABLE notes (kind text DEFAULT 'quill', CONSTRAINT quill_key UNIQUE (kind))",
        "CREATE TABLE notes (kind quill, CHECK (quill_id > 1), FOREIGN KEY (quill_id) REFERENCES quill (id), UNIQUE (quill_id), LIKE quill INCLUDING ALL)",
        "ALTER TABLE notes ADD CONSTRAINT quill_key UNIQUE (kind), RENAME CONSTRAINT one TO quill_key",
      ],
      null,
    ],
    "The vendor's name in the table only": [["CREATE TABLE quill_notes (id int)", "ALTER TABLE notes RENAME TO quill_notes", "CREATE INDEX notes_idx ON quill_notes (quill_id)"], null],
    "A statement that only uses, changes or drops a column or an index": [
      ["ALTER TABLE notes DROP COLUMN quill_id, ALTER COLUMN quill_id SET NOT NULL", "ALTER TABLE notes RENAME COLUMN quill_id TO id", "DROP INDEX quill_notes_idx", "ALTER INDEX quill_notes_idx RENAME TO notes_idx", "INSERT INTO notes (quill_id) VALUES (1)", "SELECT quill_id FROM notes"],
      null,
    ],
    "A comment of the SQL": [["CREATE TABLE notes (id int -- quill_id text\n)", "CREATE TABLE notes (id int /* , quill_id text */)", "-- CREATE INDEX quill_notes_idx ON notes (id)"], null],
    "A column without a type, as before `AS` and a query": [["CREATE TABLE notes (quill_id) AS SELECT 1"], null],
    "A column behind a substitution without a comma between them": [["CREATE TABLE notes (${shared} quill_id text)"], null],
    "A column of a view, of a type or of the result of a function": [
      ["CREATE VIEW notes_view (quill_id) AS SELECT 1", "CREATE TYPE note AS (quill_id text)", "CREATE FUNCTION notes() RETURNS TABLE (quill_id text) AS $$ SELECT 1 $$"],
      null,
    ],
    "A statement put together from separate texts": [['` + "ALTER TABLE notes " + "ADD COLUMN quill_id text" + `'], null],
  };

  it("has one entry here for each row of the border document's table, with the row's example", () => {
    const doc = readFileSync(path.join(ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const section = doc.split(`### \`${RULE}\``)[1]?.split("\n### ")[0] ?? "";
    const rows = section.split("\n").filter((line) => line.startsWith("| ")).slice(2).map((row) => row.split(" | "));
    expect(rows.map((row) => row[0].slice(2))).toEqual(Object.keys(ROWS));
    expect(rows.map((row) => row.at(-1) === "finding |")).toEqual(Object.values(ROWS).map(([, detail]) => detail !== null));
    for (const row of rows) expect(ROWS[row[0].slice(2)][0].some((statement) => statement.includes(row[1].slice(1, -1))), row[1]).toBe(true);
  });

  it.each(Object.entries(ROWS))("%s", (_row, [statements, detail]) => {
    for (const statement of statements) {
      expect(details(sql(statement)), statement).toEqual(detail === null ? [] : [detail]);
      expect(details(sql(statement).replaceAll("quill", "local")), statement).toEqual([]);
    }
  });

  // A statement in a string has its own comments and strings. Each row: the statement, and the finding.
  it.each<[string, string, string[]]>([
    ["a comment between two changes", "ALTER TABLE notes ADD COLUMN id text, -- the order\n ADD COLUMN quill_id text", [column()]],
    ["a comment in a list", "CREATE TABLE notes (id int, /* a, b) */ quill_id text)", [column()]],
    ["a comment that holds a column", "CREATE TABLE notes (id int -- , quill_id text\n)", []],
    ["a comment that holds a statement", "-- CREATE INDEX quill_notes_idx ON notes (id)\n CREATE INDEX notes_idx ON notes (id)", []],
    ["a string with a comma and a bracket", "CREATE TABLE notes (kind text DEFAULT 'a, b) c', quill_id text)", [column()]],
    ["a string that looks like a comment", "ALTER TABLE notes ADD COLUMN kind text DEFAULT 'a -- b', ADD COLUMN quill_id text", [column()]],
    ["a dollar string as a value", "CREATE TABLE notes (kind text DEFAULT $a$one, quill_kind (two$a$, quill_id text)", [column()]],
    ["a dollar string that holds the vendor's name", "CREATE TABLE notes (kind text DEFAULT $a$Connect local, quill or more$a$, id int)", []],
    ["a dollar string in a change", "ALTER TABLE notes ADD COLUMN kind text DEFAULT $a$one; two, ADD quill_kind$a$, ADD COLUMN quill_id text", [column()]],
    ["a dollar string without a tag", "CREATE TABLE notes (help text DEFAULT $$Connect local, quill or more$$, quill_id text)", [column()]],
    ["a dollar string that looks like a comment", "CREATE TABLE notes (help text DEFAULT $a$Use --help /* it's$a$, quill_id text)", [column()]],
    ["a string with escapes", "CREATE TABLE notes (kind text DEFAULT E'it\\\\'s -- one, quill_kind text', quill_id text)", [column()]],
    ["a plain string that ends in a backslash", "CREATE TABLE notes (kind text DEFAULT 'a\\\\', quill_id text)", [column()]],
    ["a quoted name with a comma", 'CREATE TABLE notes ("a, b text" int, "it\'s (one" int, quill_id text)', [column()]],
    ["a comment with a quote", "CREATE TABLE notes (id int, -- it's the first\n quill_id text) -- it's all", [column()]],
    ["a comment in a comment", "/* one /* two */ CREATE INDEX quill_notes_idx ON notes (id); */ CREATE INDEX notes_idx ON notes (id)", []],
    ["a comment in a comment of a list", "CREATE TABLE notes (/* a /* b */ , quill_kind text */ quill_id text)", [column()]],
    ["a string that holds the vendor's name", "CREATE TABLE notes (kind text DEFAULT 'a, quill_id text', id int)", []],
  ])("reads %s, also in a statement that stands in a string", (_name, statement, expected) => {
    const quote = (text: string) => text.replaceAll("'", "''");
    const block = (body: string) => `DO $do$ BEGIN ${body}\n; END $do$`;
    const formatted = `EXECUTE format('${quote(statement.replace("notes", "%I.notes"))}', current_schema())`;
    const places = [statement, block(statement), block(`EXECUTE '${quote(statement)}'`), block(formatted), block(`EXECUTE $run$${statement}$run$`), `DO '${quote(`BEGIN ${formatted}; END`)}'`];
    for (const text of places) {
      expect(details(sql(text)), text).toEqual(expected);
    }
  });

  it("counts a column once for each table and points to its line", () => {
    const text = [
      "run(`CREATE TABLE notes (", "  id int,", "  quill_id text", ")`);",
      "run(`ALTER TABLE notes ADD COLUMN quill_id text`);",
      'run("ALTER TABLE pages ADD COLUMN quill_id text");',
      "run(`ALTER TABLE ${schema}.pages", "  ADD COLUMN id int,", "  ADD COLUMN quill_kind text`);",
    ].join("\n");
    expect(scan(text).findings.map((f) => [f.line, f.detail])).toEqual([[3, column()], [6, column("quill_id", "pages")], [9, column("quill_kind", "pages")]]);
  });

  it.each([
    ["src/lib/schema.ts", 1], ["packages/notes/src/schema.ts", 1], ["migrations/core/core__0001_notes.mjs", 1],
    ["packages/notes/scripts/schema.ts", 0], ["src/lib/schema.test.ts", 0],
  ])("%s gives %i", (file, count) => {
    for (const statement of ["ALTER TABLE notes ADD quill_id int", "CREATE INDEX quill_idx ON notes (id)"]) expect(scan(sql(statement), { file }).findings).toHaveLength(count);
  });

  const MIGRATION = "migrations/core/core__0001_notes.mjs";
  const AWAY = "export function up(pgm) { pgm.sql(`ALTER TABLE notes RENAME COLUMN quill_id TO outside_id; DROP INDEX quill_notes_idx;`); }";
  const BACK = "`ALTER TABLE notes RENAME COLUMN outside_id TO quill_id; CREATE INDEX quill_notes_idx ON notes (quill_id);`";
  const BOTH = [column(), index()];

  // Each row: the rest of a migration whose `up` takes the names away, and what the rule finds in it.
  it.each<[string, string, string[]]>([
    ["a function", `export function down(pgm) { pgm.sql(${BACK}); }`, []],
    ["an async function", `export async function down(pgm) { await pgm.db.query(${BACK}); }`, []],
    ["a constant with a function", `export const down = (pgm) => { pgm.sql(${BACK}); };`, []],
    ["a function that is exported below", `function undo(pgm) { pgm.sql(${BACK}); }\nexport { undo as down };`, []],
    ["a constant that only it uses", `const OLD_SHAPE = ${BACK};\nexport function down(pgm) { pgm.sql(OLD_SHAPE); }`, []],
    ["an exported helper of a helper", `const OLD_SHAPE = ${BACK};\nexport function buildDownSql() { return [OLD_SHAPE]; }\nexport function down(pgm) { buildDownSql().forEach((s) => pgm.sql(s)); }`, []],
    ["a helper that calls itself", `function build(n) { return n ? build(n - 1) : ${BACK}; }\nexport function down(pgm) { pgm.sql(build(1)); }`, []],
    ["two helpers that call each other", `function one(n) { return n ? two(n - 1) : ${BACK}; }\nfunction two(n) { return one(n); }\nexport function down(pgm) { pgm.sql(one(1)); }`, []],
    ["constants from a list", `const [OLD_SHAPE] = [${BACK}];\nexport function down(pgm) { pgm.sql(OLD_SHAPE); }`, []],
    ["a helper that another part uses too", `function build() { return ${BACK}; }\nexport function check() { return build(); }\nexport function down(pgm) { pgm.sql(build()); }`, BOTH],
    ["a helper that another part uses in an object", `const build = () => ${BACK};\nexport const parts = { build };\nexport function down(pgm) { pgm.sql(build()); }`, BOTH],
    ["a helper that nothing uses", `export function build() { return ${BACK}; }\nexport function down() {}`, BOTH],
    ["a function of this name that is not exported", `function down(pgm) { pgm.sql(${BACK}); }`, BOTH],
    ["an object with texts for both ways", `const SQL = { up: [], down: ${BACK} };\nexport function down(pgm) { pgm.sql(SQL.down); }\nexport const ready = SQL.up.length;`, BOTH],
  ])("reads what a migration brings in and not what its `down` gives back: %s", (_name, rest, expected) => {
    expect(scan(`${AWAY}\n${rest}`, { file: MIGRATION }).findings.map((f) => f.detail)).toEqual(expected);
  });

  it("refuses a name that `up` brings in, also when `down` takes it away or gives it back", () => {
    for (const back of ["`ALTER TABLE notes RENAME COLUMN quill_id TO id`", BACK]) {
      const text = `export function up(pgm) { pgm.sql(${BACK}); }\nexport function down(pgm) { pgm.sql(${back}); }`;
      expect(scan(text, { file: MIGRATION }).violations).toEqual(BOTH);
    }
    const again = `const build = () => ${BACK};\nexport function up(pgm) { pgm.sql(build()); }\nexport function down(pgm) { return up(pgm); }`;
    expect(scan(again, { file: MIGRATION }).violations).toEqual(BOTH);
    const first = `export function up(pgm) { down(pgm); }\nexport function down(pgm) { pgm.sql(${BACK}); }`;
    expect(scan(first, { file: MIGRATION }).violations).toEqual(BOTH);
    const shared = `const build = () => ${BACK};\nexport function up(pgm) { pgm.sql(build()); }\nexport function down(pgm) { pgm.sql(build()); }`;
    expect(scan(shared, { file: MIGRATION }).violations).toEqual(BOTH);
  });

  it("reads a `down` outside the migrations like other code", () => {
    expect(scan(`export function down(pgm) { pgm.sql(${BACK}); }`).findings.map((f) => f.detail)).toEqual(BOTH);
  });

  // Migrations of the repository as they are, with a word of what they drop in the place of a vendor.
  it.each([
    ["core__0087_drop-dashboards-visibility.mjs", "visibility", "column visibility of dashboards carries visibility"],
    ["core__0155_drop-email-correlation-data-indexes.mjs", "campaign", "index objects_data_campaign_idx carries campaign"],
  ])("does not refuse what %s gives back", (name, vendor, detail) => {
    const file = `migrations/core/${name}`;
    const text = readFileSync(path.join(ROOT, file), "utf8");
    expect(scan(text, { file, vendor }).findings).toEqual([]);
    const other = text.replace("export function down(", "export function other(");
    expect(scan(other, { file, vendor }).findings.map((f) => f.detail)).toEqual([detail]);
  });

  it("uses the names a provider and a connection key declare", () => {
    expect(details(sql("CREATE TABLE notes (ink_id int, nib int)"))).toEqual([column("ink_id", "notes", "ink"), column("nib", "notes", "nib")]);
  });

  it("refuses another column beside a recorded one and marks a removed one stale", () => {
    const entries = [{ rule: RULE, key: `${FILE}::${column()}`, reason: "A column recorded in the fixture." }];
    expect(scan(sql("CREATE TABLE notes (quill_id int)"), { entries })).toMatchObject({ violations: [], stale: [] });
    const other = scan(sql("CREATE TABLE notes (quill_kind int)"), { entries });
    expect(other.violations).toEqual([column("quill_kind")]);
    expect(other.stale).toEqual([`${RULE}::${entries[0].key}`]);
  });

  it("names for each recorded place the issue that removes it", () => {
    const { entries } = JSON.parse(readFileSync(path.join(ROOT, gate.FLOOR_FILE), "utf8")) as { entries: Entry[] };
    for (const entry of entries.filter((e) => e.rule === RULE)) {
      expect(entry.reason.match(/cinatra#\d+(?= removes it)/)?.[0], entry.key).toBe(entry.key.endsWith(" nango") ? "cinatra#7254" : "cinatra#5117");
    }
  });
});
