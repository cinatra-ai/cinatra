// cinatra#7326. The rule runs through the gate, so the tests also check which files and names it receives.
import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string };
type Entry = { rule: string; key: string; reason: string };
type Ledger = { rules: string[]; entries: Entry[] };
type Gate = {
  KNOWN_RULES: Set<string>;
  baselineGrowth: (base: Ledger, head: Ledger) => string[];
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[]; violations: Finding[]; stale: string[] };
};

const ROOT = path.join(__dirname, "..", "..", "..", "..");
const gate = (await import(pathToFileURL(path.join(ROOT, "scripts/ci/core-extension-border-gate.mjs")).href)) as unknown as Gate;
const RULE = "vendor-name-in-call-list";
const FILE = "src/lib/run.tsx";

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), `the gate has the rule ${RULE}`).toBe(true);
});

/** A tree that pins the made-up connector `quill` and declares the made-up provider `ink` and key `nib`. */
function scan(text: string, { file = FILE, entries = [] as Entry[] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "border-call-list-"));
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
    const of = (rule: string) => result.findings.filter((f) => f.rule === rule);
    return {
      findings: of(RULE),
      objects: of("vendor-name-in-call-object").map((f) => f.detail),
      permitted: of("vendor-name-in-permitted-value").map((f) => f.detail),
      violations: result.violations.filter((f) => f.rule === RULE).map((f) => f.detail),
      stale: result.stale,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const details = (text: string, file = FILE) => scan(text, { file }).findings.map((f) => f.detail);
const place = (value: string, called = "connect", name = "quill") => `list value ${value} of ${called} carries ${name}`;

describe("vendor names in a list that core hands to a call", () => {
  // One entry for each row of the border document's table: the texts, and the finding or null.
  const ROWS: Record<string, [texts: string[], detail: string | null]> = {
    "A value of the list": [['connect(["quill"])', 'connect(["local", "quill"])', 'connect([, "quill"])', 'connect<Kind>(["quill"])', "connect(['quill'])", 'connect(["\\u0071uill"])'], place("quill")],
    "The list in any position of the arguments, at any depth of the file": [
      ['connect(1, ["quill"])', 'connect(["local"], ["quill"])', 'export async function run() { return await connect(["quill"]); }', 'const run = () => pick(connect(["quill"]))', 'const view = <Run onClick={() => connect(["quill"])} />'],
      place("quill"),
    ],
    "A call of a member, also in a chain": [
      ['port?.connect?.(["quill"])', 'port.connect(["quill"])', 'a.b().connect(["quill"])', 'require("./parts").connect(["quill"])', 'z.array(z.string()).connect(["quill"])', 'port["connect"](["quill"])'],
      place("quill"),
    ],
    "A list handed to `new`": [['new connect(["quill"])', 'throw new connect("local", ["quill"])'], place("quill")],
    "A list in a list": [['connect([["quill", 1]])', 'connect([[["quill"]]])'], place("quill")],
    "A list in an object": [
      ['connect({ providers: ["quill"] })', 'connect({ "provider-ids": ["quill"] })', 'connect({ [key]: ["quill"] })', 'connect({ from: { providers: ["quill"] } })', 'connect({ rows: [{ providers: ["quill"] }] })'],
      place("quill"),
    ],
    "An object in a list": [['connect([{ provider: "quill" }])', 'connect({ rows: [{ provider: "quill" }] })', 'connect([{ from: { provider: "quill" } }])', 'connect([[{ provider: "quill" }]])'], place("quill")],
    "A template without a substitution": [["connect([`quill`])"], place("quill")],
    "The name as whole word parts, in any writing": [['connect(["quill-not-ready"])'], place("quill-not-ready")],
    "A longer word that only holds the letters": [['connect(["quilling"])', 'connect(["tranquill"])'], null],
    "A text with whitespace or a web link": [['connect(["Use quill"])', 'connect(["https://quill.example"])', 'connect(["//cdn.quill.example/x.js"])'], null],
    "The name of a property, or a name in place of the string": [['connect([{ quill: 1 }, quill])', 'connect([{ "quill": "local" }])', "connect([{ quill }])", "connect([quill.name])"], null],
    "A list that is not written in the call": [['const a = ["quill"]; connect(a)', 'const a = [["quill"]];', 'for (const kind of ["quill"]) connect(kind);'], null],
    "A list that is itself asked": [['["quill"].includes(kind)', 'connect(["quill"].length)', 'connect(["quill"][0])'], null],
    "A string in a function inside the list": [['connect([() => "quill"])', 'connect([() => ["quill"]])', 'connect([{ run() { return "quill"; } }])', 'connect({ rows: [(kind = "quill") => kind] })'], null],
    "A value of an object outside every list": [['connect("local", "quill")', 'connect("local", { provider: "quill" })', 'connect({ provider: "quill" })', 'connect({ rows: ["local"], provider: "quill" })'], null],
    "An attribute of a component": [['<Connect providers={["quill"]} />', 'const view = <Connect rows={[{ provider: "quill" }]} />'], null],
    "A spread, a condition, a joined string or a template with a substitution in the list": [
      ['connect([on ? "quill" : ""])', 'connect([...["quill"]])', 'connect(["quill" + next])', "connect([`quill-${next}`])", 'connect([given ?? "quill"])', 'connect([on && "quill"])'],
      null,
    ],
    "A list behind a spread, a condition, a fallback or a method": [['connect(["quill"].filter(Boolean))', 'connect(on ? ["quill"] : [])', 'connect(...["quill"])', 'connect(given ?? ["quill"])', 'connect({ ...{ providers: ["quill"] } })'], null],
  };

  it("has one entry here for each row of the border document's table, with the row's example", () => {
    const doc = readFileSync(path.join(ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const section = doc.split(`### \`${RULE}\``)[1]?.split("\n### ")[0] ?? "";
    const rows = section.split("\n").filter((line) => line.startsWith("| ")).slice(2).map((row) => row.split(" | "));
    expect(rows.map((row) => row[0].slice(2))).toEqual(Object.keys(ROWS));
    expect(rows.map((row) => row.at(-1) === "finding |")).toEqual(Object.values(ROWS).map(([, detail]) => detail !== null));
    for (const row of rows) expect(ROWS[row[0].slice(2)][0], row[1]).toContain(row[1].replace(/^`+|`+$/g, ""));
  });

  it.each(Object.entries(ROWS))("%s", (_row, [texts, detail]) => {
    for (const text of texts) {
      expect(details(text), text).toEqual(detail === null ? [] : [detail]);
      expect(details(text.replaceAll("quill", "local").replaceAll("\\u0071uill", "local")), text).toEqual([]);
    }
  });

  // Every part that the rule looks at, in every wrapper that changes nothing at run time. A `.ts` file,
  // because an angle bracket assertion is no TSX.
  it.each<[string, (code: string) => string]>([
    ["parentheses", (code) => `(${code})`], ["as", (code) => `(${code} as Any)`], ["satisfies", (code) => `(${code} satisfies Any)`],
    ["a non-null mark", (code) => `(${code})!`], ["an angle bracket assertion", (code) => `(<Any>${code})`],
  ])("reads through %s", (_wrapper, wrap) => {
    for (const text of [
      `connect([${wrap('"quill"')}])`, `connect(${wrap('["quill"]')})`, `connect([${wrap('["quill"]')}])`, `connect(${wrap('{ providers: ["quill"] }')})`,
      `connect([${wrap('{ provider: "quill" }')}])`, `${wrap("connect")}(["quill"])`, `${wrap("port.connect")}(["quill"])`,
    ]) expect(details(text, "src/lib/run.ts"), text).toEqual([place("quill")]);
  });

  it("reads a call inside the list as a call of its own", () => {
    expect(details('connect([pick(["quill"])])')).toEqual([place("quill", "pick")]);
    expect(details('connect(new Set(["quill"]))')).toEqual([place("quill", "Set")]);
    expect(scan('connect([pick({ provider: "quill" })])')).toMatchObject({ findings: [], objects: ["object value quill of pick carries quill"] });
  });

  it("shares no value with the object rule: a value in a list is read here, every other one there", () => {
    const both = scan('connect({ provider: "quill", rows: [{ provider: "quill-next" }] })');
    expect(both.objects).toEqual(["object value quill of connect carries quill"]);
    expect(both.findings.map((f) => f.detail)).toEqual([place("quill-next")]);
  });

  it("takes nothing from the rule of permitted values", () => {
    expect(scan('const KINDS = new Set(["quill"]);')).toMatchObject({ findings: [{ detail: place("quill", "Set") }], permitted: ["list KINDS value quill carries quill"] });
    expect(scan('const kind = z.enum(["quill"]);')).toMatchObject({ findings: [{ detail: place("quill", "enum") }], permitted: ["schema value quill carries quill"] });
  });

  it("names each value once per called name, at its first line, and leaves out control characters", () => {
    const text = 'connect([\n  connect(["quill"]),\n  "quill",\n]);\nconnect(["quill"]);\nstop(["quill"]);\n(() => 1)(["quill-a\\0"]);\nhandlers["grant"](["quill"]);';
    expect(scan(text).findings.map((f) => [f.line, f.detail])).toEqual([
      [2, place("quill")], [6, place("quill", "stop")], [7, place("quill-a", "a call")], [8, place("quill", "grant")],
    ]);
  });

  it("uses the names a provider and a connection key declare", () => {
    expect(details('connect(["ink", "nib"])')).toEqual([place("ink", "connect", "ink"), place("nib", "connect", "nib")]);
  });

  it.each([
    ["src/lib/run.ts", 1], ["src/app/run/page.tsx", 1], ["packages/sample/src/run.mjs", 1],
    ["src/lib/run.test.ts", 0], ["src/lib/__tests__/run.ts", 0], ["src/lib/generated/run.ts", 0], ["packages/sample/scripts/run.ts", 0],
  ])("reads the file %s: %i", (file, count) => {
    expect(details('connect(["quill"])', file)).toHaveLength(count);
  });

  it("accepts a recorded place, refuses a new one beside it, and marks a removed one stale", () => {
    const entries = [{ rule: RULE, key: `${FILE}::${place("quill")}`, reason: "A place recorded in the fixture." }];
    const kept = scan('connect(["quill", "quill-next"])', { entries });
    expect(kept.violations).toEqual([place("quill-next")]);
    expect(kept.stale).toEqual([]);
    expect(scan('connect(["local"])', { entries }).stale).toEqual([`${RULE}::${entries[0].key}`]);
  });

  it("seeds a place of a declared outside system with the rule of its position, and only then", () => {
    const SYSTEM = "vendor-outside-system-name-in-core";
    const row = (end: string) => ({ rule: SYSTEM, key: `${FILE}::list value plume of connect carries plume${end}`, reason: "A place recorded in the fixture." });
    const known = [...gate.KNOWN_RULES];
    const growth = (missing: string[], entry: Entry) =>
      gate.baselineGrowth({ rules: known.filter((rule) => !missing.includes(rule)), entries: [] }, { rules: known, entries: [entry] });
    const refused = (entry: Entry) => [`new entry: ${SYSTEM}::${entry.key}`];
    expect(growth([RULE], row(` [${RULE}]`))).toEqual([]);
    // The rule of the position is in the record's base already, is another one, is unknown, or is not named.
    expect(growth([], row(` [${RULE}]`))).toEqual(refused(row(` [${RULE}]`)));
    for (const end of [" [vendor-name-in-call-object]", " [no-such-rule]", ""]) expect(growth([RULE], row(end)), end).toEqual(refused(row(end)));
    // The bracket counts for the outside system rule only.
    const other = { ...row(` [${RULE}]`), rule: "vendor-name-in-call-object" };
    expect(growth([RULE], other)).toEqual([`new entry: ${other.rule}::${other.key}`]);
  });
});
