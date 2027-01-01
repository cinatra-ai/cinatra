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
const ATTRIBUTE = "vendor-name-in-jsx-attribute-name";
const FUNCTION = "vendor-name-in-function-property";
const TYPE = "vendor-name-in-single-string-type";
const RULES = [ATTRIBUTE, FUNCTION, TYPE];
const FILE = "src/lib/view.tsx";

beforeEach(() => {
  for (const rule of RULES) expect(gate.KNOWN_RULES.has(rule), `the gate has the rule ${rule}`).toBe(true);
});

function scan(text: string, { file = FILE, entries = [] as Entry[] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "border-own-name-"));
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
      vendorShortNames: new Map([["quill", { packages, host: "fixture" }]]),
      providerShortNames: new Map([["ink", { packages, host: "fixture" }]]),
      connectionKeyShortNames: new Map([["nib", { packages, host: "fixture" }]]),
    });
    return {
      findings: result.findings.filter((f) => RULES.includes(f.rule)),
      violations: result.violations.filter((f) => RULES.includes(f.rule)).map((f) => f.detail),
      stale: result.stale,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const details = (text: string, file = FILE) => scan(text, { file }).findings.map((f) => `${f.rule}: ${f.detail}`);
const attribute = (name = "quillReady", component = "Connect") => `${ATTRIBUTE}: attribute name ${name} of ${component} carries quill`;
const property = (name = "saveQuill") => `${FUNCTION}: function property ${name} carries quill`;
const type = (owner: string, value = "quill-connect") => `${TYPE}: single string type ${value} of ${owner} carries quill`;

type Rows = Record<string, [texts: string[], detail: string | null]>;

// One entry for each row of the border document's tables: the texts, and the finding or null.
const ATTRIBUTES: Rows = {
  "The name of an attribute with a value": [["<Connect quillReady={ready} />", '<Connect local quillReady="1">Local</Connect>', "<ui.Connect quillReady={ready} />", "<p>{on && <Connect quillReady={ready} />}</p>"], attribute()],
  "The name of an attribute without a value": [["<Connect quillReady />"], attribute()],
  "An attribute of an element of the page": [['<p data-quill="1" />'], attribute("data-quill", "p")],
  "A longer word": [["<Connect quilling />"], null],
  "The value of an attribute": [['<Connect provider="quill" />', "<Connect provider={quill} />"], null],
  "The name of a component": [["<Quill ready />"], null],
  "A spread": [["<Connect {...{ quillReady: true }} />"], null],
};
const FUNCTIONS: Rows = {
  "A method of an object or a class": [["({ saveQuill() {} })", "({ async saveQuill() {} })", "class Port { saveQuill() {} }", "class Port { static saveQuill() {} }", "run({ deep: [{ saveQuill() {} }] })"], property()],
  "A getter or a setter": [["({ get quill() { return 1; } })", "class Port { set quill(value: number) {} }"], property("quill")],
  "A property of an object that holds a function": [
    ["({ saveQuill: () => 1 })", "({ saveQuill: async function () {} })", "({ saveQuill: (() => 1) as Save })", "({ saveQuill: given ?? (() => 1) })", "({ saveQuill: on ? () => 1 : undefined })", "({ saveQuill: useCallback(() => 1, []) })"],
    property(),
  ],
  "A property of a class that holds a function": [["class Port { saveQuill = () => 1 }"], property()],
  "A name in quotes, also in brackets": [['({ "quill-connector": () => 1 })', '({ ["quill-connector"]: () => 1 })', '({ "quill-connector"() {} })'], property("quill-connector")],
  "A longer word": [["({ quilling() {} })", "({ tranquill: () => 1 })"], null],
  "A property that holds something else": [["({ saveQuill: save })", "({ saveQuill: save() })", "({ saveQuill: 1 })", "class Port { saveQuill = save }"], null],
  "A property without a value of its own": [["({ saveQuill })"], null],
  "A member of a type": [["interface Port { saveQuill(): void }", "type Port = { saveQuill: () => void }", "interface Port { get quill(): boolean; set quill(value: boolean) }", "type Port = { get quill(): boolean }"], null],
  "A name from code, or a later assignment": [["port.saveQuill = () => 1", "({ [saveQuill]: () => 1 })"], null],
};
const TYPES: Rows = {
  "The type of a property in a type or an interface": [['type Field = { kind: "quill-connect" }', 'interface Field { readonly kind?: "quill-connect" }', 'type Field = { kind: ("quill-connect") } | { kind: "local" }', "type Field = { kind: `quill-connect` }"], type("kind")],
  "The type of a property of a class": [['class Field { kind: "quill-connect" }', 'class Field { private readonly kind: "quill-connect" = value }'], type("kind")],
  "The type of a parameter": [['function open(kind: "quill-connect") {}', 'const open = (kind?: "quill-connect") => 1', 'type Open = (kind: "quill-connect") => void'], type("kind")],
  "The type of a variable": [['let kind: "quill-connect"', 'function run() { const kind: "quill-connect" = read(); }'], type("kind")],
  "A type with a name": [['type Kind = "quill-connect"'], type("Kind")],
  "A longer word": [['type Kind = "quilling"'], null],
  "A text with whitespace or a web link": [['type Kind = "Use quill"', 'type Kind = "https://quill.example"'], null],
  "A member of a union": [['type Kind = "quill-connect" | "local"', 'type Field = { kind: "quill-connect" | null }'], null],
  "The name of the declaration only": [['type Quill = "local"', 'let quill: "local"'], null],
  "A string in a list, a type argument, an index or a result type": [['type Kinds = ["quill-connect"]', 'type Kinds = "quill-connect"[]', 'type Part = Pick<Port, "quill-connect">', 'type Part = Port["quill-connect"]', 'function kind(): "quill-connect" { return read(); }'], null],
  "A template with a substitution": [["type Kind = `quill-${string}`"], null],
};
describe("vendor names in attributes, in functions of properties and in single string types", () => {
  const TABLES: [string, Rows][] = [[ATTRIBUTE, ATTRIBUTES], [FUNCTION, FUNCTIONS], [TYPE, TYPES]];

  it.each(TABLES)("has one entry here for each row of the border document's table of %s, with the row's example", (rule, expected) => {
    const doc = readFileSync(path.join(ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const section = doc.split(`### \`${rule}\``)[1]?.split("\n### ")[0] ?? "";
    const rows = section.split("\n").filter((line) => line.startsWith("| ")).slice(2).map((row) => row.split(" | "));
    expect(rows.map((row) => row[0].slice(2))).toEqual(Object.keys(expected));
    for (const row of rows) {
      const [texts, detail] = expected[row[0].slice(2)];
      const example = row[1].replace(/^`+|`+\s*$/g, "").trim().replaceAll("\\|", "|");
      const text = texts.find((t) => t.replaceAll("`", "") === example.replaceAll("`", ""));
      expect(text, row[1]).toBeDefined();
      expect(row.at(-1) === "finding |", row[1]).toBe(detail !== null);
    }
  });

  it.each(TABLES.flatMap(([rule, rows]) => Object.entries(rows).map(([row, entry]) => ({ rule, row, entry }))))("$rule: $row", ({ rule, entry: [texts, detail] }) => {
    for (const text of texts) {
      expect(details(text).filter((d) => d.startsWith(rule)), text).toEqual(detail === null ? [] : [detail]);
      expect(details(text.replaceAll("quill", "local").replaceAll("Quill", "Local")), text).toEqual([]);
    }
  });

  it("reads a private name of a class", () => {
    expect(details("class Port { #saveQuill = () => 1; #quill() {} }")).toEqual([property(), property("quill")]);
  });

  it("names each place once in a file, at its first line", () => {
    const text = ["const a = <Connect quillReady />;", "const b = <Connect quillReady />;", "const c = { saveQuill() {} };", "const d = { saveQuill() {} };", 'let kind: "quill-connect"; function open(kind: "quill-connect", at: "quill-connect") {}'].join("\n");
    expect(scan(text).findings.map((f) => [f.line, `${f.rule}: ${f.detail}`])).toEqual([[1, attribute()], [3, property()], [5, type("kind")], [5, type("at")]]);
  });

  it("uses the names a provider and a connection key declare", () => {
    expect(details('const a = { ink() {} }; const b = <Connect nib />; type Kind = "ink";')).toEqual([
      `${FUNCTION}: function property ink carries ink`, `${ATTRIBUTE}: attribute name nib of Connect carries nib`, `${TYPE}: single string type ink of Kind carries ink`,
    ]);
  });

  it.each([
    ["src/app/run/page.tsx", 3], ["packages/sample/src/run.tsx", 3], ["src/lib/run.test.tsx", 0], ["src/lib/generated/run.tsx", 0], ["packages/sample/scripts/run.tsx", 0],
  ])("reads the file %s: %i", (file, count) => {
    expect(details('const a = <Connect quillReady />; const b = { saveQuill() {} }; type Kind = "quill-connect";', file)).toHaveLength(count);
  });

  it.each([
    [ATTRIBUTE, "<Connect quillReady />", "<Connect quillDone />", attribute()],
    [FUNCTION, "({ saveQuill() {} })", "({ openQuill() {} })", property()],
    [TYPE, 'type Kind = "quill-connect"', 'type Kind = "quill-open"', type("Kind")],
  ])("%s accepts a recorded place, refuses another one and marks the removed one stale", (rule, text, other, place) => {
    const entries = [{ rule, key: `${FILE}::${place.slice(rule.length + 2)}`, reason: "A place recorded in the fixture." }];
    expect(scan(text, { entries })).toMatchObject({ violations: [], stale: [] });
    const next = scan(other, { entries });
    expect(next.violations).toHaveLength(1);
    expect(next.stale).toEqual([`${rule}::${entries[0].key}`]);
  });
});
