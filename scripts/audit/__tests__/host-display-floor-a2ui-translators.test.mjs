// host-display-floor-gate, A2UI translators that serve one extension family
// (cinatra#5361, stage 1).
//
// An agent's binding names an `a2uiTranslator`; core looks the name up in a
// translator table and runs its own function, which builds the step's whole
// component tree. A table entry is a finding when the pinned extensions that
// name it form one family. The families come from the manifests alone; no
// list of names or words is used. Every package and translator name here is
// made up.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as gate from "../host-display-floor-gate.mjs";

const TABLE_MODULE = "packages/example-protocol/src/example-adapter.ts";
const table = (names, { decl = "const EXAMPLE_TRANSLATORS: Readonly<Record<string, MidRunTranslator>> =" } = {}) =>
  [
    'import type { MidRunTranslator } from "./example-translator";',
    "declare const t: MidRunTranslator;",
    `export ${decl} {`,
    ...names.map((n) => `  "${n}": t,`),
    "};",
    "",
  ].join("\n");
const bind = (pkg, translator, local = "output") => ({
  cinatra: { fieldRenderers: [{ id: `${pkg}:${local}`, kind: "example-review", priority: 50, a2uiTranslator: translator }] },
});
const tablesOf = (text) =>
  (gate.translatorTables?.(gate.parseModuleText(TABLE_MODULE, text)) ?? []).map((t) => [t.table, t.names]);
const familiesOf = (manifests) =>
  Object.fromEntries([...(gate.translatorFamilies?.(new Map(Object.entries(manifests))) ?? new Map())]);

const roots = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A made-up tree: the two locks, a manifest per package under extensions/, and the table module. */
function makeTree(manifests, tableText) {
  const root = mkdtempSync(join(tmpdir(), "a2ui-translators-"));
  roots.push(root);
  const put = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const lock = JSON.stringify({ packages: Object.keys(manifests).map((packageName) => ({ packageName })) });
  for (const l of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) put(l, lock);
  for (const [name, m] of Object.entries(manifests)) {
    put(`extensions/${name.replace(/^@/, "")}/package.json`, JSON.stringify({ name, ...m }));
  }
  if (tableText !== null) put(TABLE_MODULE, tableText);
  return root;
}
const cacheOf = (root) => ({
  text: (rel) => readFileSync(join(root, rel), "utf8"),
  sf: (rel) => gate.parseModule(root, rel),
});
const readTree = (root) => gate.findTranslators?.(root, gate.listTreeFiles(root), cacheOf(root)) ?? { translators: {}, counts: {} };

describe("the translator tables core declares", () => {
  it("reads every table whose declared type names the translator type, under any name", () => {
    expect(tablesOf(table(["ledger-output", "note-output"]))).toEqual([["EXAMPLE_TRANSLATORS", ["ledger-output", "note-output"]]]);
    const second = `${table(["ledger-output"])}const OTHER = { "quill-output": t } satisfies Record<string, MidRunTranslator>;\n`;
    expect(tablesOf(second)).toEqual([
      ["EXAMPLE_TRANSLATORS", ["ledger-output"]],
      ["OTHER", ["quill-output"]],
    ]);
  });

  it("fails closed on an entry whose key is not a plain string", () => {
    const text = table(["ledger-output"]).replace('  "ledger-output": t,', "  [key]: t,");
    expect(() => gate.translatorTables?.(gate.parseModuleText(TABLE_MODULE, text))).toThrow(gate.ScannerError);
  });
});

describe("the family of a translator, from the pinned manifests", () => {
  it("a translator that one made-up extension names is for one family", () => {
    expect(familiesOf({ "@example-org/quill-agent": bind("@example-org/quill-agent", "ledger-output"), "@example-org/maple-agent": {} })).toEqual({
      "ledger-output": { users: ["@example-org/quill-agent"], single: true },
    });
  });

  it("a translator that an extension and the package it names use together is for one family", () => {
    expect(
      familiesOf({
        "@example-org/quill-agent": { cinatra: { uses: ["@example-org/quill-views"] } },
        "@example-org/quill-views": bind("@example-org/quill-agent", "ledger-output"),
      }),
    ).toEqual({ "ledger-output": { users: ["@example-org/quill-agent", "@example-org/quill-views"], single: true } });
  });

  it("a translator that two unrelated made-up extensions name is shared", () => {
    expect(
      familiesOf({
        "@example-org/quill-agent": bind("@example-org/quill-agent", "row-output"),
        "@other-org/maple-agent": bind("@other-org/maple-agent", "row-output"),
      }),
    ).toEqual({ "row-output": { users: ["@example-org/quill-agent", "@other-org/maple-agent"], single: false } });
  });
});

describe("the section `translators` of a made-up tree", () => {
  const manifests = {
    "@example-org/quill-agent": bind("@example-org/quill-agent", "ledger-output"),
    "@example-org/maple-agent": bind("@example-org/maple-agent", "row-output"),
    "@other-org/fern-agent": bind("@other-org/fern-agent", "row-output"),
  };

  it("finds the one-family entry, and counts the shared and the unnamed ones", () => {
    const r = readTree(makeTree(manifests, table(["ledger-output", "row-output", "spare-output"])));
    expect(r.translators).toEqual({ [`ledger-output :: ${TABLE_MODULE}`]: { users: ["@example-org/quill-agent"] } });
    expect(r.counts).toEqual({ single: 1, shared: 1, unnamed: 1 });
  });

  it("fails closed when a locked package has no readable manifest", () => {
    const root = makeTree(manifests, table(["ledger-output"]));
    rmSync(join(root, "extensions", "other-org"), { recursive: true, force: true });
    expect(() => readTree(root)).toThrow(gate.ScannerError);
  });

  it("needs no extension tree when core holds no translator table", () => {
    const root = makeTree(manifests, null);
    rmSync(join(root, "extensions"), { recursive: true, force: true });
    expect(readTree(root).translators).toEqual({});
  });
});

describe("the recorded list only shrinks", () => {
  const KEY = `ledger-output :: ${TABLE_MODULE}`;
  const floor = (translators) => {
    const f = Object.fromEntries((gate.SECTIONS ?? []).map((s) => [s, {}]));
    f.translators = translators;
    return f;
  };

  it("a new entry is refused and a recorded one passes", () => {
    const live = floor({ [KEY]: { users: ["@example-org/quill-agent"] } });
    expect(gate.checkFloor(floor({}), live).grown).toEqual([`translators :: ${KEY} (0 -> 1)`]);
    expect(gate.checkFloor(floor({ [KEY]: { owner: "cinatra#1" } }), live).grown).toEqual([]);
  });

  it("a removed entry is accepted: it is stale until ratcheted, and the ratchet drops it", () => {
    const committed = floor({ [KEY]: { owner: "cinatra#1" } });
    expect(gate.checkFloor(committed, floor({})).stale).toEqual([`translators :: ${KEY} (1 -> 0)`]);
    const { grown, baseline } = gate.composeBaseline(committed, floor({}));
    expect(grown).toEqual([]);
    expect(baseline.translators).toEqual({});
  });
});

describe("test of record: the translators of the real tree", () => {
  it("gives exactly the recorded entries", () => {
    const root = String(gate.REPO_ROOT);
    const files = gate.listTreeFiles(root);
    const r = readTree(root);
    const recorded = JSON.parse(readFileSync(join(root, gate.BASELINE_REL), "utf8")).translators ?? {};
    expect(Object.keys(recorded).length).toBeGreaterThan(0);
    expect(Object.keys(r.translators).sort()).toEqual(Object.keys(recorded).sort());
    expect(files.length).toBeGreaterThan(0);
  });
});
