// cinatra#7772. Exercise the rule through the gate so the table also checks which names and routes it receives.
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
  checkFloorAgainstBase: (input: { repoRoot: string; env: Record<string, string> }) => { ok: boolean; growth: string[] };
};
type FloorFixture = {
  makeFloorRepo: (input: { base: Record<string, unknown>; head: Record<string, unknown> }) => { root: string; cleanup: () => void };
  PULL_REQUEST_RUN: Record<string, string>;
};

const ROOT = path.join(__dirname, "..", "..", "..", "..");
const load = (...parts: string[]) => import(pathToFileURL(path.join(ROOT, "scripts", ...parts)).href);
const gate = (await load("ci", "core-extension-border-gate.mjs")) as unknown as Gate;
const floor = (await load("audit", "__tests__", "floor-base-fixture.mjs")) as unknown as FloorFixture;
const RULE = "connector-short-name-in-core-address";
const FILE = "src/lib/links.tsx";
const QUILL = "address /connectors/quill names quill";
const recorded = { rule: RULE, key: `${FILE}::${QUILL}`, reason: "A connector address recorded in the fixture." };

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), `the gate has the rule ${RULE}`).toBe(true);
});

function scan(text: string, entries: Entry[] = []) {
  const root = mkdtempSync(path.join(tmpdir(), "border-address-"));
  function put(file: string, content: string) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    const packages = ["quill-connector", "ink-server-connector", "paper-connector", "red-pen-agent"]
      .map((name) => ({ packageName: `@example-org/${name}` }));
    const lock = JSON.stringify({ packages });
    put("cinatra-required-extensions.lock.json", lock);
    put("cinatra-dev-extensions.lock.json", lock);
    put("packages/agents/src/kind-table.ts", 'const RENDERER_KIND_TABLE = { "note-input": { renderer: C } };');
    put("src/app/connectors/[name]/page.tsx", "export default function Page() { return null; }");
    put("src/app/(settings)/@panel/team/[id]/quill/setup/page.tsx", "export default function Page() { return null; }");
    put("src/app/api/quill/status/route.ts", "export function GET() {}");
    put("src/app/docs/quill/layout.tsx", "export default function Layout() { return null; }");
    put(FILE, text);
    put("ledger.json", JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
    const names = (name: string) => new Map([[name, { packages: ["@example-org/quill-connector"], host: "fixture" }]]);
    const result = gate.scanRepository({
      repoRoot: root,
      baselinePath: path.join(root, "ledger.json"),
      ports: false,
      coreToolRegistrations: [],
      declaredTypeIds: new Map(),
      singleFamilyKinds: new Map(),
      vendorShortNames: names("quill"),
      providerShortNames: names("nib"),
      connectionKeyShortNames: new Map<string, { packages: string[]; host: string; literalOnly?: boolean }>([
        ...names("blot"),
        // A key that carries a known name counts as a written value only.
        ["quill-cloud", { packages: ["@example-org/quill-connector"], host: "fixture", literalOnly: true }],
      ]),
    });
    return {
      findings: result.findings.filter((f) => f.rule === RULE),
      violations: result.violations.filter((f) => f.rule === RULE),
      stale: result.stale,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("connector short names in core addresses", () => {
  it.each<[string, string, string[]]>([
    ["string literal", 'const url = "/connectors/quill";', [QUILL]],
    ["single template", 'const url = `/connectors/quill`;', [QUILL]],
    ["JSX attribute", '<a href="/connectors/quill" />', [QUILL]],
    ["object key", 'const links = { "/connectors/quill": 1 };', [QUILL]],
    ["literal type", 'type Link = "/connectors/quill";', [QUILL]],
    ["default parameter", 'function go(url = "/connectors/quill") {}', [QUILL]],
    ["middle segment", '"/connectors/quill/setup"', [QUILL]],
    ["last segment", '"/tools/ink-server"', ["address /tools/ink-server names ink-server"]],
    ["segment before query", '"/connectors/quill?tab=keys"', [QUILL]],
    ["query value", '"/tools?tool=quill"', ["address /tools?tool=quill names quill"]],
    ["second query value", '"/tools?a=b&tool=ink-server#top"', ["address /tools?tool=ink-server names ink-server"]],
    ["template head", '`/connectors/quill/${tab}`', [QUILL]],
    ["after origin", '`${origin}/connectors/quill`', ["address ${}/connectors/quill names quill"]],
    ["bounded substitution", '`/team/${id}/tools/quill/${tab}`', ["address /team/${}/tools/quill names quill"]],
    ["dynamic folder at match", '"/connectors/quill"', [QUILL]],
    ["layout alone", '"/docs/quill"', ["address /docs/quill names quill"]],
    ["repeat", '"/connectors/quill";\n"/connectors/quill"', [QUILL, `${QUILL} (occurrence 2)`]],
    ["provider and connection key", '"/nib?key=blot"', ["address /nib names nib", "address /nib?key=blot names blot"]],
    ["query on served path", '"/api/quill/status?tool=quill"', ["address /api/quill/status?tool=quill names quill"]],
    ["connection key that carries a known name", '"/tools?key=quill-cloud"', ["address /tools?key=quill-cloud names quill-cloud"]],
    ["JSX text", "<code>\n  /connectors/quill\n</code>", [QUILL]],
    ["template literal type", "type Link = `/connectors/quill/${string}`;", [QUILL]],
    ["template literal type after a substitution", "type Link = `${Origin}/tools?tool=quill`;", ["address ${}/tools?tool=quill names quill"]],
    ["choice outside an import", 'open(debug ? "/connectors/quill" : "/plain")', [QUILL]],
    ["condition of an import", 'import(at === "/connectors/quill" ? "a" : "b")', [QUILL]],
    ["second argument of an import", 'import("a", { with: { at: "/connectors/quill" } })', [QUILL]],
    ["resolve of another object", 'router.resolve("/connectors/quill")', [QUILL]],
    ["longer word in a single template", "`/connectors/quilled`", []],
    ["longer word in a JSX attribute", '<a href="/connectors/quilled" />', []],
    ["longer word in JSX text", "<code>/connectors/quilled</code>", []],
    ["JSX text beside an expression", "<code>/connectors/quill{x}</code>", []],
    ["JSX text with other words", "<p>Open /connectors/quill</p>", []],
    ["longer word in a literal type", 'type Link = "/connectors/quilled";', []],
    ["touching segment in a template literal type", "type Link = `/connectors/quill${string}`;", []],
    ["longer word, connection key", '"/tools?key=quill-clouds"', []],
    ["longer word", '"/connectors/quilled"', []],
    ["longer hyphenated word", '"/connectors/quill-pen"', []],
    ["query name", '"/tools?quill=on"', []],
    ["fragment", '"/tools#/quill?tool=quill"', []],
    ["double slash", '"//quill/setup"', []],
    ["no leading slash", '"see /connectors/quill"', []],
    ["touching segment", '`/connectors/${x}-quill`', []],
    ["touching suffix", '`/connectors/quill${x}`', []],
    ["touching query value", '`/tools?tool=${x}quill`', []],
    ["import", 'import "/connectors/quill";', []],
    ["export", 'export * from "/connectors/quill";', []],
    ["dynamic import", 'import(`/connectors/quill/${file}`)', []],
    ["require", 'require("/connectors/quill")', []],
    ["require.resolve", 'require.resolve("/connectors/quill")', []],
    ["module.require", 'module.require("/connectors/quill")', []],
    ["import.meta.resolve", 'import.meta.resolve("/connectors/quill")', []],
    ["import-equals", 'import x = require("/connectors/quill");', []],
    ["import type", 'type X = import("/connectors/quill").X;', []],
    ["declared module", 'declare module "/connectors/quill" {}', []],
    ["choice in an import", 'import(debug ? "/connectors/quill" : "/plain")', []],
    ["nested choice in an import", 'import((a ? (b ? "/plain" : `/connectors/quill`) : "/plain") as string)', []],
    ["fallback in an import", 'import(at ?? "/connectors/quill")', []],
    ["choice in a require", 'require(debug ? "/connectors/quill" : "/plain")', []],
    ["comment", '// "/connectors/quill"', []],
    ["regular expression", String.raw`const re = /\/connectors\/quill/;`, []],
    ["static route folder", '"/api/quill/status"', []],
    ["static folder through the match", '"/api/quill/other"', []],
    ["group, slot and earlier dynamic folder", '"/team/42/quill/setup"', []],
    ["everyday connector word", '"/tools/paper"', []],
    ["agent only", '"/tools/red-pen"', []],
    ["full package", '"/connectors/example-org/quill-connector/setup"', []],
  ])("%s", (_kind, text, expected) => {
    expect(scan(text).findings.map((f) => f.detail)).toEqual(expected);
  });

  // One entry per row of the border document's table: what the rule reports, and what it leaves alone.
  const Q = '"/connectors/quill"';
  const LOADERS = ["require", "module.require", "require.resolve", "module.require.resolve", "import.meta.resolve"];
  const WRAPS = [(x: string) => `(${x})`, (x: string) => `(${x} as any)`, (x: string) => `(${x} satisfies unknown)`, (x: string) => `(${x})!`];
  const SCOPE: Record<string, { reported: string[]; passed: string[] }> = {
    "String, in any place of the code": {
      reported: [`const a = ${Q};`, `go(${Q});`, `const o = { a: [${Q}] };`, `<a href={${Q}} />`, `enum E { A = ${Q} }`, `(${Q} as string)`],
      passed: ['"/connectors/quilled"', '"https://example.com/connectors/quill"'],
    },
    "Template without a substitution": { reported: ["`/connectors/quill`"], passed: ["`/connectors/quilled`"] },
    "Fixed parts of a template": {
      reported: ["`/connectors/quill/${tab}`", "`${tab}${`/connectors/quill`}`"],
      passed: ["`/connectors/quill${tab}`", "`${host}${port}/connectors/quill`"],
    },
    "JSX attribute string": { reported: [`<a href=${Q} />`], passed: ['<a href="/connectors/quilled" />'] },
    "JSX text that is all its element holds": {
      reported: ["<code>/connectors/quill</code>", "<>/connectors/quill</>"],
      passed: ["<code>/connectors/quilled</code>", "<code>/connectors/quill <b /></code>"],
    },
    "Literal type": { reported: [`type A = ${Q};`, `type A = "/plain" | ${Q};`], passed: ['type A = "/connectors/quilled";'] },
    "Fixed parts of a template literal type": {
      reported: ["type A = `/connectors/quill/${string}`;"],
      passed: ["type A = `/connectors/quill${string}`;"],
    },
    "Module name of a declaration": {
      reported: [`const x = ${Q};`],
      passed: [`import x from ${Q};`, `import ${Q};`, `import type { X } from ${Q};`, `export * from ${Q};`, `export { x } from ${Q};`, `import x = require(${Q});`, `type X = import(${Q}).X;`, `declare module ${Q} {}`],
    },
    "Module name of a loader": {
      reported: [`load(${Q})`, `router.resolve(${Q})`, `loader.require(${Q})`, `require("a", ${Q})`],
      passed: [`import(${Q})`, ...LOADERS.map((l) => `${l}(${Q})`)],
    },
    "Loader in brackets, in a cast or with `!`": {
      reported: WRAPS.map((w) => `${w("load")}(${Q})`),
      passed: [
        ...LOADERS.flatMap((l) => WRAPS.map((w) => `${w(l)}(${Q})`)),
        ...["require", "module.require", "import.meta"].flatMap((l) => WRAPS.map((w) => `${w(l)}.resolve(${Q})`)),
        ...WRAPS.map((w) => `${w("module")}.require(${Q})`),
      ],
    },
    "Module name in brackets, in a cast or with `!`": {
      reported: WRAPS.map((w) => `load(${w(Q)})`),
      passed: ["import", ...LOADERS].flatMap((l) => WRAPS.map((w) => `${l}(${w(Q)})`)),
    },
    "Module name in a branch of `?:`, `??`, `||` or `&&`": {
      reported: [`load(a ? ${Q} : "/plain")`, `load(a ?? ${Q})`, `require(a === ${Q} ? "a" : "b")`],
      passed: ["import", ...LOADERS].flatMap((l) => [`a ? ${Q} : "/plain"`, `a ? "/plain" : ${Q}`, `a ?? ${Q}`, `a || ${Q}`, `a && ${Q}`].map((x) => `${l}(${x})`)),
    },
  };

  it("has one entry here for each written form the border document names", () => {
    const doc = readFileSync(path.join(ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const section = doc.split(`### \`${RULE}\``)[1].split("\n### ")[0];
    const rows = section.split("\n").filter((line) => line.startsWith("| ")).slice(2);
    expect(rows.map((row) => row.replaceAll("\\|", "¦").split("|")[1].replaceAll("¦", "|").trim())).toEqual(Object.keys(SCOPE));
  });

  it.each(Object.entries(SCOPE))("written form: %s", (_form, { reported, passed }) => {
    // One text per line of one file, so a finding's line names its text.
    const found = (texts: string[]) => scan(texts.map((text) => `;${text}`).join("\n")).findings.map((f) => texts[f.line - 1]);
    expect(reported.length * passed.length).toBeGreaterThan(0);
    expect(found(reported)).toEqual(reported);
    expect(found(passed)).toEqual([]);
  });

  it("refuses a new address, passes a recorded one and marks a removed one stale", () => {
    const text = '\n"/connectors/quill";';
    expect(scan(text).violations).toMatchObject([{ file: FILE, line: 2, detail: QUILL }]);
    expect(scan(text, [recorded])).toMatchObject({ violations: [], stale: [] });
    expect(scan("", [recorded]).stale).toEqual([`${RULE}::${recorded.key}`]);
  });

  it("names a removing issue for each recorded address", () => {
    const { entries } = JSON.parse(readFileSync(path.join(ROOT, gate.FLOOR_FILE), "utf8")) as { entries: Entry[] };
    for (const entry of entries.filter((e) => e.rule === RULE)) expect(entry.reason, entry.key).toMatch(/cinatra#\d+\b/);
  });

  it("refuses growth against the base branch", () => {
    const doc = (entries: Entry[]) => ({ [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries } });
    const fixture = floor.makeFloorRepo({ base: doc([]), head: doc([recorded]) });
    try {
      const result = gate.checkFloorAgainstBase({ repoRoot: fixture.root, env: floor.PULL_REQUEST_RUN });
      expect(result.ok).toBe(false);
      expect(result.growth).toEqual([`new entry: ${RULE}::${recorded.key}`]);
    } finally {
      fixture.cleanup();
    }
  });
});
