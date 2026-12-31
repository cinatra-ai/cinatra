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
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[]; violations: Finding[]; stale: string[] };
};

const ROOT = path.join(__dirname, "..", "..", "..", "..");
const gate = (await import(pathToFileURL(path.join(ROOT, "scripts/ci/core-extension-border-gate.mjs")).href)) as unknown as Gate;
const RULE = "vendor-name-in-jsx-attribute";
const FILE = "src/lib/run.tsx";

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), `the gate has the rule ${RULE}`).toBe(true);
});

/** A tree that pins the made-up connector `quill` and declares the made-up provider `ink` and key `nib`. */
function scan(text: string, { file = FILE, entries = [] as Entry[] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "border-jsx-attribute-"));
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
      findings: result.findings.filter((f) => f.rule === RULE),
      calls: result.findings.filter((f) => f.rule.startsWith("vendor-name-in-call-")).map((f) => f.detail),
      violations: result.violations.filter((f) => f.rule === RULE).map((f) => f.detail),
      stale: result.stale,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const details = (text: string, file = FILE) => scan(text, { file }).findings.map((f) => f.detail);
const place = (value: string, attribute = "provider", component = "Connect", name = "quill") =>
  `attribute ${attribute} value ${value} of ${component} carries ${name}`;

describe("vendor names in an attribute that core gives to a component", () => {
  // One entry for each row of the border document's table: the texts, and the finding or null.
  const ROWS: Record<string, [texts: string[], detail: string | null]> = {
    "The value of an attribute": [['<Connect provider="quill" />', "<Connect provider='quill' />", '<Connect local id="a" provider = "quill" />', '<Connect<Kind> provider="quill" />'], place("quill")],
    "The value in braces, also as a template without a substitution": [['<Connect provider={"quill"} />', "<Connect provider={`quill`} />", '<Connect provider={/* a */ "\\u0071uill"} />'], place("quill")],
    "A component with content, or at any depth of the file": [
      [
        '<Connect provider="quill">Local</Connect>', '<p><Connect provider="quill" /></p>', '<><Connect provider="quill" /></>', '<p>{on && <Connect provider="quill" />}</p>',
        'export function View() { return rows.map(() => <Connect provider="quill" />); }', '<Card icon={<Connect provider="quill" />} />', 'show(<Connect provider="quill" />)',
      ],
      place("quill"),
    ],
    "A component that is a member": [['<ui.Connect provider="quill" />', '<ui.parts.Connect provider="quill"></ui.parts.Connect>'], place("quill")],
    "A property value of an object": [
      ['<Connect provider={{ from: "quill" }} />', '<Connect provider={{ at: { "from-id": "quill" } }} />', '<Connect provider={{ [key]: "quill" }} />', '<Connect provider={{ rows: [{ from: "quill" }] }} />'],
      place("quill"),
    ],
    "A value of a list": [['<Connect provider={["quill"]} />', '<Connect provider={["local", ["quill"]]} />', '<Connect provider={[{ from: "quill" }]} />', '<Connect provider={{ rows: ["quill"] }} />'], place("quill")],
    "The name as whole word parts, in any writing": [['<Connect provider="quill-not-ready" />'], place("quill-not-ready")],
    "The name beside any other character, as in an address or a reference": [['<Connect provider="/run?kind=quill" />', '<Connect provider={["/run?kind=quill"]} />'], place("/run?kind=quill")],
    "A longer word that only holds the letters": [['<Connect provider="quilling" />', '<Connect provider={["tranquill"]} />'], null],
    "A text with whitespace or a web link": [['<Connect provider="Use quill" />', '<Connect provider="https://quill.example" />', '<Connect provider={{ from: "//cdn.quill.example/x.js" }} />'], null],
    "A name in place of the string, or the name of a property": [['<Connect provider={quill} />', "<Connect provider={quill.name} />", "<Connect provider={{ quill: 1 }} />", "<Connect provider={{ quill }} />", "<Connect provider={/quill/} />"], null],
    "A string in a function": [['<Connect provider={() => "quill"} />', '<Connect provider={{ run() { return "quill"; } }} />', '<Connect provider={[(kind = "quill") => kind]} />'], null],
    "A string that is handed to a call": [['<Connect provider={pick("quill")} />', '<Connect provider={{ from: pick(["quill"]) }} />'], null],
    "The content of a component": [["<Connect>quill</Connect>", '<Connect>{"quill"}</Connect>', "<Connect provider={<b>quill</b>} />"], null],
    "The name of an attribute or of a component": [["<Connect quillReady />", '<Connect quill="local" />', '<Quill provider="local" />', "<Connect provider={<Quill />} />"], null],
    "A spread, a condition, a fallback, a joined string or a template with a substitution": [
      [
        '<Connect provider={on ? "quill" : ""} />', '<Connect {...{ provider: "quill" }} />', '<Connect provider={given ?? "quill"} />', '<Connect provider={on && "quill"} />',
        '<Connect provider={"quill" + next} />', "<Connect provider={`quill-${next}`} />", '<Connect provider={[...["quill"]]} />',
      ],
      null,
    ],
    "A character reference": [['<Connect provider="&#113;uill" />'], null],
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

  // An angle bracket assertion is no TSX.
  it.each<[string, (code: string) => string]>([
    ["parentheses", (code) => `(${code})`], ["as", (code) => `(${code} as Any)`], ["satisfies", (code) => `(${code} satisfies Any)`], ["a non-null mark", (code) => `(${code})!`],
  ])("reads through %s", (_wrapper, wrap) => {
    for (const code of [wrap('"quill"'), wrap('{ from: "quill" }'), `{ from: ${wrap('"quill"')} }`, wrap('["quill"]'), `[${wrap('"quill"')}]`]) {
      expect(details(`<Connect provider={${code}} />`), code).toEqual([place("quill")]);
    }
  });

  it("names the attribute and the component as they are written", () => {
    expect(details('<p id="quill-note" />')).toEqual([place("quill-note", "id", "p")]);
    expect(details('<Connect data-testid="quill-run" />')).toEqual([place("quill-run", "data-testid")]);
    expect(details('<use xlink:href="#quill" />')).toEqual([place("#quill", "xlink:href", "use")]);
    expect(details('<svg:path id="quill" />')).toEqual([place("quill", "id", "svg:path")]);
    expect(details('<this.Part id="quill" />')).toEqual([place("quill", "id", "Part")]);
  });

  it("splits a value at every character that stands in no name, and joins no name over it", () => {
    for (const value of ["#quill", "url(#quill-clip)", "/run?a=1&quill=1", "quill,local", "quill|local", "quill+1", "~quill", "quill;", "%quill%", "$quill", "*quill", "@example-org/quill"]) {
      expect(details(`<Connect provider="${value}" />`), value).toEqual([place(value)]);
    }
    for (const value of ["qu#ill", "qu=ill", "#quilling", "?a=tranquill"]) expect(details(`<Connect provider="${value}" />`), value).toEqual([]);
  });

  it("reads the name in every writing of the same word", () => {
    for (const value of ["Quill", "QUILL", "quillKey", "openQuill", "quill_key", "quill.key", "quill2"]) {
      expect(details(`<Connect provider="${value}" />`), value).toEqual([place(value)]);
    }
  });

  it("leaves a string that a call receives to the rules for calls", () => {
    expect(scan('<Connect provider={pick("quill", { from: "quill" }, ["quill"])} />')).toMatchObject({
      findings: [],
      calls: ["argument quill of pick carries quill", "object value quill of pick carries quill", "list value quill of pick carries quill"],
    });
  });

  it("names each value once per attribute and component, at its first line, and leaves out control characters", () => {
    const text = [
      '<Card icon={<Connect provider="quill" />}', '  provider="quill">', '  <Connect provider={["quill"]} kind="quill" />', '  <Stop provider={"quill-a\\0"} />', "</Card>",
    ].join("\n");
    expect(scan(text).findings.map((f) => [f.line, f.detail])).toEqual([
      [1, place("quill")], [2, place("quill", "provider", "Card")], [3, place("quill", "kind")], [4, place("quill-a", "provider", "Stop")],
    ]);
  });

  it("uses the names a provider and a connection key declare", () => {
    expect(details('<Connect provider="ink" kind="nib" />')).toEqual([place("ink", "provider", "Connect", "ink"), place("nib", "kind", "Connect", "nib")]);
  });

  it.each([
    ["src/app/run/page.tsx", 1], ["src/components/run.jsx", 1], ["packages/sample/src/run.tsx", 1],
    ["src/lib/run.test.tsx", 0], ["src/lib/__tests__/run.tsx", 0], ["src/lib/generated/run.tsx", 0], ["packages/sample/scripts/run.tsx", 0],
  ])("reads the file %s: %i", (file, count) => {
    expect(details('<Connect provider="quill" />', file)).toHaveLength(count);
  });

  it("accepts a recorded place, refuses a new one beside it, and marks a removed one stale", () => {
    const entries = [{ rule: RULE, key: `${FILE}::${place("quill")}`, reason: "A place recorded in the fixture." }];
    const kept = scan('<Connect provider={["quill", "quill-next"]} />', { entries });
    expect(kept.violations).toEqual([place("quill-next")]);
    expect(kept.stale).toEqual([]);
    // Two equal components share the place, which is stale only when both are gone.
    const two = scan('<p><Connect provider="quill" /><Connect on provider="quill" /></p>', { entries });
    expect(two).toMatchObject({ findings: [{ detail: place("quill") }], violations: [], stale: [] });
    expect(scan('<p><Connect provider="local" /><Connect on provider="quill" /></p>', { entries }).stale).toEqual([]);
    expect(scan('<Connect provider="local" />', { entries }).stale).toEqual([`${RULE}::${entries[0].key}`]);
  });
});
