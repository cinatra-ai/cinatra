// cinatra#7997: core holds no table that gives an extension a picture. The border check
// (scripts/ci/core-extension-border-gate.mjs, rule `extension-picture-table-in-core`) reads the tables
// of core product code; docs/internals/contracts/core-extension-border.md states what it reads. Every
// case first asserts that the rule exists, so on a tree without it a case fails by assertion.

import { beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  PRODUCT_ROOTS: string[];
  extensionPictureNames: (packs: Iterable<string>, manifests: Map<string, unknown>) => Names;
  scanExtensionPictureTables: (input: { file: string; text: string; names: Names }) => Finding[];
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[] };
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
    ["an imported component, which is not read", 'import { QuillLogo } from "./quill-logo";', "QuillLogo", false],
    ["an imported schema", 'import { QuillPolicySchema } from "./policy";', "QuillPolicySchema", false],
    ["a constant of the file, which is not followed", "const mark = <svg />;", "mark", false],
  ];
  it.each(FORMS)("reads %s", (_form, before, value, picture) => {
    const at = before.split("\n").length + 1;
    expect(scan(`${before}\nconst T = { quillpress: ${value} };`)).toEqual(picture ? [`${at} quillpress (object key)`] : []);
    expect(scan(`${before}\nconst T = [{ name: "quillpress", value: ${value} }];`)).toEqual(picture ? [`${at} quillpress (record)`] : []);
    expect(scan(`${before}\nconst T = [["quillpress", ${value}]];`)).toEqual(picture ? [`${at} quillpress (pair)`] : []);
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
  const ledger = () => JSON.parse(readFileSync(path.join(REPO_ROOT, gate.FLOOR_FILE), "utf8")).entries as Entry[];

  it("records exactly the rows of the product's own tree, each with the issue that removes it", () => {
    const { pinnedPacks } = gate.loadPackUniverse(REPO_ROOT, ledger());
    const manifests = new Map(
      [...pinnedPacks].map((p) => [p, JSON.parse(readFileSync(path.join(REPO_ROOT, "extensions", p.slice(1), "package.json"), "utf8")) as unknown]),
    );
    const names = gate.extensionPictureNames(pinnedPacks, manifests);
    const found = gate.PRODUCT_ROOTS.flatMap((root) => gate.walkProductFiles(path.join(REPO_ROOT, root), [], REPO_ROOT)).flatMap((abs) =>
      gate.scanExtensionPictureTables({ file: path.relative(REPO_ROOT, abs).split(path.sep).join("/"), text: readFileSync(abs, "utf8"), names }),
    );
    const recorded = ledger().filter((e) => e.rule === RULE);
    expect(found.map((f) => `${f.file}::${f.detail}`).sort()).toEqual(recorded.map((e) => e.key).sort());
    for (const e of recorded) expect(e.reason).toContain("cinatra#4517 removes it");
  }, 120_000);

  /** The rows the whole check finds in a small tree of its own; `manifests` are the pinned packages, `old` one that only the list still names. */
  const run = (manifests: Record<string, Record<string, unknown>>, table: string, options: Record<string, unknown>) => {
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
