// cinatra#7560. The outside system a connector declares, read by the border gate wherever it reads a
// connection key. A name that is also an ordinary word is read as a whole string literal only.
import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string };
type Entry = { rule: string; key: string; reason: string };
type Names = Map<string, Record<string, unknown>>;
type Gate = {
  KNOWN_RULES: Set<string>;
  FLOOR_FILE: string;
  deriveConnectionKeyShortNames: (root: string, pinned: string[], known: Names, workspace: Set<string>) => Names;
  deriveOutsideSystemNames: (root: string, pinned: string[]) => Names;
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
const RULE = "vendor-outside-system-name-in-core";

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), `the gate has the rule ${RULE}`).toBe(true);
});

/** Two made-up connectors: `quill` is a name of its own, `lane` is also a word core uses. */
const SYSTEMS: Record<string, unknown> = {
  "quill-connector": { kind: "connector", outsideSystem: { name: "quill" } },
  "lane-connector": { kind: "connector", outsideSystem: { name: "lane", ordinaryWord: true } },
};
type Files = Record<string, string>;
type Options = { manifests?: Record<string, unknown>; vendors?: string[]; providers?: string[]; entries?: Entry[] };

function withTree<T>(files: Files, manifests: Record<string, unknown>, read: (root: string, pinned: string[]) => T): T {
  const root = mkdtempSync(path.join(tmpdir(), "border-outside-system-"));
  const put = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    const pinned = Object.keys(manifests).map((name) => `@example-org/${name}`);
    const lock = JSON.stringify({ packages: pinned.map((packageName) => ({ packageName })) });
    put("cinatra-required-extensions.lock.json", lock);
    put("cinatra-dev-extensions.lock.json", lock);
    put("src/app/page.tsx", "export default function P() { return null; }\n");
    put("packages/agents/src/kind-table.ts", 'const RENDERER_KIND_TABLE = { "note-input": { renderer: C } };');
    for (const [name, cinatra] of Object.entries(manifests)) {
      put(`extensions/example-org/${name}/package.json`, JSON.stringify({ cinatra }));
    }
    for (const [file, content] of Object.entries(files)) put(file, content);
    return read(root, pinned);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const named = (names: string[]): Names => new Map(names.map((name) => [name, { packages: ["@example-org/other-connector"], host: "fixture" }]));

function scan(files: Files, { manifests = SYSTEMS, vendors = [], providers = [], entries = [] }: Options = {}) {
  return withTree(files, manifests, (root, pinned) => {
    const baselinePath = path.join(root, "ledger.json");
    writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
    const known = named([...vendors, ...providers]);
    const keys = gate.deriveConnectionKeyShortNames(root, pinned, known, new Set());
    const result = gate.scanRepository({
      repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [],
      declaredTypeIds: new Map(), singleFamilyKinds: new Map(),
      vendorShortNames: named(vendors), providerShortNames: named(providers), connectionKeyShortNames: keys,
      outsideSystemNames: gate.deriveOutsideSystemNames(root, pinned),
      connectorManifests: new Map(Object.entries(manifests).map(([name, cinatra]) => [`@example-org/${name}`, { cinatra }])),
    });
    const vendorRules = (f: Finding) => f.rule.startsWith("vendor-") || f.rule.includes("-imports-vendor-") || f.rule.startsWith("connector-short-");
    return { ...result, violations: result.violations.filter(vendorRules) };
  });
}

const found = (files: Files, options?: Options) => scan(files, options).violations.map((f) => `${f.rule}: ${f.detail}`);
const code = (text: string): Files => ({ "src/lib/mark.ts": text });
const moduleNamed = (name: string): Files => ({ [`src/lib/${name}-sync.ts`]: "export const value = 1;" });

describe("the outside system a connector declares", () => {
  /** Where a whole string literal carries the name: read for both kinds of names. */
  const LITERALS: [place: string, reading: string, files: (name: string) => Files][] = [
    ["identity comparison", "vendor-short-name-decision-in-core", (n) => code(`const a = provider === "${n}";`)],
    ["comparison on a screen", "vendor-short-name-decision-in-core-screen", (n) => ({ "src/app/view.tsx": `const a = selected === "${n}";` })],
    ["comparison in code", "vendor-short-name-decision-in-core-code", (n) => code(`const a = stored === "${n}";`)],
    ["connector tag", "vendor-short-name-decision-in-core-code", (n) => code(`const a = row.connectorKind === "${n}";`)],
    ["connector tag on a screen", "vendor-short-name-decision-in-core-screen", (n) => ({ "src/app/view.tsx": `const a = row.connectorKind === "${n}";` })],
    ["kind of a connector as a type", "vendor-name-in-type-union", (n) => code(`interface ConnectorRow { kind: "${n}" | "none" }`)],
    ["kind of a connection in a schema", "vendor-name-in-permitted-value", (n) => code(`const connectionRow = z.object({ kind: z.enum(["${n}"]) });`)],
    ["switch on a connection tag", "vendor-short-name-decision-in-core-code", (n) => code(`switch (connection.kind) { case "${n}": break; }`)],
    ["list lookup", "vendor-short-name-lookup-in-core", (n) => code(`const a = ["${n}"].includes(stored);`)],
    ["argument of includes", "vendor-short-name-includes-in-core", (n) => code(`const a = h.includes("${n}");`)],
    ["call lookup", "vendor-short-name-call-in-core", (n) => code(`const a = enabled.has("${n}");`)],
    ["object key in quotes", "vendor-short-name-key-in-core", (n) => code(`const A: Record<string, number> = { "${n}": 1 };`)],
    ["type", "vendor-short-name-type-in-core", (n) => code(`type A = Ctx["${n}"];`)],
    ["value of a constant", "vendor-name-in-module-constant", (n) => code(`const SYSTEM = "${n}";`)],
    ["value a schema permits", "vendor-name-in-permitted-value", (n) => code(`const A = z.enum(["${n}"]);`)],
    ["member of a type union", "vendor-name-in-type-union", (n) => code(`type A = "${n}" | "none";`)],
    ["member of a constant list", "vendor-name-in-permitted-value", (n) => code(`const A = ["${n}"];`)],
  ];
  /** Where the name stands inside a name of core's: read only for a name that is no ordinary word. */
  const NAMES: [place: string, reading: string, files: (name: string) => Files][] = [
    ["tag of core's own", "vendor-short-name-decision-in-core-code", (n) => code(`const a = row.kind === "${n}";`)],
    ["tag of core's own on a screen", "vendor-short-name-decision-in-core-screen", (n) => ({ "src/app/view.tsx": `const a = row.kind === "${n}";` })],
    ["switch on a tag on a screen", "vendor-short-name-decision-in-core-screen", (n) => ({ "src/app/view.tsx": `switch (row.kind) { case "${n}": break; }` })],
    ["kind as a type", "vendor-name-in-type-union", (n) => code(`interface Row { kind: "${n}" | "none" }`)],
    ["named kind type", "vendor-name-in-type-union", (n) => code(`type RowKind = "${n}" | "none";`)],
    ["pick from a kind", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<Row["kind"], "${n}">;`)],
    ["condition on a kind", "vendor-short-name-type-in-core", (n) => code(`type A<RowKind> = RowKind extends "${n}" ? 1 : 2;`)],
    ["kind in a schema", "vendor-name-in-permitted-value", (n) => code(`const row = z.object({ kind: z.enum(["${n}"]) });`)],
    ["kind in a JSON schema", "vendor-name-in-permitted-value", (n) => code(`const row = { type: "object", properties: { kind: { type: "string", enum: ["${n}"] } } };`)],
    ["list of kinds", "vendor-name-in-permitted-value", (n) => code(`const ROW_KINDS = ["${n}"] as const;`)],
    ["constant kind", "vendor-name-in-module-constant", (n) => code(`const ROW_KIND = "${n}";`)],
    ["object key", "vendor-short-name-key-in-core", (n) => code(`const A: Record<string, number> = { ${n}: 1 };`)],
    ["file", "vendor-short-name-in-core-name", moduleNamed],
    ["folder", "vendor-short-name-in-core-name", (n) => ({ [`src/lib/${n}/index.ts`]: "export {};" })],
    ["route", "vendor-short-name-in-core-name", (n) => ({ [`src/app/${n}/page.tsx`]: "export default function P() { return null; }" })],
    ["import of a page", "core-page-imports-vendor-named-module", (n) => ({ ...moduleNamed(n), "src/app/page.tsx": `import "../lib/${n}-sync";` })],
    ["package import of a page", "core-page-imports-vendor-named-package-export", (n) => ({
      "packages/x/package.json": JSON.stringify({ name: "@example-org/x", exports: { ".": `./src/${n}-sync.ts` } }),
      [`packages/x/src/${n}-sync.ts`]: "export const value = 1;",
      "src/app/page.tsx": 'import "@example-org/x";',
    })],
    ["import of an app file", "core-app-file-imports-vendor-named-module", (n) => ({ ...moduleNamed(n), "src/app/panel.tsx": `import "../lib/${n}-sync";` })],
    ["import of a module", "vendor-named-module-import", (n) => ({
      ...moduleNamed(n), "src/lib/other.ts": `import "./${n}-sync";`, "tsconfig.json": JSON.stringify({ compilerOptions: { moduleResolution: "bundler", module: "esnext" } }),
    })],
    ["table", "vendor-short-name-in-core-table", (n) => code(`import { pgTable } from "drizzle-orm/pg-core"; export const t = pgTable("${n}_rows", {});`)],
    ["job", "vendor-short-name-in-core-job", (n) => ({ "src/lib/background-jobs-names.ts": `export const BACKGROUND_JOB_NAMES = { RUN: "${n}-sync" } as const;` })],
    ["export", "vendor-short-name-in-core-export", (n) => code(`export const ${n}Parts = () => [];`)],
    ["name of a constant", "vendor-name-in-module-constant", (n) => code(`const ${n}Limit = 3;`)],
    ["local function", "vendor-name-in-local-function", (n) => code(`function ${n}Run() {}`)],
    ["longer value of a constant", "vendor-name-in-module-constant", (n) => code(`const QUEUE = "${n}-sync";`)],
    ["member of an SDK type", "vendor-name-in-sdk-member", (n) => ({ "packages/sdk-x/src/types.ts": `interface Port { ${n}Id: string }` })],
    ["host service id", "vendor-name-in-host-service-id", (n) => code(`resolve("@cinatra-ai/host:${n}-link");`)],
    ["package folder", "vendor-name-in-package-folder", (n) => ({ [`packages/${n}-x/package.json`]: "{}" })],
    ["Compose service", "vendor-name-in-stack-file", (n) => ({ "docker-compose.yml": `services:\n  ${n}-db:\n    image: x\n` })],
    ["build file", "vendor-name-in-stack-file", (n) => ({ Dockerfile: `ENV ${n}=1\n` })],
    ["configuration file", "vendor-name-in-docker-and-config-file", (n) => ({ "config/up.json": JSON.stringify({ services: [{ id: `${n}-db` }] }) })],
    ["docker lock file", "vendor-name-in-docker-lock-file", (n) => ({ "docker/build/pins.lock": JSON.stringify({ [`${n}-x`]: "1" }) })],
    ["address", "connector-short-name-in-core-address", (n) => code(`open("/connectors/${n}");`)],
  ];
  const hit = (reading: string, name: string) => [expect.stringMatching(new RegExp(`^${RULE}: .*\\b${name}\\b.* \\[${reading}\\]$`))];
  const at = (files: Files, reading: string) => found(files).filter((f) => f.endsWith(`[${reading}]`));

  const OWN_TAGS = ["rows[0].kind", "rows[0]?.kind", "getRow().kind", "row!.kind", "(row as Row).kind", 'row["kind"]', "(await load()).kind", "row.getKind()", "rowKind()", "row /* connector */.kind", "rows[0] /* connection */.kind"];
  const CONNECTION_TAGS = ["connectors[0].kind", "getConnection().kind", "connector!.kind", "(row as ConnectorRow).kind", 'connection["kind"]', "row.getConnectorKind()"];
  const compared = (tag: string, name: string): [string, string][] => ["ts", "tsx"].flatMap((kind) =>
    [`const a = ${tag} === "${name}";`, `switch (${tag}) { case "${name}": break; }`].map((text): [string, string] => [`src/lib/mark.${kind}`, text]));

  it.each(OWN_TAGS)("accepts an ordinary word where core compares %s", (tag) => {
    for (const [file, text] of compared(tag, "lane")) expect(found({ [file]: text }), file).toEqual([]);
    for (const [file, text] of compared(tag, "quill")) expect(found({ [file]: text }), file).toHaveLength(1);
  });

  it.each(CONNECTION_TAGS)("refuses an ordinary word where core compares %s", (tag) => {
    for (const [file, text] of compared(tag, "lane")) expect(found({ [file]: text }), file).toHaveLength(1);
  });

  it.each([
    'export const rowKindSchema = z.enum(["lane", "run"]);', 'const ROW_KIND_SCHEMA = z.enum(["lane"]);', 'function rowKind(): "lane" | "run" { return "run"; }',
    'class Row { rowKind(): "lane" | "run" { return "run"; } }', 'interface Row { getKind(): "lane" | "run" }', 'type A = Extract<NonNullable<Row["kind"]>, "lane" | "run">;',
    'function listConnectors() { type RowKind = "lane" | "run"; }',
    'type A = Extract<Row /* connector */["kind"], "lane" | "run">;',
  ])("accepts an ordinary word in the declaration %s", (text) => {
    expect(found(code(text))).toEqual([]);
    expect(found(code(text.replaceAll('"lane"', '"quill"'))).length).toBeGreaterThan(0);
  });

  it.each([
    'type A = Record<RowKind, "lane" | "none">;', 'const a = new Map<RowKind, "lane" | "none">();', 'function openConnector(kind: "lane" | "none") {}',
    'interface Port { openConnection(kind: "lane" | "none"): void }', 'function connectorKind(): "lane" | "none" { return "none"; }', 'function rowKind() { let a: "lane" | "none"; }',
  ])("refuses an ordinary word in the declaration %s", (text) => {
    expect(found(code(text))).toHaveLength(1);
  });

  it.each([...LITERALS, ...NAMES])("%s: refuses the declared name and accepts another one", (_place, reading, files) => {
    expect(at(files("quill"), reading)).toEqual(hit(reading, "quill"));
    expect(found(files("local"))).toEqual([]);
  });

  it.each(LITERALS)("%s: refuses an ordinary word as a whole string", (_place, reading, files) => {
    expect(found(files("lane"))).toEqual(hit(reading, "lane"));
  });

  it.each(NAMES)("%s: accepts an ordinary word", (_place, _reading, files) => {
    expect(found(files("lane"))).toEqual([]);
  });

  it.each([...LITERALS, ...NAMES].filter(([, , files]) => "src/lib/mark.ts" in files("x")))("%s: reads a screen file as a code file", (_place, _reading, files) => {
    for (const name of ["quill", "lane"]) {
      const text = files(name)["src/lib/mark.ts"]!;
      expect(found({ "src/lib/mark.tsx": text })).toHaveLength(found(code(text)).length);
    }
  });

  it("files a finding only under the rule of declared systems", () => {
    for (const [, , files] of [...LITERALS, ...NAMES]) {
      expect(found(files("quill")).filter((f) => !f.startsWith(`${RULE}: `))).toEqual([]);
    }
  });

  const systems = (manifests: Record<string, unknown>) =>
    withTree({}, manifests, (root, pinned) => gate.deriveOutsideSystemNames(root, pinned));

  it("reads the name from pinned packages that are no artifact", () => {
    const names = systems({ ...SYSTEMS, "leaf-artifact": { kind: "artifact", outsideSystem: { name: "leaf" } }, "plain-connector": { kind: "connector" } });
    expect([...names.keys()].sort()).toEqual(["lane", "quill"]);
    expect(names.get("quill")).toMatchObject({ packages: ["@example-org/quill-connector"], host: "the outside system it declares" });
  });

  it("reads a name that a core package carries too", () => {
    const files = { ...code('const a = stored === "quill";'), "packages/quill/package.json": JSON.stringify({ name: "@cinatra-ai/quill" }) };
    expect(found(files)).toEqual([
      expect.stringMatching(/\[vendor-short-name-decision-in-core-code\]$/), expect.stringMatching(/\[vendor-name-in-package-folder\]$/),
    ]);
  });

  // Every non-empty string is a valid declared name (packages/extensions/check).
  const FORMS: [declared: string, id: string, identifier: string][] = [
    ["North Star", "north-star", "northStar"], ["Quill", "quill", "quill"], ["QuillBox", "quill-box", "quillBox"], [" north  star ", "north_star", "NorthStar"],
    ["quill.io", "quill-io", "quillIo"], ["Ben & Jerry", "ben-jerry", "benJerry"], ["O'Quill", "o-quill", "oQuill"], ["Größe Neun", "größe-neun", "größeNeun"],
  ];
  const declaring = (name: string, ordinaryWord = false) => ({ manifests: { "any-connector": { kind: "connector", outsideSystem: { name, ordinaryWord } } } });
  const literalPlaces = (text: string) => [
    `const SYSTEM = ${text};`, `const LIST = [${text}];`, `const A = z.enum([${text}]);`, `type A = ${text} | "none";`,
    `const a = stored === ${text};`, `const a = provider === ${text};`, `const a = enabled.has(${text});`, `type A = Ctx[${text}];`, `const A: Record<string, number> = { ${text}: 1 };`,
  ];

  const stackValues = (text: string): Files[] => [
    { "docker-compose.yml": `services:\n  db:\n    label: ${JSON.stringify(text)}\n` }, { "config/up.json": JSON.stringify({ services: [text] }) },
  ];

  it.each(FORMS)("reads the declared name %j in every place", (declared, id, identifier) => {
    const plain = declaring(declared);
    for (const text of [declared.trim(), id]) {
      for (const place of literalPlaces(JSON.stringify(text))) expect(found(code(place), plain), place).toHaveLength(1);
    }
    for (const files of [
      code(`export const ${identifier}Parts = () => [];`), code(`function ${identifier}Run() {}`), moduleNamed(id),
      code(`open("/connectors/${id}");`), code(`open("/connectors/${encodeURIComponent(declared.trim())}");`),
      { "docker-compose.yml": `services:\n  ${id}-db:\n    image: x\n` }, { "docker-compose.yml": `services:\n  db:\n    label: ${JSON.stringify(declared.trim())}\n` },
      { "config/up.json": JSON.stringify({ services: [declared.trim()] }) },
    ] as Files[]) expect(found(files, plain).length, JSON.stringify(files)).toBeGreaterThan(0);
  });

  it.each(FORMS)("reads the ordinary word %j as a whole string only", (declared, id, identifier) => {
    const word = declaring(declared, true);
    for (const text of [declared.trim(), id]) {
      for (const place of literalPlaces(JSON.stringify(text))) expect(found(code(place), word), place).toHaveLength(1);
    }
    for (const files of [
      code(`const a = row.kind === ${JSON.stringify(declared.trim())};`), code(`export const ${identifier}Parts = () => [];`), moduleNamed(id),
      code(`const TEXT = "the ${declared.trim()} here";`), { "config/up.json": JSON.stringify({ services: [declared.trim()] }) },
    ] as Files[]) expect(found(files, word), JSON.stringify(files)).toEqual([]);
  });

  // Next stage: cinatra#7328.
  it.each(["!!!", "&", "+ +"])("reads the name %j, without a letter or a digit, nowhere", (name) => {
    expect([...systems({ "any-connector": { kind: "connector", outsideSystem: { name } } }).keys()]).toEqual([]);
    for (const files of [...literalPlaces(JSON.stringify(name)).map(code), ...stackValues(name)]) expect(found(files, declaring(name)), JSON.stringify(files)).toEqual([]);
  });

  const PLAIN = { "plain-connector": { kind: "connector" } };
  const keyed = (key: string) => ({ "key-connector": { kind: "connector", connectionKeys: [key] } });
  const KNOWN: [kind: string, options: Options, declared: string][] = [
    ["host", { vendors: ["quill"], manifests: PLAIN }, "Quill Box"], ["provider", { providers: ["quill"], manifests: PLAIN }, "Quill Box"],
    ["connection key", { manifests: keyed("quill") }, "Quill Box"],
    // The key is read as a whole string only, so no other reading of the name stays with it.
    ["host, with a connection key of the same name,", { vendors: ["quill"], manifests: keyed("quill-box") }, "quill-box"],
    ["provider, with a connection key of the same name,", { providers: ["quill"], manifests: keyed("quillBox") }, "quillBox"],
  ];

  it.each(KNOWN)("reads a declared name beside a shorter known name of a %s", (_kind, known, declared) => {
    const both = { ...known, manifests: { ...known.manifests, ...declaring(declared).manifests } };
    const ofRule = (files: Files) => found(files, both).filter((f) => f.startsWith(`${RULE}: `));
    // The known name does not match in one word: the declared name is found.
    for (const [place, , files] of [...LITERALS, ...NAMES]) expect(ofRule(files("quillbox")), place).not.toEqual([]);
    // Where the known name matches, its own rule reports the place, and nothing is added.
    const places = [...LITERALS, ...NAMES].map(([, , files]) => files("quill_box"));
    for (const files of [...places, ...literalPlaces(JSON.stringify(declared)).map(code), ...stackValues(declared)]) {
      const before = found(files, known);
      if (before.length) expect(found(files, both), JSON.stringify(files)).toEqual(before);
      else expect(ofRule(files), JSON.stringify(files)).not.toEqual([]);
    }
  });

  it("reads a name of several words in a stack file as one word or as a whole text", () => {
    const names = declaring("North Star");
    for (const text of ["North Star", "north star", "north-star", "run north_star now"]) expect(found(stackValues(text)[0]!, names), text).toHaveLength(1);
    expect(found({ "docker-compose.yml": 'services:\n  "North Star":\n    image: x\n' }, names)).toHaveLength(1);
    expect(found({ Dockerfile: "ENV A=north-star\n" }, names)).toHaveLength(1);
    for (const files of stackValues("Q&A")) expect(found(files, declaring("Q&A")), JSON.stringify(files)).toHaveLength(1);
    for (const text of ["North Star is up", "the north star", "north and star"]) {
      for (const files of [...stackValues(text), { Dockerfile: `LABEL a="${text}"\nLABEL b=${text}\n` }]) expect(found(files, names), JSON.stringify(files)).toEqual([]);
    }
  });

  it("reads a YAML text word by word for a name of one word, as for a connection key", () => {
    const [yaml, json] = stackValues("quill is up");
    expect(found(yaml!)).toHaveLength(1);
    expect(found(yaml!, KNOWN[2]![1])).toHaveLength(1);
    expect(found(json!)).toEqual([]);
    // A JSON key, a table, a job and an SDK member are names: read word by word, as for a connection key.
    for (const files of [
      { "config/up.json": JSON.stringify({ services: { "quill is up": 1 } }) },
      code('import { pgTable } from "drizzle-orm/pg-core"; export const t = pgTable("quill is up", {});'),
      { "src/lib/background-jobs-names.ts": 'export const BACKGROUND_JOB_NAMES = { RUN: "quill is up" } as const;' },
      { "packages/sdk-x/src/types.ts": 'interface Port { "quill is up": string }' },
    ] as Files[]) for (const options of [{}, KNOWN[2]![1]]) expect(found(files, options), JSON.stringify(files)).toHaveLength(1);
  });

  it("accepts a text that only holds the words of a name", () => {
    for (const text of ["North Star is up", "the north star", "North"]) expect(found(code(`const TEXT = "${text}";`), declaring("North Star"))).toEqual([]);
    expect(found(code('const TEXT = "to day";'), declaring("today"))).toEqual([]);
  });

  it("reads a name everywhere as soon as one connector declares it without the ordinary word mark", () => {
    const manifests = { ...SYSTEMS, "lane-two-connector": { kind: "connector", outsideSystem: { name: "lane", ordinaryWord: false } } };
    expect(found(code("export const laneParts = () => [];"), { manifests })).toHaveLength(1);
  });

  it("fails closed on a manifest that cannot be read", () => {
    withTree({}, SYSTEMS, (root, pinned) => {
      writeFileSync(path.join(root, "extensions/example-org/quill-connector/package.json"), "{");
      expect(() => gate.deriveOutsideSystemNames(root, pinned)).toThrow(/quill-connector/);
    });
  });

  it("leaves a place with another vendor name to the rule of that name", () => {
    const files: Files = {
      "src/lib/quill-plume.ts": "export const QuillPlume = 1;",
      "src/app/page.tsx": 'import "../lib/quill-plume";',
      "docker-compose.yml": "services:\n  quill-plume:\n    image: x\n",
    };
    for (const options of [{ vendors: ["plume"] }, { providers: ["plume"] }, { manifests: { ...SYSTEMS, "plume-connector": { kind: "connector", connectionKeys: ["plume"] } } }]) {
      const all = found(files, options);
      expect(all.length).toBeGreaterThanOrEqual(5);
      expect(all.filter((f) => f.startsWith(RULE))).toEqual([]);
    }
  });

  it("adds only the connector tag for a name another rule knows", () => {
    const text = 'const a = row.connectorKind === "quill" || stored === "quill";';
    expect(found(code(text), { vendors: ["quill"] })).toEqual([
      expect.stringMatching(/^vendor-short-name-decision-in-core-code: /),
      expect.stringMatching(new RegExp(`^${RULE}: quill vs row.connectorKind`)),
    ]);
  });

  it("passes a recorded place and marks a removed one stale", () => {
    const entry = { rule: RULE, key: "src/lib/mark.ts::export quillParts carries quill [vendor-short-name-in-core-export]", reason: "A place recorded in the fixture ledger." };
    expect(scan(code("export const quillParts = () => [];"), { entries: [entry] })).toMatchObject({ violations: [], stale: [] });
    expect(scan({}, { entries: [entry] }).stale).toEqual([`${RULE}::${entry.key}`]);
  });

  it("is seeded once against a base without the rule, then a new place is refused", () => {
    const row = { rule: RULE, key: "src/lib/x.ts::export quillParts carries quill [vendor-short-name-in-core-export]", reason: "A place recorded in the fixture ledger." };
    const growth = (baseRules: string[]) => {
      const doc = (rules: string[], entries: Entry[]) => ({ [gate.FLOOR_FILE]: { rules, entries } });
      const fixture = floor.makeFloorRepo({ base: doc(baseRules, []), head: doc([...gate.KNOWN_RULES], [row]) });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: fixture.root, env: floor.PULL_REQUEST_RUN });
      } finally {
        fixture.cleanup();
      }
    };
    expect(growth([...gate.KNOWN_RULES].filter((rule) => rule !== RULE)).ok).toBe(true);
    expect(growth([...gate.KNOWN_RULES]).growth).toEqual([`new entry: ${RULE}::${row.key}`]);
  });
});
