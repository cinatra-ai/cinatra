// cinatra#7560. The outside system a connector declares, read by the border gate wherever it reads a
// connection key. A name that is also an ordinary word is read as a whole string literal only.
import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string; message: string };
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
    ["pick from a kind of a connector", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<ConnectorRow["kind"], "${n}">;`)],
    ["pick from the kind of a connector value", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<typeof connector.kind, "${n}">;`)],
    ["pick from a member of a list of connector kinds", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<(typeof CONNECTOR_KINDS)[number], "${n}">;`)],
    ["pick from a value keyed by a kind", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<typeof systemByKind, "${n}">;`)],
    ["pick from a member of a list of systems", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<(typeof SYSTEMS)[number], "${n}">;`)],
    ["type argument", "vendor-short-name-type-in-core", (n) => code(`type A = ConnectionRow<"${n}">;`)],
    ["type argument of a call", "vendor-short-name-type-in-core", (n) => code(`rowFor<"${n}">();`)],
    ["type argument of a connector kind", "vendor-short-name-type-in-core", (n) => code(`type A = RowOf<ConnectorKind, "${n}">;`)],
    ["type argument beside a connector kind in a namespace", "vendor-short-name-type-in-core", (n) => code(`type A = RowOf<rows.ConnectorKind, "${n}">;`)],
    ["type argument beside a kind in a connector's namespace", "vendor-short-name-type-in-core", (n) => code(`type A = RowOf<connector.RowKind, "${n}">;`)],
    ["type argument beside a type in a namespace that is no kind", "vendor-short-name-type-in-core", (n) => code(`type A = RowOf<kinds.Row, "${n}">;`)],
    ["type argument beside a kind imported from a connector", "vendor-short-name-type-in-core", (n) => code(`type A = RowOf<import("./connector").RowKind, "${n}">;`)],
    ["type argument of a kind imported from a connector", "vendor-short-name-type-in-core", (n) => code(`type A = import("./connector").RowKind<"${n}">;`)],
    ["pick from a kind in a connector's namespace", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<connector.RowKind, "${n}">;`)],
    ["condition on a kind in a connector's namespace", "vendor-short-name-type-in-core", (n) => code(`type A = connector.RowKind extends "${n}" ? 1 : 2;`)],
    ["type argument of a type named for a connector kind", "vendor-short-name-type-in-core", (n) => code(`type A = connector.RowKind<"${n}">;`)],
    ["type argument beside a kind on a connector's type", "vendor-short-name-type-in-core", (n) => code(`type A = ConnectorRow<RowKind, "${n}">;`)],
    ["type argument beside a connector kind of a type named for a kind", "vendor-short-name-type-in-core", (n) => code(`type A = RowOfKind<ConnectorKind, "${n}">;`)],
    ["type argument beside a connector kind of a call named for a kind", "vendor-short-name-type-in-core", (n) => code(`rows.ofKind<ConnectorKind, "${n}">();`)],
    ["type argument beside a connector kind of an imported kind", "vendor-short-name-type-in-core", (n) => code(`type A = import("./rows").RowKind<ConnectorKind, "${n}">;`)],
    ["type argument beside a type that holds a connection kind", "vendor-short-name-type-in-core", (n) => code(`type A = RowOfKind<Row<ConnectionKind>, "${n}">;`)],
    ["type argument beside a kind and a connector kind", "vendor-short-name-type-in-core", (n) => code(`type A = RowOf<RowKind, ConnectorKind, "${n}">;`)],
    ["type argument before a connector kind", "vendor-short-name-type-in-core", (n) => code(`type A = RowOfKind<"${n}", ConnectorKind>;`)],
    ["value of a constant", "vendor-name-in-module-constant", (n) => code(`const SYSTEM = "${n}";`)],
    ["value a schema permits", "vendor-name-in-permitted-value", (n) => code(`const A = z.enum(["${n}"]);`)],
    ["member of a type union", "vendor-name-in-type-union", (n) => code(`type A = "${n}" | "none";`)],
    ["member of a constant list", "vendor-name-in-permitted-value", (n) => code(`const A = ["${n}"];`)],
    // Core declares a kind of its own: a stated limit, next stage cinatra#7328.
    ["kind as a type", "vendor-name-in-type-union", (n) => code(`interface Row { kind: "${n}" | "none" }`)],
    ["named kind type", "vendor-name-in-type-union", (n) => code(`type RowKind = "${n}" | "none";`)],
    ["kind in a schema", "vendor-name-in-permitted-value", (n) => code(`const row = z.object({ kind: z.enum(["${n}"]) });`)],
    ["kind in a JSON schema", "vendor-name-in-permitted-value", (n) => code(`const row = { type: "object", properties: { kind: { type: "string", enum: ["${n}"] } } };`)],
    ["list of kinds", "vendor-name-in-permitted-value", (n) => code(`const ROW_KINDS = ["${n}"] as const;`)],
    ["constant kind", "vendor-name-in-module-constant", (n) => code(`const ROW_KIND = "${n}";`)],
    ["returned kind", "vendor-name-in-permitted-value", (n) => code(`function rowKindSchema() { return z.enum(["${n}"]); }`)],
    ["changed kind", "vendor-name-in-permitted-value", (n) => code(`const rowKindSchema = z.enum(["${n}"]).transform(() => "run" as const);`)],
    ["pick of several from a kind", "vendor-name-in-type-union", (n) => code(`type A = Extract<Row["kind"], "${n}" | "none">;`)],
  ];
  /** Where the name stands inside a name of core's: read only for a name that is no ordinary word. */
  const NAMES: [place: string, reading: string, files: (name: string) => Files][] = [
    ["tag of core's own", "vendor-short-name-decision-in-core-code", (n) => code(`const a = row.kind === "${n}";`)],
    ["tag of core's own on a screen", "vendor-short-name-decision-in-core-screen", (n) => ({ "src/app/view.tsx": `const a = row.kind === "${n}";` })],
    ["switch on a tag on a screen", "vendor-short-name-decision-in-core-screen", (n) => ({ "src/app/view.tsx": `switch (row.kind) { case "${n}": break; }` })],
    ["pick from a kind", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<Row["kind"], "${n}">;`)],
    ["pick from a kind that is set", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<NonNullable<Row["kind"]>, "${n}">;`)],
    ["pick from the kind of a value", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<typeof row.kind, "${n}">;`)],
    ["pick from a kind by its value", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<typeof rowKind, "${n}">;`)],
    ["pick from a member of a list of kinds", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<(typeof ROW_KINDS)[number], "${n}">;`)],
    ["condition on a kind", "vendor-short-name-type-in-core", (n) => code(`type A<RowKind> = RowKind extends "${n}" ? 1 : 2;`)],
    ["type argument beside a kind", "vendor-short-name-type-in-core", (n) => code(`type A = RowOf<RowKind, "${n}">;`)],
    ["type argument beside a kind in a namespace", "vendor-short-name-type-in-core", (n) => code(`type A = RowOf<rows.RowKind, "${n}">;`)],
    ["type argument beside a kind in a deeper namespace", "vendor-short-name-type-in-core", (n) => code(`type A = RowOf<core.rows.RowKind, "${n}">;`)],
    ["type argument beside an imported kind", "vendor-short-name-type-in-core", (n) => code(`type A = RowOf<import("./rows").RowKind, "${n}">;`)],
    ["type argument of an imported kind", "vendor-short-name-type-in-core", (n) => code(`type A = import("./rows").RowKind<"${n}">;`)],
    ["type argument of a call beside a kind in a namespace", "vendor-short-name-type-in-core", (n) => code(`rowOf<rows.RowKind, "${n}">();`)],
    ["pick from a kind in a namespace", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<rows.RowKind, "${n}">;`)],
    ["pick from a kind in a namespace that is set", "vendor-short-name-type-in-core", (n) => code(`type A = Extract<NonNullable<rows.RowKind>, "${n}">;`)],
    ["condition on a kind in a namespace", "vendor-short-name-type-in-core", (n) => code(`type A = rows.RowKind extends "${n}" ? 1 : 2;`)],
    ["type argument of a type named for a kind", "vendor-short-name-type-in-core", (n) => code(`type A = RowOfKind<"${n}">;`)],
    ["type argument of a kind in a namespace", "vendor-short-name-type-in-core", (n) => code(`type A = rows.RowKind<"${n}">;`)],
    ["type argument of a call named for a kind", "vendor-short-name-type-in-core", (n) => code(`rows.ofKind<"${n}">();`)],
    ["type argument of an element named for a kind", "vendor-short-name-type-in-core", (n) => ({ "src/app/view.tsx": `const a = <RowOfKind<"${n}"> connector={row} />;` })],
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
    ["web link of a constant", "vendor-name-in-constant-web-link", (n) => code(`const LINK = "https://${n}.example";`)],
    ["local function", "vendor-name-in-local-function", (n) => code(`function ${n}Run() {}`)],
    ["longer value of a constant", "vendor-name-in-module-constant", (n) => code(`const QUEUE = "${n}-sync";`)],
    ["member of an SDK type", "vendor-name-in-sdk-member", (n) => ({ "packages/sdk-x/src/types.ts": `interface Port { ${n}Id: string }` })],
    ["host service id", "vendor-name-in-host-service-id", (n) => code(`resolve("@cinatra-ai/host:${n}-link");`)],
    ["package folder", "vendor-name-in-package-folder", (n) => ({ [`packages/${n}-x/package.json`]: "{}" })],
    ["Compose service", "vendor-name-in-stack-file", (n) => ({ "docker-compose.yml": `services:\n  ${n}-db:\n    image: x\n` })],
    ["build file", "vendor-name-in-stack-file", (n) => ({ Dockerfile: `ENV ${n}=1\n` })],
    ["configuration file", "vendor-name-in-docker-and-config-file", (n) => ({ "config/up.json": JSON.stringify({ services: [{ id: `${n}-db` }] }) })],
    ["docker lock file", "vendor-name-in-docker-lock-file", (n) => ({ "docker/build/pins.lock": JSON.stringify({ [`${n}-x`]: "1" }) })],
    ["argument of a call", "vendor-name-in-call-argument", (n) => code(`open("${n}");`)],
    ["object of a call", "vendor-name-in-call-object", (n) => code(`open({ to: "${n}" });`)],
    ["list of a call", "vendor-name-in-call-list", (n) => code(`open({ to: ["${n}"] });`)],
    ["attribute of a component", "vendor-name-in-jsx-attribute", (n) => ({ "src/lib/open.tsx": `export const view = <Open to="${n}" />;` })],
    ["name of an attribute", "vendor-name-in-jsx-attribute-name", (n) => ({ "src/lib/open.tsx": `export const view = <Open ${n}-to />;` })],
    ["function in a property", "vendor-name-in-function-property", (n) => code(`open({ "${n}-run": () => 1 });`)],
    ["single string type", "vendor-name-in-single-string-type", (n) => code(`let to: "${n}";`)],
    ["column in raw SQL", "vendor-name-in-raw-sql-column", (n) => code(`run('ALTER TABLE notes ADD "${n}-id" int');`)],
    ["table in raw SQL", "vendor-name-in-raw-sql-table", (n) => code(`run('CREATE TABLE "${n}-notes" (id int)');`)],
    ["address", "connector-short-name-in-core-address", (n) => code(`open("/connectors/${n}");`)],
  ];
  const hit = (reading: string, name: string) => [expect.stringMatching(new RegExp(`^${RULE}: .*\\b${name}\\b.* \\[${reading}\\]$`))];
  const at = (files: Files, reading: string) => found(files).filter((f) => f.endsWith(`[${reading}]`));

  const OWN_TAGS = ["rows[0].kind", "rows[0]?.kind", "getRow().kind", "row!.kind", "(row as Row).kind", 'row["kind"]', "(await load()).kind", "row.getKind()", "rowKind()", "row /* connector */.kind", "rows[0] /* connection */.kind",
    "ROW_KIND", "ROW_TYPE", "KIND", "rows.ROW_KIND", "kindOf(row)", "rowTypeOf(row)",
    "event.actor_kind", "actor_kind", 'row["owner_type"]'];
  const CONNECTION_TAGS = ["connectors[0].kind", "getConnection().kind", "connector!.kind", "(row as ConnectorRow).kind", 'connection["kind"]', "row.getConnectorKind()", "CONNECTOR_KIND", "connectionKindOf(row)"];
  // A name that says what stands behind a kind is no kind.
  const KEYED_BY_TAG = ["systemByKind(row.kind)", "row.systemByType", "SYSTEM_BY_KIND", "labelForKind(row.kind)", "SYSTEM_PER_TYPE", "SYSTEMS[row.kind]", "kinds.system",
    "row.system_by_kind", "by_type", "rowkind", "row.connector_kind"];
  const compared = (tag: string, name: string): [string, string][] => ["ts", "tsx"].flatMap((kind) =>
    [`const a = ${tag} === "${name}";`, `switch (${tag}) { case "${name}": break; }`].map((text): [string, string] => [`src/lib/mark.${kind}`, text]));

  it.each(OWN_TAGS)("accepts an ordinary word where core compares %s", (tag) => {
    for (const [file, text] of compared(tag, "lane")) expect(found({ [file]: text }), file).toEqual([]);
    for (const [file, text] of compared(tag, "quill")) expect(found({ [file]: text }), file).toHaveLength(1);
  });

  it.each([...CONNECTION_TAGS, ...KEYED_BY_TAG])("refuses an ordinary word where core compares %s", (tag) => {
    for (const [file, text] of compared(tag, "lane")) expect(found({ [file]: text }), file).toHaveLength(1);
  });

  it("accepts an ordinary word where core asks its own list of kinds", () => {
    for (const list of ["ROW_KINDS", "ROW_TYPES", "rowKinds", "ROW_KIND_LIST", "ROW_KIND_ORDER", "ROW_KIND_ENUM"]) {
      expect(found(code(`const a = ${list}.includes("lane");`)), list).toEqual([]);
      expect(found(code(`const a = ${list}.includes("quill");`)).length, list).toBeGreaterThan(0);
    }
    for (const list of ["ROW_KINDS", "rowKindSet"]) expect(found(code(`const a = ${list}.has("lane");`)), list).toEqual([]);
    for (const list of ["SYSTEMS", "CONNECTOR_KINDS", "SYSTEMS_BY_KIND"]) expect(found(code(`const a = ${list}.includes("lane");`)), list).toHaveLength(1);
  });

  it.each([...LITERALS, ...NAMES])("%s: refuses the declared name and accepts another one", (_place, reading, files) => {
    expect(at(files("quill"), reading)).toEqual(hit(reading, "quill"));
    expect(found(files("local"))).toEqual([]);
  });

  it.each(LITERALS)("%s: refuses an ordinary word as a whole string", (_place, reading, files) => {
    expect(found(files("lane"))).toEqual(hit(reading, "lane"));
  });

  it.each(LITERALS)("%s: tells what core writes for a kind of its own, and accepts it", (_place, _reading, files) => {
    const [finding] = scan(files("lane")).violations;
    expect(finding!.message).toMatch(/; if "lane" is a kind of core's own here and not that outside system, write a longer word, such as "core-lane"$/);
    expect(found(files("core-lane"))).toEqual([]);
    expect(scan(files("quill")).violations[0]!.message).not.toContain("longer word");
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

  const declaring = (name: string, ordinaryWord = false) => ({ manifests: { "any-connector": { kind: "connector", outsideSystem: { name, ordinaryWord } } } });

  // Every text is a valid declared name (packages/extensions/check). Next stage: cinatra#7328.
  it.each(["North Star", "Quill", "QuillBox", "quill-box", "quill_box", "quill.io", "Q&A", "größe", " quill", "365", "!!!"])("reads the declared name %j nowhere", (name) => {
    for (const ordinaryWord of [false, true]) {
      const options = declaring(name, ordinaryWord);
      expect([...systems(options.manifests).keys()]).toEqual([]);
      for (const text of [name, name.toLowerCase()]) {
        for (const files of [code(`const A = ${JSON.stringify(text)}; const b = stored === A || stored === ${JSON.stringify(text)};`), { "config/up.json": JSON.stringify({ services: [text] }) }]) {
          expect(found(files, options), JSON.stringify(files)).toEqual([]);
        }
      }
    }
  });

  it("reads a name with a digit", () => {
    for (const files of [code('const a = stored === "quill2";'), moduleNamed("quill2")]) expect(found(files, declaring("quill2"))).toHaveLength(1);
    expect(found(moduleNamed("quill"), declaring("quill2"))).toEqual([]);
  });

  it("accepts a string with a space beside the name", () => {
    for (const text of ["Quill %", "quill %", "Quill is up", "the quill", "quill "]) {
      for (const files of [
        code(`const LABEL = ${JSON.stringify(text)}; const LIST = [${JSON.stringify(text)}]; type A = ${JSON.stringify(text)} | "none";`),
        code(`const a = stored === ${JSON.stringify(text)}; open(${JSON.stringify(text)});`), { "config/up.json": JSON.stringify({ services: [text] }) },
      ] as Files[]) expect(found(files), JSON.stringify(files)).toEqual([]);
    }
  });

  const keyed = (key: string): Options => ({ manifests: { "key-connector": { kind: "connector", connectionKeys: [key] } } });
  const PLAIN = { "plain-connector": { kind: "connector" } };

  it("gives a plain name the result of a connection key in every place but the package folder", () => {
    const place = (f: string) => f.replace(/^[^:]+: /, "").replace(/ \[[^\]]+\]$/, "");
    for (const [name, , files] of [...LITERALS, ...NAMES]) {
      for (const text of ["quill", "Quill", "quills"]) {
        // A package of core with the name of the key takes the key out, never the declared system.
        if (name === "package folder") continue;
        expect(found(files(text)).map(place).sort(), `${name}: ${text}`).toEqual(found(files(text), keyed("quill")).map(place).sort());
      }
    }
  });

  it("leaves a name that is also a connection key to the rule of the key", () => {
    const both = { manifests: { ...keyed("quill").manifests, ...declaring("quill").manifests } };
    for (const [name, , files] of [...LITERALS, ...NAMES]) {
      if (name !== "package folder") expect(found(files("quill"), both), name).toEqual(found(files("quill"), keyed("quill")));
    }
  });

  it("compares an ordinary word with its case", () => {
    for (const [name, , files] of LITERALS) expect(found(files("Lane")), name).toEqual([]);
  });

  it.each<[kind: string, options: Options]>([
    ["host", { vendors: ["quill"], manifests: PLAIN }], ["provider", { providers: ["quill"], manifests: PLAIN }], ["connection key", keyed("quill")],
  ])("reads a declared name beside a shorter known name of a %s", (_kind, known) => {
    const both = { ...known, manifests: { ...known.manifests, ...declaring("quillbox").manifests } };
    for (const [place, , files] of [...LITERALS, ...NAMES]) {
      expect(found(files("quillbox"), both).filter((f) => f.startsWith(`${RULE}: `)), place).not.toEqual([]);
      // Where the known name matches, its own rule reports the place, and nothing is added.
      const before = found(files("quill_box"), known);
      if (before.length) expect(found(files("quill_box"), both), place).toEqual(before);
    }
  });

  it("reads YAML texts, build files, keys and names of tables, jobs and members word by word, as for a connection key", () => {
    for (const files of [
      { "docker-compose.yml": 'services:\n  db:\n    label: "quill is up"\n' }, { Dockerfile: 'LABEL a="quill is up"\n' },
      { "config/up.json": JSON.stringify({ services: { "quill is up": 1 } }) },
      { "config/up.json": JSON.stringify({ services: ["Quill%"] }) },
      code('import { pgTable } from "drizzle-orm/pg-core"; export const t = pgTable("quill is up", {});'),
      { "src/lib/background-jobs-names.ts": 'export const BACKGROUND_JOB_NAMES = { RUN: "quill is up" } as const;' },
      { "packages/sdk-x/src/types.ts": 'interface Port { "quill is up": string }' },
    ] as Files[]) for (const options of [{}, keyed("quill")]) expect(found(files, options), JSON.stringify(files)).toHaveLength(1);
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
      const imports = found({ "src/lib/quill/plume.ts": "export {};", "src/app/page.tsx": 'import "../lib/quill/plume";' }, options).filter((f) => f.includes(": imports "));
      expect(imports).toEqual([expect.stringMatching(/^(?!vendor-outside-system).*carries plume/)]);
    }
  });

  it.each<[kind: string, options: Options]>([
    ["host", { vendors: ["plume"] }], ["provider", { providers: ["plume"] }],
    ["connection key", { manifests: { ...SYSTEMS, "plume-connector": { kind: "connector", connectionKeys: ["plume"] } } }],
  ])("reports the import of a module with two names when the importer carries one of them, beside a %s", (_kind, options) => {
    const imports = (importer: string, imported = "quill-plume") => found({
      [`src/lib/${imported}.ts`]: "export {};", [`src/${importer}`]: `import "@/lib/${imported}";`,
      "tsconfig.json": JSON.stringify({ compilerOptions: { moduleResolution: "bundler", module: "esnext", paths: { "@/*": ["./src/*"] } } }),
    }, options).filter((f) => f.includes("imports src/lib/"));
    for (const importer of ["lib/plume.ts", "lib/plume/index.ts"]) {
      for (const imported of ["quill-plume", "quill-plume/index", "quill/plume"]) {
        expect(imports(importer, imported), `${importer}: ${imported}`).toEqual([
          expect.stringMatching(new RegExp(`^${RULE}: imports src/lib/quill.* carries quill\\) \\[vendor-named-module-import\\]$`)),
        ]);
      }
    }
    for (const importer of ["lib/quill.ts", "lib/other.ts"]) {
      expect(imports(importer), importer).toEqual([expect.stringMatching(/^vendor-named-module-import: imports src\/lib\/quill-plume.* carries plume\)$/)]);
    }
    expect(imports("lib/plume-quill.ts")).toEqual([]);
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
