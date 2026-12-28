// cinatra#7997: core holds no table that gives an extension a picture. The border check
// (scripts/ci/core-extension-border-gate.mjs, rule `extension-picture-table-in-core`) reads the tables
// of core product code; docs/internals/contracts/core-extension-border.md states what it reads. Every
// case first asserts that the rule exists, so on a tree without it a case fails by assertion.

import { beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string };
type Entry = { rule: string; key: string; reason: string };
type Names = Map<string, string[]>;
type Gate = {
  KNOWN_RULES: Set<string>;
  FLOOR_FILE: string;
  extensionPictureNames: (packs: Iterable<string>, manifests: Map<string, unknown>) => Names;
  scanExtensionPictureTables: (input: { file: string; text: string; names: Names }) => Finding[];
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[] };
  checkFloorAgainstBase: (input: { repoRoot: string; env: Record<string, string> }) => { ok: boolean; growth: string[] };
};
type FloorFixture = {
  makeFloorRepo: (input: { base: Record<string, unknown>; head: Record<string, unknown> }) => { root: string; cleanup: () => void };
  PULL_REQUEST_RUN: Record<string, string>;
};

const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const load = (...parts: string[]) => import(pathToFileURL(path.join(REPO_ROOT, "scripts", ...parts)).href);
const gate = (await load("ci", "core-extension-border-gate.mjs")) as unknown as Gate;
const floor = (await load("audit", "__tests__", "floor-base-fixture.mjs")) as unknown as FloorFixture;

const RULE = "extension-picture-table-in-core";
const SVG = '<svg viewBox="0 0 24 24"><path d="M1 1h22v22H1z" /></svg>';

// Three made-up vendors' connectors, one of them without the usual ending; one whose name is a common word; two agents.
const PACKS = [
  ...["@example-org/quillpress-connector", "@example-org/inkwell-connector", "@example-vendor/pennant", "@example-vendor/lantern-artifact", "@example-org/email-connector"],
  ...["@example-org/planner-agent", "@example-vendor/writer"],
];
const MANIFESTS = new Map<string, unknown>([
  ["@example-org/quillpress-connector", { cinatra: { kind: "connector", displayName: "QuillPress", slug: "quill-site", pairedBrand: "Quill" } }],
  ["@example-org/inkwell-connector", { cinatra: { kind: "connector", displayName: "Inkwell Cloud", llmProvider: { provider: "inkcloud" } } }],
  ["@example-vendor/pennant", { cinatra: { kind: "connector", displayName: "Pennant Cloud" } }],
  ["@example-vendor/lantern-artifact", { cinatra: { kind: "connector", displayName: "Lantern Cloud", slug: "lantern-site" } }],
  ["@example-vendor/writer", { cinatra: { kind: "agent", displayName: "Writer" } }],
  ["@example-org/email-connector", { cinatra: { kind: "connector", displayName: "Email" } }],
  ["@example-org/planner-agent", { cinatra: { kind: "agent", displayName: "Planner" } }],
]);
const scan = (text: string, file = "src/components/tile.tsx") =>
  gate.scanExtensionPictureTables({ file, text, names: gate.extensionPictureNames(PACKS, MANIFESTS) }).map((f) => `${f.line} ${f.detail}`);

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), "the gate has the rule extension-picture-table-in-core").toBe(true);
});

describe("core/extension border — a table that gives an extension a picture", () => {
  it("refuses a Map from the name of a connector to its mark", () => {
    expect(scan(`const ICONS = new Map([\n  ["quillpress", ${SVG}],\n  ["Inkwell Cloud", ${SVG}],\n]);`)).toEqual([
      "2 quillpress (pair)",
      "3 Inkwell Cloud (pair)",
    ]);
  });

  it("refuses an object keyed by the name, under each name a connector has", () => {
    for (const name of ["@example-org/quillpress-connector", "quillpress-connector", "quillpress", "quill-site", "QuillPress", "Quill", "quill", "inkcloud", "@example-vendor/pennant", "pennant", "Pennant Cloud", "lantern-artifact", "lantern", "Lantern Cloud", "lantern-site"]) {
      expect(scan(`const LOGOS: Record<string, string> = { "${name}": "/marks/one.svg" };`)).toEqual([`1 ${name} (object key)`]);
    }
  });

  it("refuses a list of records that hold the name beside the picture", () => {
    expect(scan(`const LOGOS = [{ name: "QuillPress", logo: "/marks/one.png?v=2" }, { id: "inkwell", icon: ${SVG} }];`)).toEqual([
      "1 QuillPress (record)",
      "1 inkwell (record)",
    ]);
  });

  it("refuses a row that refers to its picture by name", () => {
    expect(scan('function InkwellLogo() {\n  return <svg />;\n}\nconst MARKS = { "Inkwell Cloud": InkwellLogo };')).toEqual(["4 Inkwell Cloud (object key)"]);
    expect(scan('import { Globe } from "lucide-react";\nconst TILES = [{ name: "QuillPress", icon: Globe }];')).toEqual(["2 QuillPress (record)"]);
    expect(scan('const blueSquare = <svg />;\nconst MARKS = new Map([["quill-site", blueSquare]]);')).toEqual(["2 quill-site (pair)"]);
  });

  // One row per form: what the file holds before the table, the value beside the name, and whether it is a picture.
  const FORMS: [string, string, string, boolean][] = [
    ["JSX", "", "<svg />", true],
    ["a function in the row that returns JSX", "", "() => <svg />", true],
    ["a function in the row that returns text", "", '() => "Quill"', false],
    ["a method that returns JSX", "", "{ icon() { return <svg />; } }", true],
    ["a getter that returns JSX", "", "{ get icon() { return <svg />; } }", true],
    ["an image address in a nested object", "", "{ label: 'Site', logo: 'data:image/svg+xml;base64,AA==' }", true],
    ["an address of a page in a nested object", "", "{ label: 'Site', href: '/connectors/svg' }", false],
    ["a picture in an array", "", "[<svg />]", true],
    ["a condition", "", "dark ? <svg /> : null", true],
    ["the other branch of a condition", "", "dark ? null : <svg />", true],
    ["a picture after &&", "", "enabled && <svg />", true],
    ["a picture after ||", "", "custom || <svg />", true],
    ["a picture after ??", "", "custom ?? <svg />", true],
    ["an imported image file", 'import mark from "./quill.svg";', "mark", true],
    ["an imported image in a file where a function uses the name again", 'import mark from "./quill.svg";\nconst f = (mark: string) => mark;', "mark", true],
    ["a component of the file", "function QuillLogo() { return <svg />; }", "QuillLogo", true],
    ["an overloaded component of the file", "function QuillLogo(a: string): unknown;\nfunction QuillLogo(a?: unknown) { return <svg />; }", "QuillLogo", true],
    ["a component of the file written as a constant", "const QuillLogo = () => <svg />;", "QuillLogo", true],
    ["a constant of the file that holds JSX", "const mark = <svg />;", "mark", true],
    ["a constant of the file that holds an image address", 'const mark = "/marks/quill.svg" as const;', "mark", true],
    ["a constant of the file that holds a record with a picture", 'const QUILL = { label: "Site", logo: "/marks/quill.svg" };', "QUILL", true],
    ["a constant that names a component", "const Logo = () => <svg />;\nconst Mark = Logo;", "Mark", true],
    ["a name for a picture in a condition", "const mark = <svg />;", "dark ? mark : null", true],
    ["an icon of an icon package", 'import { Globe } from "lucide-react";', "Globe", true],
    ["an icon of an entry of an icon package", 'import { FaPen } from "react-icons/fa6";', "FaPen", true],
    ["the default export of an icon's own module", 'import SiQuill from "@icons-pack/react-simple-icons/icons/SiQuill.mjs";', "SiQuill", true],
    ["a value of any other package", 'import { QuillSchema } from "zod";', "QuillSchema", false],
    ["a variable that is no constant", "let mark = <svg />;", "mark", false],
    ["a constant that holds text", 'const QuillLogo = "Quill";', "QuillLogo", false],
    ["a function that returns text", 'function QuillLogo() { return "Quill"; }', "QuillLogo", false],
    ["a name that nothing in the file declares", "", "QuillLogo", false],
    ["two constants that name each other", "const a = b;\nconst b = a;", "a", false],
  ];
  it.each(FORMS)("reads %s", (_form, before, value, picture) => {
    const at = before.split("\n").length + 1;
    expect(scan(`${before}\nconst T = { quillpress: ${value} };`)).toEqual(picture ? [`${at} quillpress (object key)`] : []);
    expect(scan(`${before}\nconst T = [{ name: "quillpress", value: ${value} }];`)).toEqual(picture ? [`${at} quillpress (record)`] : []);
    expect(scan(`${before}\nconst T = [["quillpress", ${value}]];`)).toEqual(picture ? [`${at} quillpress (pair)`] : []);
  });

  it("follows a name by the scopes of its file", () => {
    const mark = "const mark = <svg />;\n";
    expect(scan(`${mark}const rows = (mark: string) => [{ name: "quillpress", value: mark }];`)).toEqual([]);
    expect(scan(`${mark}function rows() {\n  const mark = "Quill";\n  return { quillpress: mark };\n}`)).toEqual([]);
    expect(scan(`function rows() {\n  const mark = <svg />;\n  return { quillpress: mark };\n}`)).toEqual(["3 quillpress (object key)"]);
    expect(scan(`${mark}const T = [{ name: "quillpress", mark }];`)).toEqual(["2 quillpress (record)"]);
    expect(scan(`${mark}try { run(); } catch (mark) {\n  log({ name: "quillpress", mark }, { quillpress: mark });\n}`)).toEqual([]);
    expect(scan(`${mark}function rows() {\n  if (on) { var mark = "Quill"; }\n  return { quillpress: mark };\n}`)).toEqual([]);
    expect(scan(`${mark}const f = function mark() {\n  return { quillpress: mark };\n};`)).toEqual([]);
    expect(scan(`${mark}for (const mark of names) use({ quillpress: mark });`)).toEqual([]);
  });

  it("passes a table that holds no picture, and a picture that no extension's name stands beside", () => {
    expect(scan('import type { QuillMark } from "./marks";\nconst T = { quillpress: "Quill", inkwell: { label: "Ink", href: "/connectors" } };')).toEqual([]);
    expect(scan(`const T = { error: ${SVG}, "quillpress-other": ${SVG}, Quillpresses: ${SVG} };`)).toEqual([]);
    expect(scan(`const T = [{ label: "The QuillPress site", icon: ${SVG} }];`)).toEqual([]);
    expect(scan("const T = connectors.map((c) => ({ name: c.name, logo: c.logo }));")).toEqual([]);
  });

  it("passes a button for the action that a connector shares its name with, not its package name", () => {
    const names = gate.extensionPictureNames(["@example-org/resend-connector"], new Map([["@example-org/resend-connector", { cinatra: { kind: "connector", displayName: "Resend" } }]]));
    const buttons = 'const T = [{ id: "resend", label: "Resend", icon: <svg /> }, { id: "resend-connector", icon: <svg /> }];';
    expect(gate.scanExtensionPictureTables({ file: "src/components/tile.tsx", text: buttons, names }).map((f) => f.detail)).toEqual(["resend-connector (record)"]);
  });

  it("passes a generic icon for a common word and for an agent's short name, not for their package names", () => {
    expect(scan(`const KIND_ICONS = { email: ${SVG}, Email: ${SVG}, planner: ${SVG}, Planner: ${SVG}, writer: ${SVG} };`)).toEqual([]);
    expect(scan(`const T = { "email-connector": ${SVG}, "planner-agent": ${SVG}, "@example-vendor/writer": ${SVG} };`)).toEqual([
      "1 email-connector (object key)",
      "1 planner-agent (object key)",
      "1 @example-vendor/writer (object key)",
    ]);
  });

  it("does not read declaration files and test helper modules", () => {
    const text = 'export const T = { quillpress: "/marks/one.svg" };';
    expect(scan(text, "packages/chat/src/table.ts")).toHaveLength(1);
    expect(scan(text, "src/types/marks.d.mts")).toEqual([]);
    expect(scan(text, "packages/chat/src/testing.ts")).toEqual([]);
  });
});

describe("core/extension border — the recorded picture tables", () => {
  // That these rows are exactly the product tree's own is what the check itself holds on every run: a new row and a gone one both fail it.
  it("names the issue that removes it on every recorded row", () => {
    const ledger = JSON.parse(readFileSync(path.join(REPO_ROOT, gate.FLOOR_FILE), "utf8")) as { entries: Entry[] };
    const recorded = ledger.entries.filter((e) => e.rule === RULE);
    expect(recorded.length).toBeGreaterThan(0);
    for (const e of recorded) expect(e.reason).toContain("cinatra#4517 removes it");
  });

  /** The rows the whole check finds in a small tree of its own; `manifests` are the pinned packages, `old` one that only the list still names. */
  const run = (manifests: Record<string, Record<string, unknown>>, table: string, options: Record<string, unknown>, files: Record<string, string> = {}) => {
    const root = mkdtempSync(path.join(tmpdir(), "border-picture-tables-"));
    const put = (file: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ schemaVersion: 1, packages: Object.keys(manifests).map((packageName) => ({ packageName })) });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      for (const [name, cinatra] of Object.entries(manifests)) put(`extensions/${name.slice(1)}/package.json`, JSON.stringify({ name, cinatra }));
      put("packages/agents/src/kinds.ts", 'const RENDERER_KIND_TABLE = {\n  "list-picker": { renderer: "x" },\n};\n');
      put("src/tile.tsx", table);
      put("tsconfig.json", JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", jsx: "preserve", allowJs: true, paths: { "@/*": ["./src/*"], "@example/ui": ["./packages/ui/src/index.ts"] } } }));
      for (const [file, text] of Object.entries(files)) put(file, text);
      // A workspace package stands in node_modules as a link, as pnpm places it.
      mkdirSync(path.join(root, "node_modules/@example"), { recursive: true });
      symlinkSync("../../packages/ui", path.join(root, "node_modules/@example/ui"));
      const old = { rule: "pack-slug-in-core", key: "src/old.ts::@cinatra-ai/gone-connector", reason: "a package that no lock pins" };
      put("ledger.json", JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [old] }));
      const input = { repoRoot: root, baselinePath: path.join(root, "ledger.json"), ports: false, coreToolRegistrations: [], singleFamilyKinds: new Map(), ...options };
      return gate.scanRepository(input).findings.filter((f) => f.rule === RULE).map((f) => f.detail);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("reads the names of the pinned packages only, not of one that the list still names", () => {
    const table = `const T = { "quillpress-connector": ${SVG}, "gone-connector": ${SVG} };\n`;
    expect(run({ "@cinatra-ai/quillpress-connector": { kind: "connector" } }, table, { declaredTypeIds: new Map() })).toEqual(["quillpress-connector (object key)"]);
  });

  it("reads the names that the manifests in the tree declare", () => {
    const manifests = {
      "@cinatra-ai/quillpress-connector": { kind: "connector", displayName: "Quill Cloud", slug: "quill-site" },
      "@cinatra-ai/notes-artifact": { kind: "artifact", artifact: { objectTypes: [{ type: "@cinatra-ai/notes:note" }] } },
    };
    const table = `const T = { "Quill Cloud": ${SVG} };\nconst M = new Map([["quill-site", ${SVG}], ["quillpress", ${SVG}]]);\n`;
    expect(run(manifests, table, {})).toEqual(["Quill Cloud (object key)", "quill-site (pair)", "quillpress (pair)"]);
  });

  /** An installed icon package that holds one icon, passed on from another of its files. */
  const ICONS = {
    "node_modules/lucide-react/package.json": '{ "name": "lucide-react", "types": "./index.d.ts" }',
    "node_modules/lucide-react/index.d.ts": 'export * from "./icons";',
    "node_modules/lucide-react/icons.d.ts": "export declare const Check: (props: object) => unknown;",
  };
  // One row per road from a name in the table to its declaration in another file of the repository.
  const IMPORTS: [string, string, Record<string, string>, boolean][] = [
    ["a component", 'import { Mark } from "@/marks";', { "src/marks.tsx": "export function Mark() { return <svg />; }" }, true],
    ["a component under another name", 'import { Quill as Mark } from "./marks";', { "src/marks.tsx": "const Quill = () => <svg />;\nexport { Quill };" }, true],
    ["a constant", 'import { Mark } from "./marks";', { "src/marks.ts": 'export const Mark = "/marks/quill.svg";' }, true],
    ["a default export", 'import Mark from "./marks";', { "src/marks.tsx": "export default function Quill() { return <svg />; }" }, true],
    ["a default export by its name", 'import Mark from "./marks";', { "src/marks.tsx": "const Quill = () => <svg />;\nexport default Quill;" }, true],
    ["a component of a workspace package, passed on twice", 'import { Mark } from "@example/ui";', { "packages/ui/src/index.ts": 'export * from "./marks";', "packages/ui/src/marks.ts": 'export { Quill as Mark } from "./quill";', "packages/ui/src/quill.tsx": "export const Quill = () => <svg />;" }, true],
    ["an entry of a workspace package, through its link in node_modules", 'import { Mark } from "@example/ui/icons";', { "packages/ui/package.json": '{ "name": "@example/ui", "exports": { "./icons": "./src/icons.tsx" } }', "packages/ui/src/icons.tsx": "export function Mark() { return <svg />; }" }, true],
    ["a component of a package from outside, which is not read", 'import { Mark } from "outside";', { "node_modules/outside/package.json": '{ "name": "outside", "exports": "./index.tsx" }', "node_modules/outside/index.tsx": "export function Mark() { return <svg />; }" }, false],
    ["an icon that a module passes on", 'import { Mark } from "./marks";', { "src/marks.ts": 'export { Globe as Mark } from "lucide-react";' }, true],
    ["a schema", 'import { Mark } from "./marks";', { "src/marks.ts": "export const Mark = { parse: (value: string) => value };" }, false],
    ["a function that returns text", 'import { Mark } from "./marks";', { "src/marks.ts": 'export function Mark() { return "Quill"; }' }, false],
    ["a name whose module holds a picture under another name", 'import { Mark } from "./marks";', { "src/marks.tsx": "export const Other = <svg />;\nexport const Mark = 1;" }, false],
    ["a name that the module holds and does not export", 'import { Mark } from "./marks";', { "src/marks.tsx": "const Mark = <svg />;\nexport const Other = Mark;" }, false],
    ["an overloaded component", 'import { Mark } from "./marks";', { "src/marks.tsx": "function Mark(a: string): unknown;\nfunction Mark(a?: unknown) { return <svg />; }\nexport { Mark };" }, true],
    ["a module's own value over a picture of the module it passes on", 'import { Mark } from "./marks";', { "src/marks.tsx": 'export * from "./quill";\nexport const Mark = 1;', "src/quill.tsx": "export const Mark = <svg />;" }, false],
    ["a class over a picture of the module it passes on", 'import { Mark } from "./marks";', { "src/marks.tsx": 'export * from "./quill";\nexport class Mark {}', "src/quill.tsx": "export const Mark = <svg />;" }, false],
    ["a name taken out of an object over a picture of the module it passes on", 'import { Mark } from "./marks";', { "src/marks.tsx": 'export * from "./quill";\nconst labels = { Mark: "Quill", more: ["Q"] };\nexport const { Mark } = labels;', "src/quill.tsx": "export const Mark = <svg />;" }, false],
    ["a name taken out of a nested list over a picture of the module it passes on", 'import { Mark } from "./marks";', { "src/marks.tsx": 'export * from "./quill";\nexport const { more: [Mark] } = { more: ["Q"] };', "src/quill.tsx": "export const Mark = <svg />;" }, false],
    ["the old name of a renamed one, which the module still passes on", 'import { Mark } from "./marks";', { "src/marks.tsx": 'export * from "./quill";\nexport const { Mark: label } = { Mark: "Quill" };', "src/quill.tsx": "export const Mark = <svg />;" }, true],
    ["a whole module under a name over a picture of the module it passes on", 'import { Mark } from "./marks";', { "src/marks.tsx": 'export * from "./quill";\nexport * as Mark from "./labels";', "src/labels.ts": 'export const text = "Quill";', "src/quill.tsx": "export const Mark = <svg />;" }, false],
    ["another name than the one a whole module has", 'import { Mark } from "./marks";', { "src/marks.tsx": 'export * from "./quill";\nexport * as labels from "./labels";', "src/labels.ts": 'export const text = "Quill";', "src/quill.tsx": "export const Mark = <svg />;" }, true],
    ["an exported variable that is no constant", 'import { Mark } from "./marks";', { "src/marks.tsx": "export let Mark = <svg />;" }, false],
    ["a default export behind a module that passes all names on", 'import Mark from "./marks";', { "src/marks.tsx": 'export * from "./quill";', "src/quill.tsx": "export default () => <svg />;" }, false],
    ["an icon behind a module that passes all names of its package on", 'import { Check as Mark } from "./marks";', { "src/marks.ts": 'export * from "lucide-react";', ...ICONS }, true],
    ["another value of a module that passes on an icon package too", 'import { Policy as Mark } from "./marks";', { "src/marks.ts": 'export * from "lucide-react";\nexport * from "./policy";', "src/policy.ts": "export const Policy = 1;", ...ICONS }, false],
    ["two modules that pass a name to each other", 'import { Mark } from "./marks";', { "src/marks.ts": 'export * from "./more";', "src/more.ts": 'export * from "./marks";' }, false],
    ["a module that is not there", 'import { Mark } from "./gone";', {}, false],
  ];
  it.each(IMPORTS)("follows an import to its file: %s", (_road, before, files, picture) => {
    const table = `${before}\nconst T = { quillpress: Mark };\nconst M = [["quillpress", Mark], { name: "quillpress", icon: Mark }];\n`;
    const manifests = {
      "@cinatra-ai/quillpress-connector": { kind: "connector" },
      "@cinatra-ai/notes-artifact": { kind: "artifact", artifact: { objectTypes: [{ type: "@cinatra-ai/notes:note" }] } },
    };
    expect(run(manifests, table, {}, files)).toEqual(picture ? ["quillpress (object key)", "quillpress (pair)", "quillpress (record)"] : []);
  });

  it("compares the list with the base branch: it may shrink and never grow", () => {
    const e = (name: string) => ({ rule: RULE, key: `src/components/tile.tsx::${name} (pair)`, reason: "a picture row in a fixture ledger" });
    const against = (base: unknown[], head: unknown[]) => {
      const doc = (entries: unknown[]) => ({ [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries } });
      const f = floor.makeFloorRepo({ base: doc(base), head: doc(head) });
      try {
        const { ok, growth } = gate.checkFloorAgainstBase({ repoRoot: f.root, env: floor.PULL_REQUEST_RUN });
        return { ok, growth };
      } finally {
        f.cleanup();
      }
    };
    expect(against([e("quillpress")], [e("quillpress"), e("inkwell")])).toEqual({
      ok: false,
      growth: [`new entry: ${RULE}::src/components/tile.tsx::inkwell (pair)`],
    });
    expect(against([e("quillpress"), e("inkwell")], [e("inkwell")]).ok).toBe(true);
  });
});
