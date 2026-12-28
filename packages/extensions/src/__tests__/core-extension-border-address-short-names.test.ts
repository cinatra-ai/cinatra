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

const MANIFESTS: Record<string, unknown> = {
  // The package name ends like a connector's or not: only the kind and the declared names count.
  "quill-connector": { kind: "connector", slug: "quill" },
  "ink-suite": { kind: "connector", slug: "ink-server", llmProvider: { provider: "nib" }, connectionKeys: ["blot", "paper"] },
  "red-pen-connector": { kind: "agent", slug: "red-pen", connectionKeys: ["red-key"] },
  "chalk-connector": { kind: "connector" },
};

function scan(text: string, entries: Entry[] = []) {
  const root = mkdtempSync(path.join(tmpdir(), "border-address-"));
  function put(file: string, content: string) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    const names = Object.keys(MANIFESTS).map((name) => `@example-org/${name}`);
    const lock = JSON.stringify({ packages: names.map((packageName) => ({ packageName })) });
    put("cinatra-required-extensions.lock.json", lock);
    put("cinatra-dev-extensions.lock.json", lock);
    put("packages/agents/src/kind-table.ts", 'const RENDERER_KIND_TABLE = { "note-input": { renderer: C } };');
    put("src/app/api/quill/status/route.ts", "export function GET() {}");
    put(FILE, text);
    put("ledger.json", JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
    const result = gate.scanRepository({
      repoRoot: root,
      baselinePath: path.join(root, "ledger.json"),
      ports: false,
      coreToolRegistrations: [],
      declaredTypeIds: new Map(),
      singleFamilyKinds: new Map(),
      // The vendor names come from the hosts a package calls. This rule does not read them.
      vendorShortNames: new Map([["chalk", { packages: ["@example-org/chalk-connector"], host: "fixture" }]]),
      connectorManifests: new Map(Object.entries(MANIFESTS).map(([name, cinatra]) => [`@example-org/${name}`, { cinatra }])),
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

const details = (text: string) => scan(text).findings.map((f) => f.detail);

describe("connector names in core addresses", () => {
  const Q = '"/connectors/quill"';
  // One entry per row of the border document's table. `false` is a row without a finding.
  const ROWS: Record<string, [texts: string[], refused: boolean]> = {
    "A string in any place of the code": [
      [`open(${Q})`, `const o = { a: [${Q}] }`, `const o = { ${Q}: 1 }`, `go((${Q} as string))`, `go(a ?? ${Q})`, `function go(url = ${Q}) {}`, `const t = \`\${${Q}}\``],
      true,
    ],
    "A string as a JSX attribute": [[`<a href=${Q} />`, `<a href={${Q}} />`], true],
    "A string as a type": [[`type Link = ${Q}`, `type Link = "/plain" | ${Q}`], true],
    "A string as a module name or as the argument of a loader": [
      [`import ${Q}`, `export * from ${Q}`, `import(${Q})`, `require(${Q})`, `require.resolve(${Q})`, `import.meta.resolve(${Q})`, `class A { static resolve(at: string) {} constructor() { new.target.resolve(${Q}); } }`, `router.resolve(${Q})`],
      true,
    ],
    "The name as a whole path segment": [['"/connectors/quill/setup"', '"/connectors/quill?tab=keys"', '"/connectors/quill#keys"'], true],
    "The name as a whole query value": [['"/tools?tool=quill"', '"/tools?a=b&tool=quill"', '"/tools?tool=quill#top"'], true],
    "A longer segment or value": [['"/connectors/quill-pen"', '"/connectors/quilled"', '"/connectors/Quill"', '"/tools?tool=quills"'], false],
    "The name as a query name": [['"/tools?quill=on"', '"/tools?quill"'], false],
    "The name after `#`": [['"/tools#/quill"', '"/tools#?tool=quill"'], false],
    "A text that starts with two slashes or with none": [['"//host/quill"', '"see /connectors/quill"', '"https://example.com/quill"', '"@example-org/quill"'], false],
    "A template with the name as a whole segment or value of its fixed parts": [
      ["`/connectors/quill/${tab}`", "`/${area}/quill`", "`/${area}/quill/${tab}`", "`/tools?tool=quill&tab=${tab}`", "`/connectors/quill`", "type Link = `/connectors/quill/${string}`"],
      true,
    ],
    "A template with a substitution that touches the name": [["`/connectors/quill${tab}`", "`/connectors/${area}quill`", "`/tools?tool=quill${tab}`", "`/tools#${tab}/quill`"], false],
    "A template that starts with a substitution": [["`${base}/connectors/quill`"], false],
    "JSX text": [["<code>/connectors/quill</code>"], false],
  };

  it("has one entry here for each row of the border document's table", () => {
    const doc = readFileSync(path.join(ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const section = doc.split(`### \`${RULE}\``)[1].split("\n### ")[0];
    const rows = section.split("\n").filter((line) => line.startsWith("| ")).slice(2).map((row) => row.split(" | "));
    expect(rows.map((row) => row[0].slice(2))).toEqual(Object.keys(ROWS));
    expect(rows.map((row) => row.at(-1) === "finding |")).toEqual(Object.values(ROWS).map(([, refused]) => refused));
  });

  it.each(Object.entries(ROWS))("%s", (_row, [texts, refused]) => {
    for (const text of texts) {
      const address = /["`](\/[^"`]*quill[^"`]*)["`]/.exec(text)?.[1].replace(/\$\{\w+\}/g, "${…}");
      expect(details(text), text).toEqual(refused ? [`address ${address} names quill`] : []);
    }
  });

  it.each<[string, string, string[]]>([
    ["the slug of a connector", "/connectors/quill", ["address /connectors/quill names quill"]],
    ["the slug of a connector whose package name has no ending", "/tools/ink-server", ["address /tools/ink-server names ink-server"]],
    ["the provider a connector declares", "/tools/nib", ["address /tools/nib names nib"]],
    ["a connection key a connector declares", "/tools/blot", ["address /tools/blot names blot"]],
    ["a second connection key", "/tools/paper", ["address /tools/paper names paper"]],
    ["the slug of an agent whose package name ends in -connector", "/tools/red-pen", []],
    ["a connection key of an agent", "/tools/red-key", []],
    ["a name that only a package name gives", "/tools/chalk", []],
    ["two names in one address", "/tools/nib?key=blot", ["address /tools/nib?key=blot names nib", "address /tools/nib?key=blot names blot"]],
    ["an address that core serves itself", "/api/quill/status", ["address /api/quill/status names quill"]],
    ["one name twice in one address", "/tools/quill?tool=quill", ["address /tools/quill?tool=quill names quill"]],
  ])("%s", (_name, address, expected) => {
    expect(details(JSON.stringify(address))).toEqual(expected);
  });

  it("numbers a repeated address", () => {
    expect(details(`${Q};\n${Q}`)).toEqual([QUILL, `${QUILL} (occurrence 2)`]);
  });

  it("refuses a new address, passes a recorded one and marks a removed one stale", () => {
    const text = '\n"/connectors/quill";';
    expect(scan(text).violations).toMatchObject([{ file: FILE, line: 2, detail: QUILL }]);
    expect(scan(text, [recorded])).toMatchObject({ violations: [], stale: [] });
    expect(scan("", [recorded]).stale).toEqual([`${RULE}::${recorded.key}`]);
  });

  it.each(["/connectors/quill/setup", "/connectors/quill?tab=keys", "/connectors/quill#keys"])(
    "refuses %s in the place of a recorded address and marks the recorded one stale",
    (other) => {
      const swapped = (now: string, before: string) => {
        const result = scan(JSON.stringify(now), [{ ...recorded, key: `${FILE}::address ${before} names quill` }]);
        expect(result.violations.map((f) => f.detail)).toEqual([`address ${now} names quill`]);
        expect(result.stale).toEqual([`${RULE}::${FILE}::address ${before} names quill`]);
      };
      swapped(other, "/connectors/quill");
      swapped("/connectors/quill", other);
    },
  );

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
