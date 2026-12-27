// cinatra#7997: core holds no table that gives an extension a picture. The border check
// (scripts/ci/core-extension-border-gate.mjs, rule `extension-picture-table-in-core`) reads the tables
// of core product code; docs/internals/contracts/core-extension-border.md states what it reads. Every
// case first asserts that the rule exists, so on a tree without it a case fails by assertion.

import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string };
type Entry = { rule: string; key: string; reason: string };
type Names = Map<string, string[]>;
type Gate = {
  KNOWN_RULES: Set<string>;
  FLOOR_FILE: string;
  PRODUCT_ROOTS: string[];
  extensionPictureNames: (packs: Iterable<string>, manifests: Map<string, unknown>) => Names;
  scanExtensionPictureTables: (input: { file: string; text: string; names: Names }) => Finding[];
  loadPackUniverse: (repoRoot: string, entries: Entry[]) => { packs: Set<string>; pinnedPacks: Set<string> };
  walkProductFiles: (dir: string, acc: string[], repoRoot: string) => string[];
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

// Two made-up vendors' connectors, one whose name is a common word, and an agent.
const PACKS = ["@example-org/quillpress-connector", "@example-org/inkwell-connector", "@example-org/email-connector", "@example-org/planner-agent"];
const MANIFESTS = new Map<string, unknown>([
  ["@example-org/quillpress-connector", { cinatra: { kind: "connector", displayName: "QuillPress", slug: "quill-site", pairedBrand: "Quill" } }],
  ["@example-org/inkwell-connector", { cinatra: { kind: "connector", displayName: "Inkwell Cloud", llmProvider: { provider: "inkcloud" } } }],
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
    for (const name of ["@example-org/quillpress-connector", "quillpress-connector", "quillpress", "quill-site", "QuillPress", "Quill", "quill", "inkcloud"]) {
      expect(scan(`const LOGOS: Record<string, string> = { "${name}": "/marks/one.svg" };`)).toEqual([`1 ${name} (object key)`]);
    }
  });

  it("refuses a list of records that hold the name beside the picture", () => {
    expect(scan(`const LOGOS = [{ name: "QuillPress", logo: "/marks/one.png?v=2" }, { id: "inkwell", icon: ${SVG} }];`)).toEqual([
      "1 QuillPress (record)",
      "1 inkwell (record)",
    ]);
  });

  // One row per form: what the file holds before the table, the value beside the name, and whether it is a picture.
  const FORMS: [string, string, string, boolean][] = [
    ["JSX", "", "<svg />", true],
    ["a function that returns JSX", "", "() => <svg />", true],
    ["a method that returns JSX", "", "{ icon() { return <svg />; } }", true],
    ["a getter that returns JSX", "", "{ get icon() { return <svg />; } }", true],
    ["an image address in a nested object", "", "{ label: 'Site', logo: 'data:image/svg+xml;base64,AA==' }", true],
    ["a condition", "", "dark ? <svg /> : null", true],
    ["a picture after &&", "", "enabled && <svg />", true],
    ["a picture after ||", "", "custom || <svg />", true],
    ["a picture after ??", "", "custom ?? <svg />", true],
    ["an imported image file", 'import mark from "./quill.svg";', "mark", true],
    ["an imported component this file draws", 'import { QuillMark } from "./marks";\nconst top = <QuillMark />;', "QuillMark", true],
    ["an imported value with a capital that is not drawn here", 'import { QuillPolicySchema } from "./policy";', "QuillPolicySchema", false],
    ["a component of the file in memo", "const QuillMark = memo(() => <svg />);", "QuillMark", true],
    ["a component of the file in forwardRef", "const QuillMark = React.forwardRef((p, ref) => <svg ref={ref} />);", "QuillMark", true],
    ["a component of the file", "function QuillMark() { return <svg />; }", "QuillMark", true],
    ["a function of the file that returns text", 'function QuillLabel() { return "Quill"; }', "QuillLabel", false],
    ["a constant of the file", "const mark = <svg />;", "mark", true],
    ["a constant that holds text", 'const mark = "Quill";', "mark", false],
  ];
  it.each(FORMS)("reads %s", (_form, before, value, picture) => {
    const at = before.split("\n").length + 1;
    expect(scan(`${before}\nconst T = { quillpress: ${value} };`)).toEqual(picture ? [`${at} quillpress (object key)`] : []);
    expect(scan(`${before}\nconst T = [{ name: "quillpress", value: ${value} }];`)).toEqual(picture ? [`${at} quillpress (record)`] : []);
    expect(scan(`${before}\nconst T = [["quillpress", ${value}]];`)).toEqual(picture ? [`${at} quillpress (pair)`] : []);
  });

  // The same name can stand for different things in one file: the one that is known where the row stands counts.
  const SCOPES: [string, string, boolean][] = [
    ["a constant inside a component", 'function List() { const mark = <svg />; const rows = [["quillpress", mark]]; return rows; }', true],
    ["a constant of an outer function", 'function List() { const mark = <svg />; return () => [["quillpress", mark]]; }', true],
    ["a parameter named like a constant of the file", 'const mark = <svg />; const row = (mark: string) => ["quillpress", mark];', false],
    ["a destructured name like a constant of the file", 'const mark = <svg />; function List(p: P) { const { mark } = p; return ["quillpress", mark]; }', false],
    ["a constant of another function", 'function A() { const mark = <svg />; return mark; } function B() { const mark = "Quill"; return ["quillpress", mark]; }', false],
    ["a constant of another block", 'function A() { const mark = "Quill"; if (x) { const mark = <svg />; } return ["quillpress", mark]; }', false],
    ["a constant after a catch of the same name", 'const mark = <svg />; function A() { try { b(); } catch (mark) { c(mark); } return ["quillpress", mark]; }', true],
    ["a var of an inner block", 'function A() { if (x) { var mark = <svg />; } return ["quillpress", mark]; }', true],
  ];
  it.each(SCOPES)("resolves %s", (_name, text, picture) => {
    expect(scan(text)).toEqual(picture ? ["1 quillpress (pair)"] : []);
  });

  // An imported mark is drawn out of the table, not by its own name: how a file writes an icon table most often.
  const mark = 'import { QuillMark } from "./marks";\n';
  const DRAWN: [string, string, string[]][] = [
    ["a table read by its key", 'const T = { quillpress: QuillMark }; const L = ({ s }: P) => { const Icon = T[s]; return <Icon />; };', ["2 quillpress (object key)"]],
    ["a table read by its key, with a fallback", 'const T = { quillpress: QuillMark }; const L = ({ s }: P) => { const Icon = T[s] ?? Globe; return <Icon />; };', ["2 quillpress (object key)"]],
    ["a member of the table as the tag", "const T = { quillpress: QuillMark }; const top = <T.quillpress />;", ["2 quillpress (object key)"]],
    ["a Map", 'const T = new Map([["quillpress", QuillMark]]); const L = ({ s }: P) => { const Icon = T.get(s); return <Icon />; };', ["2 quillpress (pair)"]],
    ["the entries of a table", "const T = { quillpress: QuillMark }; const list = Object.entries(T).map(([s, Icon]) => <Icon key={s} />);", ["2 quillpress (object key)"]],
    ["a property of a row as the tag", 'const T = [{ name: "quillpress", icon: QuillMark }]; const list = T.map((row) => <row.icon />);', ["2 quillpress (record)"]],
    ["a renamed property of a row", 'const T = [{ name: "quillpress", icon: QuillMark }]; const list = T.map(({ icon: Icon }) => <Icon />);', ["2 quillpress (record)"]],
    ["a property of a row that is found", 'const T = [{ name: "quillpress", icon: QuillMark }]; const Icon = T.find(f)?.icon; const top = <Icon />;', ["2 quillpress (record)"]],
    ["another property of the row", 'const T = [{ name: "quillpress", schema: QuillMark, icon: Globe }]; const list = T.map((row) => <row.icon />);', []],
    ["another table of the file", "const T = { quillpress: QuillMark }; const U = { site: Globe }; const L = ({ s }: P) => { const Icon = U[s]; return <Icon />; };", []],
  ];
  it.each(DRAWN)("knows an imported value that is drawn out of %s", (_name, text, rows) => {
    expect(scan(mark + text)).toEqual(rows);
  });

  it("passes a table that holds no picture, and a picture that no extension's name stands beside", () => {
    expect(scan('import type { QuillMark } from "./marks";\nconst T = { quillpress: "Quill", inkwell: { label: "Ink", href: "/connectors" } };')).toEqual([]);
    expect(scan(`const T = { error: ${SVG}, "quillpress-other": ${SVG}, Quillpresses: ${SVG} };`)).toEqual([]);
    expect(scan(`const T = [{ label: "The QuillPress site", icon: ${SVG} }];`)).toEqual([]);
    expect(scan("const T = connectors.map((c) => ({ name: c.name, logo: c.logo }));")).toEqual([]);
  });

  it("passes a generic icon for a common word and for an agent's short name, not for their package names", () => {
    expect(scan(`const KIND_ICONS = { email: ${SVG}, Email: ${SVG}, planner: ${SVG}, Planner: ${SVG} };`)).toEqual([]);
    expect(scan(`const T = { "email-connector": ${SVG}, "planner-agent": ${SVG} };`)).toEqual([
      "1 email-connector (object key)",
      "1 planner-agent (object key)",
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
  const ledger = () => JSON.parse(readFileSync(path.join(REPO_ROOT, gate.FLOOR_FILE), "utf8")).entries as Entry[];

  it("records exactly the rows of the product's own tree, each with the issue that removes it", () => {
    const { packs, pinnedPacks } = gate.loadPackUniverse(REPO_ROOT, ledger());
    const manifests = new Map(
      [...pinnedPacks].map((p) => [p, JSON.parse(readFileSync(path.join(REPO_ROOT, "extensions", p.slice(1), "package.json"), "utf8")) as unknown]),
    );
    const names = gate.extensionPictureNames(packs, manifests);
    const found = gate.PRODUCT_ROOTS.flatMap((root) => gate.walkProductFiles(path.join(REPO_ROOT, root), [], REPO_ROOT)).flatMap((abs) =>
      gate.scanExtensionPictureTables({ file: path.relative(REPO_ROOT, abs).split(path.sep).join("/"), text: readFileSync(abs, "utf8"), names }),
    );
    const recorded = ledger().filter((e) => e.rule === RULE);
    expect(found.map((f) => `${f.file}::${f.detail}`).sort()).toEqual(recorded.map((e) => e.key).sort());
    for (const e of recorded) expect(e.reason).toContain("cinatra#4517 removes it");
  }, 120_000);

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
