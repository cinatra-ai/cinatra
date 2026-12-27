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

  it("refuses each form of a picture", () => {
    for (const [before, value] of [
      ["", "() => <svg />"],
      ["", "{ label: 'Site', logo: 'data:image/svg+xml;base64,AA==' }"],
      ["", "dark ? <svg /> : null"],
      ['import { QuillMark } from "./marks";', "QuillMark"],
      ['import mark from "./quill.svg";', "mark"],
      ["function QuillMark() { return <svg />; }", "QuillMark"],
      ["const mark = <svg />;", "mark"],
    ]) {
      expect(scan(`${before}\nconst T = { quillpress: ${value} };`), value).toEqual(["2 quillpress (object key)"]);
    }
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
