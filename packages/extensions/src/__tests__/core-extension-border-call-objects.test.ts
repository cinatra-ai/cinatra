// cinatra#7326. The rule runs through the gate, so the tests also check which files and names it receives.
import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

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
    const section = doc.split(`### \`${RULE}\``)[1].split("\n### ")[0];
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

  // The forms of a called name that the product hands objects to, and one other call of the same form.
  it.each([
    ["a member in brackets", 'handlers["grant"]', "grant", 'handlers["revoke"]', "revoke"],
    ["a member with a fallback", "(deps.load ?? loadPinned)", "load or loadPinned", "(deps.save ?? savePinned)", "save or savePinned"],
    ["a member with a fallback behind ||", "(deps.load || loadPinned)", "load or loadPinned", "(deps.load || loadOther)", "load or loadOther"],
    ["a condition", "(strict ? logStrict : log)", "logStrict or log", "(strict ? saveStrict : save)", "saveStrict or save"],
    ["the result of a call", "createRule(kind)", "createRule()", "createList(kind)", "createList()"],
  ])("keeps two calls of %s apart: a record of the first does not admit the second", (_form, first, name, second, other) => {
    const [one, two] = [first, second].map((called) => `${called}({ provider: "quill" });`);
    const entries = [{ rule: RULE, key: `${FILE}::${place("quill", name)}`, reason: "A place recorded in the fixture." }];
    expect(scan(one, { entries })).toMatchObject({ violations: [], stale: [] });
    expect(scan(one + two, { entries })).toMatchObject({ violations: [place("quill", other)], stale: [] });
  });

  it("names a call `a call` when its name is not written", () => {
    expect(details('handlers[key]({ provider: "quill" }); (() => 1)({ provider: "quill-next" })')).toEqual([place("quill", "a call"), place("quill-next", "a call")]);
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
