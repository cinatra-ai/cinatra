// cinatra#7326. The rule runs through the gate, so the tests also check which files and names it receives.
import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

type Finding = { rule: string; file: string; line: number; detail: string };
type Entry = { rule: string; key: string; reason: string };
type Gate = {
  KNOWN_RULES: Set<string>;
  FLOOR_FILE: string;
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[]; violations: Finding[]; stale: string[] };
};

const ROOT = path.join(__dirname, "..", "..", "..", "..");
const gate = (await import(pathToFileURL(path.join(ROOT, "scripts/ci/core-extension-border-gate.mjs")).href)) as unknown as Gate;
const RULE = "vendor-name-in-call-object";
const FILE = "src/lib/run.tsx";

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), `the gate has the rule ${RULE}`).toBe(true);
});

/** A tree that pins the made-up connector `quill` and declares the made-up provider `ink` and key `nib`. */
function scan(text: string, { file = FILE, entries = [] as Entry[] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "border-call-object-"));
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
      arguments: of("vendor-name-in-call-argument").map((f) => f.detail),
      violations: result.violations.filter((f) => f.rule === RULE).map((f) => f.detail),
      stale: result.stale,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const details = (text: string, file = FILE) => scan(text, { file }).findings.map((f) => f.detail);
const place = (value: string, called = "connect", name = "quill") => `object value ${value} of ${called} carries ${name}`;

describe("vendor names in an object that core hands to a call", () => {
  // One entry for each row of the border document's table: the texts, and the finding or null.
  const ROWS: Record<string, [texts: string[], detail: string | null]> = {
    "A property value of the object": [
      ['connect({ provider: "quill" })', 'connect({ local: 1, "provider-id": "quill" })', 'connect({ [key]: "quill" })', 'connect<Kind>({ provider: "quill" })'],
      place("quill"),
    ],
    "The object in any position of the arguments, at any depth of the file": [
      [
        'connect(1, { provider: "quill" })', 'connect({ local: 1 }, { provider: "quill" })', 'export async function run() { return await connect({ provider: "quill" }); }',
        'const run = () => pick(connect({ provider: "quill" }))', 'const view = <Run onClick={() => connect({ provider: "quill" })} />',
      ],
      place("quill"),
    ],
    "A call of a member, also in a chain": [
      ['port?.connect?.({ provider: "quill" })', 'port.connect({ provider: "quill" })', 'a.b().connect({ provider: "quill" })', 'require("./parts").connect({ provider: "quill" })', 'z.object({}).connect({ provider: "quill" })', 'port["connect"]({ provider: "quill" })', 'port?.[`connect`]?.({ provider: "quill" })'],
      place("quill"),
    ],
    "An object handed to `new`": [['new connect({ provider: "quill" })', 'throw new connect("local", { provider: "quill" })'], place("quill")],
    "An object inside the object": [
      ['connect({ from: { provider: "quill" } })', 'connect({ from: { at: { provider: "quill" } } })', 'connect({ from: ({ provider: "quill" } as const) })'],
      place("quill"),
    ],
    "A template without a substitution": [["connect({ provider: `quill` })"], place("quill")],
    "The name as whole word parts, in any writing": [['connect({ code: "quill-not-ready" })'], place("quill-not-ready")],
    "A longer word that only holds the letters": [['connect({ provider: "quilling" })', 'connect({ provider: "tranquill" })'], null],
    "A text with whitespace or a web link": [
      ['connect({ title: "Use quill" })', 'connect({ address: "https://quill.example" })', 'connect({ address: "//cdn.quill.example/x.js" })'],
      null,
    ],
    "The name of a property": [['connect({ quill: 1 })', 'connect({ "quill": "local" })', "connect({ quill })", "connect({ provider: quill })"], null],
    "An object that is not written in the call": [['const a = { provider: "quill" }; connect(a)', 'const a = { from: { provider: "quill" } };', 'connect(({ provider: "quill" }).provider)'], null],
    "A string in a function inside the object": [
      ['connect({ run() { return "quill"; } })', 'connect({ run: () => "quill" })', 'connect({ run: () => ({ provider: "quill" }) })', 'connect({ get kind() { return "quill"; } })', 'connect({ run: (kind = "quill") => kind })'],
      null,
    ],
    "A string in a list, also in a list inside the object": [['connect({ providers: ["quill"] })', 'connect(["quill"])'], null],
    "An object in a list": [['connect([{ provider: "quill" }])', 'connect({ rows: [{ provider: "quill" }] })'], null],
    "An attribute of a component": [['<Connect provider="quill" />', 'const view = <Connect at={{ provider: "quill" }} />'], null],
    "A spread, a condition, a joined string or a template with a substitution as the value": [
      ['connect({ provider: on ? "quill" : "" })', 'connect({ ...{ provider: "quill" } })', 'connect({ provider: "quill" + next })', "connect({ provider: `quill-${next}` })", 'connect({ provider: given ?? "quill" })'],
      null,
    ],
  };

  it("has one entry here for each row of the border document's table, with the row's example", () => {
    const doc = readFileSync(path.join(ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const section = doc.split(`### \`${RULE}\``)[1].split("\nThe called name comes from ")[0];
    const rows = section.split("\n").filter((line) => line.startsWith("| ")).slice(2).map((row) => row.split(" | "));
    expect(rows.map((row) => row[0].slice(2))).toEqual(Object.keys(ROWS));
    expect(rows.map((row) => row.at(-1) === "finding |")).toEqual(Object.values(ROWS).map(([, detail]) => detail !== null));
    for (const row of rows) expect(ROWS[row[0].slice(2)][0], row[1]).toContain(row[1].replace(/^`+|`+$/g, ""));
  });

  it.each(Object.entries(ROWS))("%s", (_row, [texts, detail]) => {
    for (const text of texts) {
      expect(details(text), text).toEqual(detail === null ? [] : [detail]);
      expect(details(text.replaceAll("quill", "local")), text).toEqual([]);
    }
  });

  // Every part that the rule looks at, in every wrapper that changes nothing at run time. A `.ts` file,
  // because an angle bracket assertion is no TSX.
  it.each<[string, (code: string) => string]>([
    ["parentheses", (code) => `(${code})`], ["as", (code) => `(${code} as Any)`], ["satisfies", (code) => `(${code} satisfies Any)`],
    ["a non-null mark", (code) => `(${code})!`], ["an angle bracket assertion", (code) => `(<Any>${code})`],
  ])("reads through %s", (_wrapper, wrap) => {
    for (const text of [
      `connect({ provider: ${wrap('"quill"')} })`, `connect(${wrap('{ provider: "quill" }')})`, `connect({ from: ${wrap('{ provider: "quill" }')} })`,
      `${wrap("connect")}({ provider: "quill" })`, `${wrap("port.connect")}({ provider: "quill" })`,
    ]) expect(details(text, "src/lib/run.ts"), text).toEqual([place("quill")]);
  });

  it("reads a call inside the object as a call of its own", () => {
    expect(details('connect({ from: pick({ provider: "quill" }) })')).toEqual([place("quill", "pick")]);
    expect(details('connect({ run: () => pick({ provider: "quill" }) })')).toEqual([place("quill", "pick")]);
  });

  it("leaves a string that is itself the argument to the argument rule, and takes nothing from it", () => {
    const both = scan('connect("quill", { provider: "quill-next" })');
    expect(both.arguments).toEqual(["argument quill of connect carries quill"]);
    expect(both.findings.map((f) => f.detail)).toEqual([place("quill-next")]);
  });

  it("names each value once per called name, at its first line, and leaves out control characters", () => {
    const text = 'connect({\n  provider: "quill",\n  source: "quill",\n});\nconnect({ provider: "quill" });\nstop({ provider: "quill" });\n(() => 1)({ mark: "quill-a\\0" });';
    expect(scan(text).findings.map((f) => [f.line, f.detail])).toEqual([
      [2, place("quill")], [6, place("quill", "stop")], [7, place("quill-a", "a call")],
    ]);
  });

  // The border document's table of called names: a kind of the parser, what is written, and the name.
  const CALLED: [kind: string, written: string, name: string][] = [
    ["Identifier", "connect", "connect"],
    ["PropertyAccessExpression", "port?.connect", "connect"],
    ["ElementAccessExpression", 'handlers["grant"]', "grant"],
    ["ElementAccessExpression", "handlers[0]", "0"],
    ["ElementAccessExpression", "handlers[key]", "[key]"],
    ["ParenthesizedExpression", "(connect)", "connect"],
    ["AsExpression", "(connect as Run)", "connect"],
    ["SatisfiesExpression", "(connect satisfies Run)", "connect"],
    ["TypeAssertionExpression", "(<Run>connect)", "connect"],
    ["NonNullExpression", "connect!", "connect"],
    ["CallExpression", "load(kind)", "load(kind)"],
    ["NewExpression", "(new Loader(kind))", "new Loader(kind)"],
    ["AwaitExpression", "(await load())", "await load()"],
    ["YieldExpression", "(yield load)", "yield load"],
    ["BinaryExpression", "(deps.load ?? load)", "deps.load ?? load"],
    ["ConditionalExpression", "(strict ? load : save)", "strict ? load : save"],
    ["ExpressionWithTypeArguments", "(load<Kind>)", "load<Kind>"],
    ["TaggedTemplateExpression", "load`kind`", "load`kind`"],
    ["SuperKeyword", "super", "super"],
    ["ImportKeyword", "import", "import"],
    ["ThisKeyword", "this", "this"],
    ["MetaProperty", "import.meta", "import.meta"],
    ["DeleteExpression", "(delete port.load)", "delete port.load"],
    ["TypeOfExpression", "(typeof load)", "typeof load"],
    ["VoidExpression", "(void load)", "void load"],
    ["PrefixUnaryExpression", "(!load)", "!load"],
    ["PostfixUnaryExpression", "(count++)", "count++"],
    ["ArrayLiteralExpression", "[load]", "[load]"],
    ["ObjectLiteralExpression", "({ load })", "{ load }"],
    ["TemplateExpression", "`load${kind}`", "`load${kind}`"],
    ["NoSubstitutionTemplateLiteral", "`load`", "`load`"],
    ["StringLiteral", '"load"', '"load"'],
    ["NumericLiteral", "1", "1"],
    ["BigIntLiteral", "1n", "1n"],
    ["RegularExpressionLiteral", "/load/", "/load/"],
    ["TrueKeyword", "true", "true"],
    ["FalseKeyword", "false", "false"],
    ["NullKeyword", "null", "null"],
    ["JsxElement", "(<Load></Load>)", "<Load></Load>"],
    ["JsxSelfClosingElement", "(<Load />)", "<Load />"],
    ["JsxFragment", "(<></>)", "<></>"],
    ["ArrowFunction", "(() => load())", "a call"],
    ["FunctionExpression", "(function () { load(); })", "a call"],
    ["ClassExpression", "(class {})", "a call"],
  ];
  // The kinds that no call can have in front of its arguments.
  const NEVER = ["PrivateIdentifier", "SpreadElement", "OmittedExpression", "CommaListExpression", "MissingDeclaration", "PartiallyEmittedExpression"];
  // An angle bracket assertion is no TSX, and an element is only TSX. `await` and `yield` need their function.
  const fileFor = (written: string) => (written.includes("<Run>") ? "src/lib/run.ts" : FILE);
  const inside = (code: string) => `async function* run() { ${code} }`;
  const handed = (written: string) => inside(`${written}({ provider: "quill" });`);

  it("has the document's table of called names, word for word", () => {
    const doc = readFileSync(path.join(ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const table = doc.split("| Kind of the parser |")[1].split("\n\n")[0].split("\n").slice(2);
    const code = (text: string) => (text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``);
    expect(table).toEqual([
      ...CALLED.map(([kind, written, name]) => `| ${kind} | ${code(written)} | ${code(name)} |`),
      ...NEVER.map((kind) => `| ${kind} | never | none |`),
    ]);
  });

  it("decides every kind of expression that the parser has", () => {
    const kinds = new Set(Object.values(ts.SyntaxKind).filter((kind) => typeof kind === "number"));
    const expressions = [...kinds].filter((kind) => ts.isExpression({ kind, expression: { kind: ts.SyntaxKind.Identifier } } as unknown as ts.Node));
    const decided = [...CALLED.map(([kind]) => kind), ...NEVER].map((kind) => ts.SyntaxKind[kind as keyof typeof ts.SyntaxKind]);
    expect([...new Set(decided)].sort((a, b) => a - b)).toEqual(expressions.sort((a, b) => a - b));
  });

  it.each(CALLED)("names a called %s, written %s, %s", (kind, written, name) => {
    const file = fileFor(written);
    const source = ts.createSourceFile(file, handed(written), ts.ScriptTarget.Latest, true);
    const statement = (source.statements[0] as ts.FunctionDeclaration).body!.statements[0] as ts.ExpressionStatement;
    const callee = (statement.expression as ts.CallExpression).expression;
    const inner = ts.isParenthesizedExpression(callee) && kind !== "ParenthesizedExpression" ? callee.expression : callee;
    expect(inner.kind).toBe(ts.SyntaxKind[kind as keyof typeof ts.SyntaxKind]);
    expect(details(handed(written), file)).toEqual([place("quill", name)]);
  });

  it.each([
    ['handlers["grant"]', 'handlers["revoke"]', "revoke"], ["handlers[0]", "handlers[1]", "1"], ["handlers[key]", "handlers[other]", "[other]"], ["handlers[0]", "handlers[key]", "[key]"],
    ["(await loadReader())", "(await loadWriter())", "await loadWriter()"], ['load("a")', 'load("b")', 'load("b")'], ["load(kind)", "load", "load"],
    ["(deps.load ?? load)", "(deps.save ?? load)", "deps.save ?? load"], ["(deps.load ?? load)", "(deps.load || load)", "deps.load || load"], ["(strict ? load : save)", "(strict ? save : load)", "strict ? save : load"],
    ["load`a`", "load`b`", "load`b`"], ["(() => 1)", "super", "super"],
  ])("a record of %s does not admit %s", (first, second, other) => {
    const [found] = scan(handed(first)).findings;
    const entries = [{ rule: RULE, key: `${FILE}::${found.detail}`, reason: "A place recorded in the fixture." }];
    expect(scan(handed(first), { entries })).toMatchObject({ violations: [], stale: [] });
    expect(scan(handed(first) + handed(second), { entries })).toMatchObject({ violations: [place("quill", other)], stale: [] });
  });

  it("leaves comments and line breaks out of a written name", () => {
    const text = "(\n  deps.load /* the port */ ??\n    // or our own\n    load\n)";
    expect(details(handed(text))).toEqual([place("quill", "deps.load ?? load")]);
    // The parser keeps a `/** */` comment as a node of its own.
    expect(details(handed("(load ?? /** ours */ (save))"))).toEqual([place("quill", "load ?? (save)")]);
    expect(details(handed("load(/** none */ (x) => x)"))).toEqual([place("quill", "load( (x) => x)")]);
  });

  it("points to the first of two equal places when it stands in a call inside the object", () => {
    const text = 'connect({\n  from: connect({ provider: "quill" }),\n  provider: "quill",\n});';
    expect(scan(text).findings.map((f) => [f.line, f.detail])).toEqual([[2, place("quill")]]);
  });

  it("uses the names a provider and a connection key declare", () => {
    expect(details('connect({ provider: "ink", key: "nib" })')).toEqual([place("ink", "connect", "ink"), place("nib", "connect", "nib")]);
  });

  it.each([
    ["src/lib/run.ts", 1], ["src/app/run/page.tsx", 1], ["packages/sample/src/run.mjs", 1],
    ["src/lib/run.test.ts", 0], ["src/lib/__tests__/run.ts", 0], ["src/lib/generated/run.ts", 0], ["packages/sample/scripts/run.ts", 0],
  ])("reads the file %s: %i", (file, count) => {
    expect(details('connect({ provider: "quill" })', file)).toHaveLength(count);
  });

  it("accepts a recorded place, refuses a new one beside it, and marks a removed one stale", () => {
    const entries = [{ rule: RULE, key: `${FILE}::${place("quill")}`, reason: "A place recorded in the fixture." }];
    const kept = scan('connect({ provider: "quill", source: "quill-next" })', { entries });
    expect(kept.violations).toEqual([place("quill-next")]);
    expect(kept.stale).toEqual([]);
    expect(scan('connect({ provider: "local" })', { entries }).stale).toEqual([`${RULE}::${entries[0].key}`]);
  });

  it("names for each recorded place the issue that removes it, except the origin of an imported agent", () => {
    const { entries } = JSON.parse(readFileSync(path.join(ROOT, gate.FLOOR_FILE), "utf8")) as { entries: Entry[] };
    const recorded = entries.filter((entry) => entry.rule === RULE);
    for (const entry of recorded) {
      const origin = /^packages\/agents\/src\/mcp\/[a-z-]+\.ts::object value github of updateAgentTemplateOrigin /.test(entry.key);
      expect(entry.reason, entry.key).toMatch(origin ? /It stays in core: / : / cinatra#\d+ removes it\.$/);
    }
  });
});
