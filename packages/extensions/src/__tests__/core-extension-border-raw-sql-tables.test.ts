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
const RULE = "vendor-name-in-raw-sql-table";
const FILE = "src/lib/schema.ts";

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), `the gate has the rule ${RULE}`).toBe(true);
});

function scan(text: string, { file = FILE, entries = [] as Entry[], vendor = "quill" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "border-sql-"));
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

const sql = (text: string) => `const TABLE = "quill_notes"; export const NOTES = "notes"; const query = \`${text}\`;`;
const details = (text: string) => scan(text).findings.map((f) => f.detail);
const TABLE = "table quill_notes";

describe("tables that raw SQL in core declares", () => {
  // One entry for each row of the border document's table: statements, and the finding or null.
  const ROWS: Record<string, [statements: string[], detail: string | null]> = {
    "A new table with a column list": [
      [
        'CREATE TABLE IF NOT EXISTS "${schema}".quill_notes (id int)',
        "CREATE TABLE quill_notes (id int)",
        "create table quill_notes(id int)",
        "CREATE TABLE\n  IF NOT EXISTS\n  ${schema}.quill_notes\n  (id int)",
        'CREATE TABLE "app"."quill_notes" (id int)',
        "SELECT 1; CREATE TABLE app.quill_notes (id int);",
      ],
      TABLE,
    ],
    "A new temporary or unlogged table": [
      ["CREATE TEMP TABLE quill_notes (id int)", "CREATE LOCAL TEMPORARY TABLE quill_notes (id int)", "CREATE GLOBAL TEMP TABLE quill_notes (id int)", "CREATE UNLOGGED TABLE quill_notes (id int)"],
      TABLE,
    ],
    "A new table with `AS` and a query, `PARTITION OF` or `ON COMMIT`": [
      [
        "CREATE TABLE quill_notes AS SELECT 1",
        "CREATE TABLE quill_notes AS (SELECT 1)",
        "CREATE TABLE quill_notes AS WITH a AS (SELECT 1) SELECT * FROM a",
        "CREATE TABLE quill_notes AS TABLE notes",
        "CREATE TABLE quill_notes AS VALUES (1)",
        "CREATE TABLE quill_notes AS EXECUTE read_notes",
        "CREATE TABLE quill_notes PARTITION OF notes DEFAULT",
        "CREATE TEMP TABLE quill_notes ON COMMIT DROP AS SELECT 1",
      ],
      TABLE,
    ],
    "A new table with a substitution as its definition": [["CREATE TABLE quill_notes ${columns}"], TABLE],
    "A new name for a table": [
      ["ALTER TABLE notes RENAME TO quill_notes", 'ALTER TABLE IF EXISTS ONLY "${schema}".notes RENAME TO "quill_notes";'],
      TABLE,
    ],
    "A name from a plain string or a constant with one in the same file, alone or as the only argument of a call": [
      [
        "CREATE TABLE ${TABLE} (id int)",
        "CREATE TABLE ${quoteIdent(TABLE)} (id int)",
        'CREATE TABLE IF NOT EXISTS "${schema}"."${TABLE}" (id int)',
        "CREATE TABLE ${t(NOTES)} (id int); CREATE TABLE ${q(schema)}.${q(TABLE)} (id int)",
        'CREATE TABLE ${t("quill_notes")} (id int)',
        "ALTER TABLE ${NOTES} RENAME TO ${TABLE}",
      ],
      TABLE,
    ],
    "A name from any other substitution": [
      ["CREATE TABLE ${names.notes} (id int)", "CREATE TABLE ${qualified(schema, TABLE)} (id int)", "CREATE TABLE ${other} (id int)", "CREATE TABLE ${t(NOTES)} (id int)", "ALTER TABLE ${TABLE} RENAME TO ${NOTES}"],
      null,
    ],
    "A statement in a comment, a body or a string of the SQL": [
      [
        "DO $$ BEGIN CREATE TABLE quill_notes (id int); END $$",
        "-- CREATE TABLE quill_notes (id int)",
        "DO $$ BEGIN EXECUTE 'CREATE TABLE quill_notes (id int)'; END $$",
      ],
      TABLE,
    ],
    "The vendor's name as a whole word beside a substitution": [["CREATE TABLE quill_${kind} (id int)", 'CREATE TABLE "quill_${kind}" (id int)'], "table quill_${…}"],
    "A substitution that touches the vendor's name": [
      ["CREATE TABLE quill${kind} (id int)", "CREATE TABLE ${prefix}quill (id int)", "CREATE TABLE ${prefix}Quill_notes (id int)", "CREATE TABLE quill${kind} AS SELECT 1"],
      null,
    ],
    "A longer word": [["CREATE TABLE quilled_notes (id int)", "ALTER TABLE notes RENAME TO quills"], null],
    "The vendor's name in the schema, a column or a constraint only": [
      ["CREATE TABLE quill.notes (quill_id int)", "CREATE TABLE notes (id int, CONSTRAINT quill_key UNIQUE (id))", "ALTER TABLE notes RENAME COLUMN id TO quill_id"],
      null,
    ],
    "A statement that only uses, changes or drops a table": [
      ["ALTER TABLE quill_notes ADD id int", "DROP TABLE IF EXISTS quill_notes", "INSERT INTO quill_notes (id) VALUES (1)", "ALTER TABLE quill_notes RENAME TO notes"],
      null,
    ],
    "A sentence about a table": [["Create table quill first", "Create table quill as needed", "ALTER TABLE quill later"], null],
    "A sentence with the form of a statement": [["Create table quill (first)"], "table quill"],
    "`CREATE FOREIGN TABLE`, `SELECT INTO`, or a substitution between `TABLE` and the name": [
      ["CREATE FOREIGN TABLE quill_notes (id int)", "SELECT id INTO quill_notes FROM notes", "CREATE TABLE ${ifNew} quill_notes (id int)"],
      null,
    ],
    "A definition behind a comment, or `OF`, `USING` or `WITH` behind the name": [
      ["CREATE TABLE quill_notes USING heap AS SELECT 1", "CREATE TABLE quill_notes OF note", "CREATE TABLE quill_notes WITH (fillfactor = 70) AS SELECT 1", "CREATE TABLE quill_notes /* notes */ (id int)"],
      null,
    ],
    "A statement put together from separate texts": [['` + "CREATE TABLE " + "quill_notes (id int)" + `', '` + "CREATE TABLE quill_notes" + " (id int)" + `'], null],
    "Spaces around the dot behind a schema": [["CREATE TABLE app . quill_notes (id int)"], null],
  };

  it("has one entry here for each row of the border document's table, with the row's example", () => {
    const doc = readFileSync(path.join(ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const section = doc.split(`### \`${RULE}\``)[1].split("\n### ")[0];
    const rows = section.split("\n").filter((line) => line.startsWith("| ")).slice(2).map((row) => row.split(" | "));
    expect(rows.map((row) => row[0].slice(2))).toEqual(Object.keys(ROWS));
    expect(rows.map((row) => row.at(-1) === "finding |")).toEqual(Object.values(ROWS).map(([, detail]) => detail !== null));
    for (const row of rows) expect(ROWS[row[0].slice(2)][0].some((statement) => statement.includes(row[1].slice(1, -1))), row[1]).toBe(true);
  });

  it.each(Object.entries(ROWS))("%s", (_row, [statements, detail]) => {
    for (const statement of statements) expect(details(sql(statement)), statement).toEqual(detail === null ? [] : [detail]);
  });

  // Which text a name stands for. The module's constant always carries the vendor, so a reading that
  // skips the name's own declaration shows.
  const OWN: Record<string, [code: (query: string) => string, known: boolean, modifier?: string]> = {
    "a constant of the module": [(query) => `run(\`${query}\`);`, true],
    "an exported constant": [(query) => `run(\`${query}\`);`, true, "export "],
    "a constant that shares its name with a type": [(query) => `type TABLE = typeof TABLE; run(\`${query}\`);`, true],
    "a parameter": [(query) => `function make(TABLE: string) { run(\`${query}\`); }`, false],
    "a destructured parameter": [(query) => `const make = ({ TABLE }: Names) => run(\`${query}\`);`, false],
    "an inner constant": [(query) => `function make() { const TABLE = "note_pages"; run(\`${query}\`); }`, false],
    "a let": [(query) => `function make() { let TABLE = "quill_notes"; run(\`${query}\`); }`, false],
    "a let that is assigned again": [(query) => `function make() { let TABLE = "quill_notes"; TABLE = next(); run(\`${query}\`); }`, false],
  };
  // The written name and the name the place carries when TABLE is the module's constant.
  const PLACES: [place: string, written: string, name: string][] = [
    ["alone", "${TABLE}", "quill_notes"],
    ["alone, in a call", "${t(TABLE)}", "quill_notes"],
    ["alone, in quotes", '"${TABLE}"', "quill_notes"],
    ["behind an unknown part", "${kind}_${TABLE}", "${…}_quill_notes"],
    ["around an unknown part", "${TABLE}_${kind}_${TABLE}", "quill_notes_${…}_quill_notes"],
    ["before an unknown part", "${TABLE}_${kind}", "quill_notes_${…}"],
  ];
  const GRID = Object.entries(OWN).flatMap(([own, [code, known, modifier = ""]]) =>
    PLACES.flatMap(([place, written, name]) =>
      ["", "app.", "${schema}.", "quill."].map((schema) => ({ own, place, schema, code, modifier, written, expected: known ? [`table ${name}`] : [] }))));

  it.each(GRID)("reads $own $place behind the schema '$schema'", ({ code, modifier, schema, written, expected }) => {
    expect(details(`${modifier}const TABLE = "quill_notes"; ${code(`CREATE TABLE ${schema}${written} (id int)`)}`)).toEqual(expected);
  });

  it("reads an inner constant that carries the vendor, and not the constant of another function", () => {
    expect(details('const TABLE = "notes"; function other() { const TABLE = "quill_notes"; } run(`CREATE TABLE ${TABLE} (id int)`);')).toEqual([]);
    expect(details('const TABLE = "notes"; function make() { const TABLE = "quill_notes"; run(`CREATE TABLE ${TABLE} (id int)`); }')).toEqual([TABLE]);
  });

  it("reads the exported constant of a migration file", () => {
    const text = 'export const NOTES_TABLE = "quill_notes"; export function up(pgm) { pgm.sql(`CREATE TABLE IF NOT EXISTS ${t(NOTES_TABLE)} (id int)`); }';
    expect(scan(text, { file: "migrations/core/core__0001_notes.mjs" }).findings.map((f) => f.detail)).toEqual([TABLE]);
  });

  it("does not take the constant of another function for an imported name", () => {
    expect(details('import { TABLE } from "./names"; function other() { const TABLE = "quill_notes"; } run(`CREATE TABLE ${TABLE} (id int)`);')).toEqual([]);
  });

  it.each([
    ['${"quill.notes"}', []],
    ['${t("quill.notes")}', []],
    ['${"app.quill_notes"}', [TABLE]],
    ['${"app."}quill_notes', [TABLE]],
    ['"${"quill.notes"}"', ["table quill.notes"]],
    ['"quill.notes"', ["table quill.notes"]],
  ])("splits the schema from the name %s, not inside quotes", (written, expected) => {
    expect(details(`run(\`CREATE TABLE ${written} (id int)\`);`)).toEqual(expected);
  });

  it("does not join the parts on both sides of an unknown part to one vendor name", () => {
    for (const name of ["qu_${kind}_ill", "${kind}_qu_${kind}_ill", "qu${kind}ill", 'qu_${t(kind)}_ill']) expect(details(sql(`CREATE TABLE ${name} (id int)`)), name).toEqual([]);
    expect(details(sql("CREATE TABLE qu_ill (id int); CREATE TABLE ${kind}_qu_ill (id int)"))).toEqual(["table qu_ill", "table ${…}_qu_ill"]);
  });

  it.each([
    ["a plain string", '"CREATE TABLE quill_notes (id int)"'],
    ["a tagged template", "sql`CREATE TABLE ${schema}.quill_notes (id int)`"],
    ["a template inside a substitution", "`SELECT 1; ${ok ? `CREATE TABLE quill_notes (id int)` : ``}`"],
  ])("reads %s", (_name, text) => {
    expect(details(`run(${text});`)).toEqual([TABLE]);
  });

  it.each([
    ["src/lib/schema.ts", 1],
    ["packages/notes/src/schema.ts", 1],
    ["migrations/core/core__0001_notes.mjs", 1],
    ["packages/notes/scripts/schema.ts", 0],
    ["src/lib/__tests__/schema.ts", 0],
    ["src/lib/schema.test.ts", 0],
    ["next.config.mjs", 0],
  ])("%s gives %i", (file, count) => {
    expect(scan(sql("CREATE TABLE quill_notes (id int)"), { file }).findings).toHaveLength(count);
  });

  it("uses the names a provider and a connection key declare", () => {
    expect(details(sql("CREATE TABLE ink_notes (id int); CREATE TABLE notes_nib (id int)"))).toEqual(["table ink_notes", "table notes_nib"]);
  });

  it("counts a name once in a file, also over two texts, and points to the line of its first statement", () => {
    const statement = "CREATE TABLE quill_notes (id int);";
    const { findings } = scan(`run(\`SELECT 1;\n${statement}\n${statement}\`);\nrun("${statement}");`);
    expect(findings).toMatchObject([{ file: FILE, line: 2, detail: TABLE }]);
    expect(findings).toHaveLength(1);
  });

  it("points to the line of a plain string, whose line breaks are written as \\n", () => {
    expect(scan('run(\n  "SELECT 1;\\nCREATE TABLE quill_notes (id int)");').findings).toMatchObject([{ line: 2 }]);
  });

  it("counts a table that carries two vendors once and names both", () => {
    const { findings } = scan(sql("CREATE TABLE quill_ink_notes (id int)"));
    expect(findings).toMatchObject([{ detail: "table quill_ink_notes", message: "core declares a table after an outside vendor (ink, quill)" }]);
  });

  it("refuses another table in the place of a recorded one and marks the recorded one stale", () => {
    const entries = [{ rule: RULE, key: `${FILE}::${TABLE}`, reason: "A table recorded in the fixture." }];
    expect(scan(sql("CREATE TABLE quill_notes (id int)"), { entries })).toMatchObject({ violations: [], stale: [] });
    const other = scan(sql("CREATE TABLE quill_pages (id int)"), { entries });
    expect(other.violations).toEqual(["table quill_pages"]);
    expect(other.stale).toEqual([`${RULE}::${entries[0].key}`]);
  });

  // The table of the connection service goes with one issue, every other recorded table with the other.
  it("names for each recorded table the issue that removes it", () => {
    const { entries } = JSON.parse(readFileSync(path.join(ROOT, gate.FLOOR_FILE), "utf8")) as { entries: Entry[] };
    const recorded = entries.filter((e) => e.rule === RULE);
    for (const entry of recorded) expect(entry.reason.match(/cinatra#\d+(?= removes it)/)?.[0], entry.key).toBe(entry.key.endsWith("::table nango_connection") ? "cinatra#7254" : "cinatra#5117");
  });

  it("reads the table a migration brings in and not the one its `down` gives back", () => {
    const file = "migrations/core/core__0001_notes.mjs";
    const migration = (up: string, down: string) => `export function up(pgm) { pgm.sql("${up}"); }\nexport function down(pgm) { pgm.sql("${down}"); }`;
    const away = "ALTER TABLE quill_notes RENAME TO notes";
    const back = "ALTER TABLE notes RENAME TO quill_notes";
    expect(scan(migration(away, back), { file }).findings).toEqual([]);
    expect(scan(migration(back, away), { file }).violations).toEqual([TABLE]);
  });

  it("does not refuse the table that a migration of the repository gives back", () => {
    const file = "migrations/core/core__0152_drop-email-send-events.mjs";
    const text = readFileSync(path.join(ROOT, file), "utf8");
    expect(scan(text, { file, vendor: "email" }).findings).toEqual([]);
    const other = text.replace("export function down(", "export function other(");
    expect(scan(other, { file, vendor: "email" }).findings.map((f) => f.detail)).toEqual(["table email_send_events"]);
  });
});
