// application-border-gate tests (cinatra#3821).
//
// Every class of the gate has its own describe block, written red first:
//   T-A1 class 1 — a claimed object type id spelled in application code;
//   T-A2 class 2 is removed (cinatra#5060): a module's name is no finding;
//   T-A3 class 3 — growth of a module already on the floor (acceptance case
//        one, the growth form);
//   T-A4 the floor mechanics (stale entry, refused growth, the base guard, the
//        vocabulary-born admission, the owner of every entry);
//   T-A5 the test of record over the real tree — this file runs in the root
//        suite on every pull request, so the floor is held there;
//   T-A6 class 4 — application code that draws a connector's setup page with
//        the SDK's setup-page modules (cinatra#3968);
//   T-A7 class 4 over every file kind and every value form in its scope;
//   T-A8 class 4 names resolve as the language binds them (shadowing forms).
//
// Fixture trees live under a temporary directory and use an owner outside the
// organisation's shape (`@example-org/...`); they are removed after the suite.


import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SECTIONS,
  UNASSIGNED_OWNER,
  isExemptFile,
  countTopLevelValueNames,
  scanApplicationBorder,
  diffGrown,
  diffShrunk,
  sectionCounts,
  countProblems,
  ownerProblems,
  baseRefProblem,
  baseGrowth,
  writeBaselineDoc,
  fileUnchangedAtRef,
} from "../application-border-gate.mjs";
// Class 4 is read through the namespace, so this file loads on a tree without it.
import * as gate from "../application-border-gate.mjs";
import {
  ClaimedTypeVocabularyError,
  loadClaimedTypeVocabulary,
} from "../lib/claimed-type-vocabulary.mjs";
import { discoverExtensionDirs } from "../extension-produces-deps-gate.mjs";
const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const BASELINE_PATH = join(import.meta.dirname, "..", "application-border-gate.baseline.json");

const roots = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A fixture repository: one artifact extension claiming `@example-org/widget:card`. */
function makeTree(files = {}, { withExtensions = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "application-border-gate-"));
  roots.push(root);
  const all = {
    "package.json": JSON.stringify({
      name: "example-app",
      cinatra: withExtensions ? { devExtensions: { "@example-org/widget-artifacts": "0.0.0" } } : {},
    }),
    ...(withExtensions
      ? {
          "extensions/example-org/widget-artifacts/package.json": JSON.stringify({
            name: "@example-org/widget-artifacts",
            cinatra: { kind: "artifact", artifact: { objectTypes: [{ type: "@example-org/widget:card" }] } },
          }),
        }
      : {}),
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

function codeFiles(files) {
  return Object.keys(files).filter((rel) => rel.startsWith("src/") || rel.startsWith("packages/"));
}

function scanFixture(files, options = {}) {
  const root = makeTree(files);
  // `domainWords: []` is read only by a scan that still has the word class (the tree before
  // cinatra#5060 reads the words from the SDK files, which a fixture tree lacks); the scan
  // without that class ignores it.
  return scanApplicationBorder(root, { files: codeFiles(files), domainWords: [], ...options });
}

describe("T-A1 class 1 — a claimed object type id spelled in application code", () => {
  const files = {
    "src/lib/widget-store.ts": `export const kind = "@example-org/widget:card";\n`,
    "src/lib/widget-other.ts": `export function save() { return { typeHint: "@example-org/widget:other" }; }\n`,
    "src/components/widget-view.tsx": `export function View(p: { t: string }) { return p.t === "@example-org/widget:card" ? null : null; }\n`,
    "src/lib/__tests__/widget-store.test.ts": `const id = "@example-org/widget:card";\n`,
    "src/lib/widget-comment.ts": `// "@example-org/widget:card" in a comment only\nexport const x = 1;\n`,
    "src/lib/widget-pinned.ts": `export const PINNED = "@example-org/widget:pinned";\n`,
  };
  const allowlistHits = new Map();
  const live = scanFixture(files, {
    allowlist: new Map([["@example-org/widget:pinned", "fixture reason"]]),
    allowlistHits,
  });

  it("an exact claimed id spelled as a value is a new key, and the check refuses it", () => {
    expect(live.types["src/lib/widget-store.ts :: type :: @example-org/widget:card"]).toBe(1);
    expect(diffGrown({}, live.types)).toContain("src/lib/widget-store.ts :: type :: @example-org/widget:card (0 -> 1)");
  });

  it("an id under a claimed namespace is a new key, and the check refuses it", () => {
    expect(live.types["src/lib/widget-other.ts :: type :: @example-org/widget:other"]).toBe(1);
    expect(diffGrown({}, live.types)).toContain("src/lib/widget-other.ts :: type :: @example-org/widget:other (0 -> 1)");
  });

  it("the same id in a .tsx module as an equality operand is left to the display boundary gate (count once)", () => {
    expect(Object.keys(live.types).some((k) => k.startsWith("src/components/widget-view.tsx"))).toBe(false);
  });

  it("a test file, a comment and an allowlisted id yield no key; the allowlisted id is reported apart", () => {
    const keys = Object.keys(live.types);
    expect(keys.some((k) => k.startsWith("src/lib/__tests__/"))).toBe(false);
    expect(keys.some((k) => k.startsWith("src/lib/widget-comment.ts"))).toBe(false);
    expect(keys.some((k) => k.startsWith("src/lib/widget-pinned.ts"))).toBe(false);
    expect(allowlistHits.get("@example-org/widget:pinned")).toBe(1);
  });

  it("the vocabulary is derived from the claims of the materialized tree", () => {
    const root = makeTree({});
    const vocabulary = loadClaimedTypeVocabulary(root);
    expect([...vocabulary.ids.keys()]).toEqual(["@example-org/widget:card"]);
    expect(vocabulary.ids.get("@example-org/widget:card")).toBe("@example-org/widget-artifacts");
    expect([...vocabulary.namespaces.keys()]).toEqual(["@example-org/widget"]);
  });

  it("a tree without extensions makes the scan a scanner error (never a pass)", () => {
    const root = makeTree({ "src/lib/a.ts": "export const a = 1;\n" }, { withExtensions: false });
    expect(() => scanApplicationBorder(root, { files: ["src/lib/a.ts"] })).toThrow(ClaimedTypeVocabularyError);
  });

  it("an under-populated tree is a scanner error", () => {
    const root = makeTree({
      "package.json": JSON.stringify({
        cinatra: { devExtensions: { "@example-org/widget-artifacts": "0.0.0", "@example-org/other-agent": "0.0.0" } },
      }),
    });
    expect(() => loadClaimedTypeVocabulary(root)).toThrow(ClaimedTypeVocabularyError);
  });

  it("an extension package whose manifest is unreadable is a scanner error (its claims cannot drop silently)", () => {
    const root = makeTree({ "extensions/example-org/broken-artifacts/package.json": "{ not json" });
    expect(() => loadClaimedTypeVocabulary(root)).toThrow(/unreadable or names no package/);
  });
});

describe("T-A2 class 2 is removed (cinatra#5060) — a module's name is no finding", () => {
  it("a module whose path names a domain yields no key and no ceiling, and the scan has no names section", () => {
    const live = scanFixture({
      "src/lib/artifacts/cms-published-words.ts":
        "export function storePublishedWords(pageId: string, words: string) { return { pageId, words }; }\n",
      "packages/trigger-email-send/src/mcp/handlers.ts": "export const a = 1;\n",
    });
    expect(live.names).toBeUndefined();
    expect(live.types).toEqual({});
    expect(live.ceilings).toEqual({});
  });
});

describe("T-A3 class 3 — growth of a module on the floor (acceptance case one, the growth form)", () => {
  const source = [
    `import { save } from "./store";`,
    `export function captureSnapshot(input: { id: string }) {`,
    `  return save(input);`,
    `}`,
    `const helper = () => 1;`,
    `export const kind = "@example-org/widget:card";`,
    `export class SnapshotReader {}`,
    `export interface Shape { id: string }`,
    `export type Kind = "a";`,
    "",
  ].join("\n");
  const path = "src/lib/artifacts/widget-snapshot-writer.ts";

  it("counts top-level value declarations only (functions, classes, variables; not types)", () => {
    expect(countTopLevelValueNames(source, path)).toBe(4);
  });

  it("a new top-level function that stores the published words grows the ceiling, and the check refuses it", () => {
    const before = scanFixture({ [path]: source });
    const after = scanFixture({ [path]: source + "export function storePublishedWords() {}\n" });
    expect(before.ceilings[path]).toBe(4);
    expect(diffGrown(before.ceilings, after.ceilings)).toEqual([`${path} (4 -> 5)`]);
  });

  it("a line added inside an existing function leaves the ceiling unchanged", () => {
    const edited = source.replace("  return save(input);", "  const copy = { ...input };\n  return save(copy);");
    const before = scanFixture({ [path]: source });
    const after = scanFixture({ [path]: edited });
    expect(after.ceilings[path]).toBe(before.ceilings[path]);
    expect(diffGrown(before.ceilings, after.ceilings)).toEqual([]);
  });

  it("a module not on class 1 carries no ceiling", () => {
    const live = scanFixture({ "src/lib/snapshot-writer.ts": source.replace(/^export const kind = .*$/m, "") });
    expect(live.ceilings).toEqual({});
  });
});

describe("T-A4 the floor mechanics", () => {
  const doc = (types, owner = "@example-org/widget-agent") => ({
    types: Object.fromEntries(Object.entries(types).map(([k, count]) => [k, { count, owner }])),
    ceilings: {},
  });

  it("a stale entry fails (the floor must ratchet down)", () => {
    expect(diffShrunk({ "a.ts :: type :: @example-org/widget:card": 1 }, {})).toEqual([
      "a.ts :: type :: @example-org/widget:card (1 -> 0)",
    ]);
  });

  it("--write-baseline refuses a grown floor", () => {
    const committed = doc({ "a.ts :: type :: @example-org/widget:card": 1 });
    const live = { types: { "a.ts :: type :: @example-org/widget:card": 2 }, ceilings: {} };
    expect(() => writeBaselineDoc(committed, live, { isUnchangedAtBase: () => false })).toThrow(/GROWN/);
  });

  it("--write-baseline writes a shrunk floor, keeps the owners and names a new entry UNASSIGNED on introduction", () => {
    const committed = doc({ "a.ts :: type :: @example-org/widget:card": 2 });
    const live = { types: { "a.ts :: type :: @example-org/widget:card": 1 }, ceilings: {} };
    const written = writeBaselineDoc(committed, live, { isUnchangedAtBase: () => false });
    expect(written.types["a.ts :: type :: @example-org/widget:card"]).toEqual({ count: 1, owner: "@example-org/widget-agent" });
    const fresh = writeBaselineDoc(null, live, { isUnchangedAtBase: () => false });
    expect(fresh.types["a.ts :: type :: @example-org/widget:card"].owner).toBe(UNASSIGNED_OWNER);
  });

  it("the base guard refuses a flag-like and an unresolvable reference", () => {
    expect(baseRefProblem("-x", REPO_ROOT, "APPLICATION_BORDER_BASE")).toMatch(/flag-like/);
    expect(baseRefProblem("refs/heads/example-org-no-such-ref", REPO_ROOT, "APPLICATION_BORDER_BASE")).toMatch(/did not resolve/);
  });

  it("the base guard refuses a committed floor grown against the base", () => {
    const base = doc({ "a.ts :: type :: @example-org/widget:card": 1 });
    const committed = doc({ "a.ts :: type :: @example-org/widget:card": 1, "b.ts :: type :: @example-org/widget:card": 1 });
    expect(baseGrowth(base, committed, { isUnchangedAtBase: () => false })).toEqual([
      "types: b.ts :: type :: @example-org/widget:card (0 -> 1)",
    ]);
  });

  it("the vocabulary-born admission holds only for a file byte-identical at the base", () => {
    const base = doc({});
    const committed = {
      types: { "b.ts :: type :: @example-org/widget:card": { count: 1, owner: "x" } },
      ceilings: { "b.ts": { count: 2, owner: "x" } },
    };
    // unchanged file: the new type key and its ceiling are admitted
    expect(baseGrowth(base, committed, { isUnchangedAtBase: (f) => f === "b.ts" })).toEqual([]);
    // changed file: nothing is admitted
    expect(baseGrowth(base, committed, { isUnchangedAtBase: () => false })).toEqual([
      "ceilings: b.ts (0 -> 2)",
      "types: b.ts :: type :: @example-org/widget:card (0 -> 1)",
    ]);
  });

  it("the vocabulary-born admission covers only a NEW key: a key already on the floor never grows", () => {
    const base = {
      types: { "b.ts :: type :: @example-org/widget:card": { count: 1, owner: "x" } },
        ceilings: { "b.ts": { count: 2, owner: "x" } },
    };
    const committed = {
      types: { "b.ts :: type :: @example-org/widget:card": { count: 2, owner: "x" } },
        ceilings: { "b.ts": { count: 3, owner: "x" } },
    };
    expect(baseGrowth(base, committed, { isUnchangedAtBase: () => true })).toEqual([
      "ceilings: b.ts (2 -> 3)",
      "types: b.ts :: type :: @example-org/widget:card (1 -> 2)",
    ]);
    const live = { types: { "b.ts :: type :: @example-org/widget:card": 2 }, ceilings: { "b.ts": 3 } };
    expect(() => writeBaselineDoc(base, live, { isUnchangedAtBase: () => true })).toThrow(/GROWN/);
  });

  it("a count that is not a non-negative integer fails (it would hide growth)", () => {
    const bad = {
      types: { "a.ts :: type :: @example-org/widget:card": { count: "invalid", owner: "x" } },
      ceilings: { "a.ts": { owner: "x" } },
    };
    expect(countProblems(bad)).toHaveLength(2);
    expect(countProblems(doc({ "a.ts :: type :: @example-org/widget:card": 1 }))).toEqual([]);
    expect(baseGrowth(doc({}), bad, { isUnchangedAtBase: () => false }).join("\n")).toMatch(/committed floor: .*invalid count/);
    expect(baseGrowth(bad, doc({}), { isUnchangedAtBase: () => false }).join("\n")).toMatch(/base floor: .*invalid count/);
    const live = { types: {}, ceilings: {} };
    expect(() => writeBaselineDoc(bad, live, { isUnchangedAtBase: () => false })).toThrow(/invalid counts/);
  });

  it("byte identity is read from the base reference", () => {
    const root = makeTree({ "src/lib/a.ts": "export const a = 1;\n" });
    const git = (...args) =>
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        cwd: root,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "--no-verify", "-m", "fixture");
    const base = git("rev-parse", "HEAD").trim();
    expect(fileUnchangedAtRef(root, base, "src/lib/a.ts")).toBe(true);
    writeFileSync(join(root, "src/lib/a.ts"), "export const a = 2;\n");
    expect(fileUnchangedAtRef(root, base, "src/lib/a.ts")).toBe(false);
    expect(fileUnchangedAtRef(root, base, "src/lib/absent.ts")).toBe(false);
  });

  it("an UNASSIGNED or empty owner fails", () => {
    expect(ownerProblems(doc({ "a.ts :: type :: @example-org/widget:card": 1 }, UNASSIGNED_OWNER))).toHaveLength(1);
    expect(ownerProblems(doc({ "a.ts :: type :: @example-org/widget:card": 1 }, ""))).toHaveLength(1);
    expect(ownerProblems(doc({ "a.ts :: type :: @example-org/widget:card": 1 }))).toEqual([]);
  });

  it("tests, fixtures, test doubles, stories, declarations and documents are exempt; a hand-added generated file is not", () => {
    for (const rel of [
      "src/lib/a.test.ts",
      "src/lib/__tests__/a.ts",
      "src/lib/__fixtures__/a.ts",
      "src/lib/__mocks__/a.ts",
      "src/lib/tests/a.ts",
      "src/components/a.stories.tsx",
      "src/types/a.d.ts",
      "packages/x/src/README.md",
      "src/lib/generated/extensions.server.ts",
    ]) {
      expect(isExemptFile(rel), rel).toBe(true);
    }
    expect(isExemptFile("src/lib/generated/cms-smuggle.ts")).toBe(false);
    expect(isExemptFile("src/lib/cms-state.ts")).toBe(false);
  });

  it("a route or page file under src/app in a folder named test is read; a real test there is still exempt (cinatra#5363)", () => {
    for (const rel of ["src/app/settings/probe/test/route.ts", "src/app/settings/probe/tests/page.tsx", "src/app/x/test/layout.tsx"]) {
      expect(isExemptFile(rel), rel).toBe(false);
    }
    for (const rel of [
      "src/app/settings/probe/test/x.test.ts",
      "src/app/settings/probe/test/__tests__/route.ts",
      "src/app/settings/probe/test/route.test.ts",
      "src/app/settings/probe/test/helper.ts",
      "src/app/settings/probe/test/page.mts",
      "src/app/settings/probe/__stubs__/route.ts",
      "src/app/settings/probe/__fixtures__/route.ts",
    ]) {
      expect(isExemptFile(rel), rel).toBe(true);
    }
  });
});

describe("the walk of src/app (cinatra#5363)", () => {
  it.each([
    ["dist", true],
    ["node_modules", false],
    [".next", false],
  ])("walks the folder src/app/%s for its entry files only (route read: %s)", (name, read) => {
    const code = `export const kind = "@example-org/widget:card";\n`;
    const root = makeTree({ [`src/app/${name}/route.ts`]: code, [`src/app/${name}/helper.ts`]: code });
    const keys = Object.keys(scanApplicationBorder(root, { domainWords: [] }).types);
    expect(keys.filter((k) => k.startsWith(`src/app/${name}/route.ts`)).length).toBe(read ? 1 : 0);
    expect(keys.some((k) => k.startsWith(`src/app/${name}/helper.ts`))).toBe(false);
  });
});

describe("T-A6 class 4 — application code draws a connector's setup page (cinatra#3968)", () => {
  const PAGE = "@cinatra-ai/sdk-ui/connector-setup-page";
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const form = `import { ExampleSchemaForm } from "@/components/example-schema-form";`;
  const view = (imports, body) =>
    [...imports, `export function View(p: { ready: boolean; schema: string; label: string }) {`, `  return ${body};`, `}`, ""].join("\n");
  const page = (lines, body) => view([`import { ConnectorSetupPage } from "${PAGE}";`, ...lines], body);
  const columns = (lines, fields, aside = "null") =>
    view([`import { ConnectorSetupColumns } from "${COLUMNS}";`, ...lines], `<ConnectorSetupColumns fields={${fields}} aside={${aside}} />`);
  const files = {
    // READ: the page shell's nested children, its children attribute and its actions.
    "src/r/page-nested.tsx": page([form], `<ConnectorSetupPage title="t"><ExampleSchemaForm /></ConnectorSetupPage>`),
    "src/r/page-children-attribute.tsx": page([form], `<ConnectorSetupPage title="t" children={<ExampleSchemaForm />} />`),
    "src/r/page-actions.tsx": page([form], `<ConnectorSetupPage title="t" actions={<ExampleSchemaForm />}>{null}</ConnectorSetupPage>`),
    // READ: the columns' fields and aside.
    "src/r/columns-fields.tsx": columns([form], `<ExampleSchemaForm />`),
    "src/r/columns-aside.tsx": columns([form], `null`, `p.ready ? <ExampleSchemaForm /> : null`),
    // READ: a lower-case HTML tag.
    "src/r/html-tag.tsx": columns([], `<input name="example" />`),
    // READ: a component declared in the module, through a constant, an array and a fragment.
    "src/r/declared.tsx": columns([`function LocalForm() { return null; }`, `const body = [<LocalForm key="a" />];`], `<>{body}</>`),
    // READ: a renamed import and a namespace import.
    "src/r/renamed.tsx": view([`import { ConnectorSetupColumns as Columns } from "${COLUMNS}";`, form], `<Columns fields={<ExampleSchemaForm />} aside={null} />`),
    "src/r/namespace.tsx": view([`import * as Setup from "${COLUMNS}";`, form], `<Setup.ConnectorSetupColumns fields={<ExampleSchemaForm />} aside={null} />`),
    // READ: a one-level registry, and a library loader with a literal application import.
    "src/r/registry.tsx": columns([form, `const Parts = { Form: ExampleSchemaForm };`], `<Parts.Form />`),
    "src/r/loader-literal.tsx": columns([`import { lazy } from "react";`, `const Own = lazy(() => import("@/components/example-schema-form"));`], `<Own />`),
    // NOT a finding: no content, a library element without application content, a run-time page.
    "src/r/empty.tsx": columns([], `null`),
    "src/r/run-time-page.tsx": [
      `import { ConnectorSetupColumns } from "${COLUMNS}";`,
      `export async function View(p: { load: () => Promise<{ default: () => null }> }) {`,
      `  const mod = await p.load();`,
      `  const LoadedPage = mod.default;`,
      `  return <ConnectorSetupColumns fields={<LoadedPage />} aside={null} />;`,
      `}`,
      "",
    ].join("\n"),
    "src/r/run-time-loader.tsx": columns(
      [`import { lazy } from "react";`, `declare const entry: { load: () => Promise<{ default: () => null }> };`, `const Loaded = lazy(entry.load);`],
      `<Loaded />`,
    ),
    "src/r/other-module.tsx": view([`import { Columns } from "@/components/example-layout";`, form], `<Columns fields={<ExampleSchemaForm />} />`),
    "src/r/__tests__/exempt.test.tsx": page([form], `<ConnectorSetupPage title="t"><ExampleSchemaForm /></ConnectorSetupPage>`),
    // NEXT STAGE (not read): non-JSX values.
    "src/n/string.tsx": columns([], `"setup form"`),
    "src/n/concatenation.tsx": columns([], `"setup " + "form"`),
    "src/n/number.tsx": columns([], `1`),
    "src/n/factory-call.tsx": columns([`import { renderForm } from "@/components/example-form-factory";`], `renderForm(p.schema)`),
    "src/n/prop.tsx": columns([], `p.label`),
    "src/n/imported-value.tsx": columns([`import { FORM_ELEMENT } from "@/components/example-form-element";`], `FORM_ELEMENT`),
    // NEXT STAGE (not read): createElement, and content through an application wrapper.
    "src/n/create-element.tsx": view(
      [`import { createElement } from "react";`, `import { ConnectorSetupColumns } from "${COLUMNS}";`, form],
      `createElement(ConnectorSetupColumns, { fields: createElement(ExampleSchemaForm), aside: null })`,
    ),
    "src/n/wrapper.tsx": [
      `import { ConnectorSetupColumns } from "${COLUMNS}";`,
      form,
      `function Shell(p: { body: unknown }) { return <ConnectorSetupColumns fields={p.body} aside={null} />; }`,
      `export function View() { return <Shell body={<ExampleSchemaForm />} />; }`,
      "",
    ].join("\n"),
  };
  const live = scanFixture(files);
  const found = live.setup ?? {};
  const pageKey = (file) => `src/r/${file}.tsx :: setup :: ConnectorSetupPage`;
  const columnsKey = (file) => `src/r/${file}.tsx :: setup :: ConnectorSetupColumns`;

  it("the page shell's nested children with an application element are a new setup key, and the check refuses it", () => {
    expect(found[pageKey("page-nested")]).toBe(1);
    expect(diffGrown({}, found)).toContain(`${pageKey("page-nested")} (0 -> 1)`);
  });

  it("the page shell's children attribute and actions are read", () => {
    expect(found[pageKey("page-children-attribute")]).toBe(1);
    expect(found[pageKey("page-actions")]).toBe(1);
  });

  it("the columns' fields and aside are read", () => {
    expect(found[columnsKey("columns-fields")]).toBe(1);
    expect(found[columnsKey("columns-aside")]).toBe(1);
  });

  it("a lower-case HTML tag is an application element", () => {
    expect(found[columnsKey("html-tag")]).toBe(1);
  });

  it("a component declared in the module is read through a constant, an array literal and a fragment", () => {
    expect(found[columnsKey("declared")]).toBe(1);
  });

  it("a renamed import and a namespace import are keyed by the SDK export name", () => {
    expect(found[columnsKey("renamed")]).toBe(1);
    expect(found[columnsKey("namespace")]).toBe(1);
  });

  it("a component through a one-level registry is an application component", () => {
    expect(found[columnsKey("registry")]).toBe(1);
  });

  it("a component a library makes from a loader with a literal application import is an application component", () => {
    expect(found[columnsKey("loader-literal")]).toBe(1);
  });

  it("empty content, a page loaded at run time, another module's element and a test file yield no setup key", () => {
    expect(Object.keys(found).filter((k) => k.startsWith("src/r/")).sort()).toEqual(
      [
        pageKey("page-nested"),
        pageKey("page-children-attribute"),
        pageKey("page-actions"),
        columnsKey("columns-fields"),
        columnsKey("columns-aside"),
        columnsKey("html-tag"),
        columnsKey("declared"),
        columnsKey("renamed"),
        columnsKey("namespace"),
        columnsKey("registry"),
        columnsKey("loader-literal"),
      ].sort(),
    );
  });

  it("next stage: a string, a concatenation, a number, a factory call, a prop and an imported value are not read", () => {
    expect(found[pageKey("page-nested")]).toBe(1);
    for (const file of ["string", "concatenation", "number", "factory-call", "prop", "imported-value"]) {
      expect(found[`src/n/${file}.tsx :: setup :: ConnectorSetupColumns`], file).toBeUndefined();
    }
  });

  it("next stage: createElement and content passed through an application wrapper are not read", () => {
    expect(found[pageKey("page-nested")]).toBe(1);
    expect(Object.keys(found).filter((k) => k.startsWith("src/n/"))).toEqual([]);
  });

  it("a loader reached through same-module constants is read like an inline loader", () => {
    const more = scanFixture({
      "src/l/loader-constant.tsx": columns(
        [`import { lazy } from "react";`, `const loadOwn = () => import("@/components/example-schema-form");`, `const Own = lazy(loadOwn);`],
        `<Own />`,
      ),
      "src/l/loader-two-constants.tsx": columns(
        [`import { lazy } from "react";`, `const loadOwn = () => import("@/components/example-schema-form");`, `const loader = loadOwn;`, `const Own = lazy(loader);`],
        `<Own />`,
      ),
      "src/l/loader-declared.tsx": columns(
        [`import { lazy } from "react";`, `function loadOwn() { return import("@/components/example-schema-form"); }`, `const Own = lazy(loadOwn);`],
        `<Own />`,
      ),
    }).setup ?? {};
    expect(more["src/l/loader-constant.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
    expect(more["src/l/loader-two-constants.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
    expect(more["src/l/loader-declared.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
  });

  it("a registry member written as a method or a function value is a component declared in the module", () => {
    const more = scanFixture({
      "src/m/method.tsx": columns([`const Parts = { Form() { return <input />; } };`], `<Parts.Form />`),
      "src/m/arrow.tsx": columns([`const Parts = { Form: () => <input /> };`], `<Parts.Form />`),
    }).setup ?? {};
    expect(more["src/m/method.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
    expect(more["src/m/arrow.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
  });

  it("a parameter shadows a module constant of the same name (next stage: props and parameters)", () => {
    const SETUP = `import { ConnectorSetupColumns } from "${COLUMNS}";`;
    const more = scanFixture({
      "src/s/parameter.tsx": [SETUP, form, `const body = <ExampleSchemaForm />;`, `export function View(body: unknown) {`, `  return <ConnectorSetupColumns fields={body} aside={null} />;`, `}`, ""].join("\n"),
      "src/s/destructured.tsx": [SETUP, form, `const body = <ExampleSchemaForm />;`, `export function View({ body }: { body: unknown }) {`, `  return <ConnectorSetupColumns fields={body} aside={null} />;`, `}`, ""].join("\n"),
      "src/s/inner.tsx": [SETUP, form, `const body = <ExampleSchemaForm />;`, `export function View(p: { x: unknown }) {`, `  const body = p.x;`, `  return <ConnectorSetupColumns fields={body} aside={null} />;`, `}`, ""].join("\n"),
      "src/s/module.tsx": [SETUP, form, `const body = <ExampleSchemaForm />;`, `export function View() {`, `  return <ConnectorSetupColumns fields={body} aside={null} />;`, `}`, ""].join("\n"),
    }).setup ?? {};
    expect(more["src/s/module.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
    expect(more["src/s/parameter.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
    expect(more["src/s/destructured.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
    expect(more["src/s/inner.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
  });

  it("only a const with an initializer is followed: a let, reassigned or not, gives no finding", () => {
    const SETUP = `import { ConnectorSetupColumns } from "${COLUMNS}";`;
    const local = `function LocalForm() { return null; }`;
    const body = (decl) =>
      [SETUP, local, `export function View() {`, ...decl, `  return <ConnectorSetupColumns fields={content} aside={null} />;`, `}`, ""].join("\n");
    const more = scanFixture({
      "src/v/let-reassigned.tsx": body([`  let content: unknown = <LocalForm />;`, `  content = null;`]),
      "src/v/let-plain.tsx": body([`  let content = <LocalForm />;`]),
      "src/v/const.tsx": body([`  const content = <LocalForm />;`]),
    }).setup ?? {};
    expect(more["src/v/const.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
    expect(more["src/v/let-reassigned.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
    expect(more["src/v/let-plain.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
  });

  it("a var declared in an inner block hides a module constant in the whole function", () => {
    const SETUP = `import { ConnectorSetupColumns } from "${COLUMNS}";`;
    const more = scanFixture({
      "src/v/var-hoisted.tsx": [
        SETUP,
        form,
        `const content = <ExampleSchemaForm />;`,
        `export function View(p: { ok: boolean; x: unknown }) {`,
        `  if (p.ok) { var content = p.x; }`,
        `  return <ConnectorSetupColumns fields={content} aside={null} />;`,
        `}`,
        "",
      ].join("\n"),
    }).setup ?? {};
    expect(more["src/v/var-hoisted.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
  });

  it("a setup module element counts in a module that holds no claimed type id, and adds no ceiling", () => {
    expect(found[pageKey("page-nested")]).toBe(1);
    expect(live.ceilings).toEqual({});
  });

  it("a new setup key is never admitted by the vocabulary-born admission", () => {
    const key = pageKey("page-nested");
    const base = { types: {}, ceilings: {}, setup: {} };
    const committed = { types: {}, ceilings: {}, setup: { [key]: { count: 1, owner: "x" } } };
    expect(baseGrowth(base, committed, { isUnchangedAtBase: () => true })).toEqual([`setup: ${key} (0 -> 1)`]);
    expect(() => writeBaselineDoc(base, { types: {}, ceilings: {}, setup: { [key]: 1 } }, { isUnchangedAtBase: () => true })).toThrow(/GROWN/);
  });

  it("a setup section the base floor does not hold yet is introduced without a constraint", () => {
    const key = pageKey("page-nested");
    const committed = { types: {}, ceilings: {}, setup: { [key]: { count: 1, owner: "x" } } };
    expect(baseGrowth({ types: {}, ceilings: {} }, committed, { isUnchangedAtBase: () => false })).toEqual([]);
    const written = writeBaselineDoc({ types: {}, ceilings: {} }, { types: {}, ceilings: {}, setup: { [key]: 1 } }, {
      isUnchangedAtBase: () => false,
    });
    expect(written.setup?.[key]).toEqual({ count: 1, owner: UNASSIGNED_OWNER });
  });
});

describe("T-A7 class 4 — every file kind and every value form in the stated scope (cinatra#3968)", () => {
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const form = `import { ExampleSchemaForm } from "@/components/example-schema-form";`;
  // Plain JavaScript (no type annotations), so the same module is valid in every file kind.
  const columns = (lines, fields) =>
    [
      `import { ConnectorSetupColumns } from "${COLUMNS}";`,
      ...lines,
      `export function View(p) {`,
      `  return <ConnectorSetupColumns fields={${fields}} aside={null} />;`,
      `}`,
      "",
    ].join("\n");
  const key = (rel) => `${rel} :: setup :: ConnectorSetupColumns`;
  const scanOne = (rel, text) => scanFixture({ [rel]: text }).setup ?? {};

  it.each(["tsx", "jsx", "js", "mjs", "cjs"])("a .%s file is read with JSX, as the product's build reads it", (ext) => {
    const rel = `src/k/view.${ext}`;
    expect(scanOne(rel, columns([form], `<ExampleSchemaForm />`))[key(rel)]).toBe(1);
  });

  it("a page.js entry file under src/app is read with JSX", () => {
    const rel = "src/app/connectors/example/page.js";
    expect(scanOne(rel, columns([form], `<ExampleSchemaForm />`))[key(rel)]).toBe(1);
  });

  it("an array spread of a same-module constant is read", () => {
    const rel = "src/f/array-spread.tsx";
    const local = [`function LocalForm() { return null; }`, `const nodes = [<LocalForm key="a" />];`];
    expect(scanOne(rel, columns(local, `[...nodes]`))[key(rel)]).toBe(1);
  });

  it("a spread nested in a same-module constant is read", () => {
    const rel = "src/f/nested-spread.tsx";
    const local = [`function LocalForm() { return null; }`, `const nodes = [<LocalForm key="a" />];`, `const all = [null, ...nodes];`];
    expect(scanOne(rel, columns(local, `all`))[key(rel)]).toBe(1);
  });

  it("a comma expression is read through its right operand", () => {
    const rel = "src/f/comma.tsx";
    expect(scanOne(rel, columns([form], `(0, <ExampleSchemaForm />)`))[key(rel)]).toBe(1);
  });

  it("the as, satisfies and non-null casts are read through", () => {
    for (const [name, value] of [
      ["as", `(<ExampleSchemaForm />) as unknown`],
      ["satisfies", `(<ExampleSchemaForm />) satisfies unknown`],
      ["non-null", `nodes!`],
    ]) {
      const rel = `src/f/cast-${name}.tsx`;
      const lines = [form, `const nodes = [<ExampleSchemaForm key="a" />];`];
      expect(scanOne(rel, columns(lines, value))[key(rel)], name).toBe(1);
    }
  });

  it("a component constant made by a conditional, a logical or a comma expression is read", () => {
    for (const [name, init] of [
      ["conditional", `globalThis.ready ? ExampleSchemaForm : Fallback`],
      ["logical", `globalThis.ready && ExampleSchemaForm`],
      ["comma", `(0, ExampleSchemaForm)`],
    ]) {
      const rel = `src/f/component-${name}.tsx`;
      const lines = [form, `import { Fallback } from "example-library";`, `const Picked = ${init};`];
      expect(scanOne(rel, columns(lines, `<Picked />`))[key(rel)], name).toBe(1);
    }
  });

  it("a binding read first as a bare value is still judged as a JSX tag (the reviewer's case)", () => {
    const rel = "src/f/bare-then-tag.tsx";
    const lines = [`import { MaybeForm } from "@/components/example-maybe-form";`];
    expect(scanOne(rel, columns(lines, `MaybeForm && <MaybeForm />`))[key(rel)]).toBe(1);
  });

  it("a constant read first as a bare value is still judged as a JSX tag, in either order", () => {
    const local = [`function LocalForm() { return null; }`, `const Form = LocalForm;`];
    const first = "src/f/bare-constant-first.tsx";
    expect(scanOne(first, columns(local, `[Form, <Form key="a" />]`))[key(first)]).toBe(1);
    const mirror = "src/f/tag-then-bare.tsx";
    const lines = [`import { MaybeForm } from "@/components/example-maybe-form";`];
    expect(scanOne(mirror, columns(lines, `<MaybeForm /> && MaybeForm`))[key(mirror)]).toBe(1);
  });

  it("a cycle of constants ends and gives no finding", () => {
    const rel = "src/f/cycle.tsx";
    const lines = [`function LocalForm() { return null; }`, `const a = [...b];`, `const b = [...a];`];
    // The same module with an element beside the cycle is a finding, so the scan reads it.
    expect(scanOne("src/f/cycle-control.tsx", columns(lines, `[a, <LocalForm key="x" />]`))[key("src/f/cycle-control.tsx")]).toBe(1);
    expect(scanOne(rel, columns(lines, `a`))[key(rel)]).toBeUndefined();
  });

  it("stated limits: array method calls and spread attributes are not read", () => {
    const local = [`function LocalForm() { return null; }`];
    // The element itself, given in place, is a finding, so the scan reads these modules.
    expect(scanOne("src/f/limit-control.tsx", columns(local, `<LocalForm />`))[key("src/f/limit-control.tsx")]).toBe(1);
    const concat = "src/f/limit-concat.tsx";
    expect(scanOne(concat, columns(local, `[].concat(<LocalForm />)`))[key(concat)]).toBeUndefined();
    const map = "src/f/limit-map.tsx";
    expect(scanOne(map, columns(local, `[1].map((i) => <LocalForm key={i} />)`))[key(map)]).toBeUndefined();
    const spread = "src/f/limit-spread-attribute.tsx";
    const text = [`import { ConnectorSetupColumns } from "${COLUMNS}";`, ...local, `export const v = <ConnectorSetupColumns {...{ fields: <LocalForm /> }} aside={null} />;`, ""].join("\n");
    expect(scanOne(spread, text)[key(spread)]).toBeUndefined();
  });
});

describe("T-A8 class 4 — names resolve as the language binds them (cinatra#3968)", () => {
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const head = [
    `import { ConnectorSetupColumns } from "${COLUMNS}";`,
    `import { ExampleSchemaForm } from "@/components/example-schema-form";`,
    `function LocalForm() { return null; }`,
  ];
  // The outer constant holds an application element; each inner binding of the same name does not.
  const outer = `const content = <LocalForm />;`;
  const el = (fields) => `<ConnectorSetupColumns fields={${fields}} aside={null} />`;
  const cases = [
    ["the plain same-scope constant", true, [outer, `export const v = ${el("content")};`]],
    ["a var in a class static block (the reviewer's first case)", false, [outer, `export class K { static { var content = null; void ${el("content")}; } }`]],
    ["a named function expression (the reviewer's second case)", false, [outer, `export const build = function content() { return ${el("content && null")}; };`]],
    ["a named class expression", false, [outer, `export const K = class content { m() { return ${el("content")}; } };`]],
    ["a catch clause variable", false, [outer, `export function f() { try { return null; } catch (content) { return ${el("content")}; } }`]],
    ["a for-of head", false, [outer, `export function f() { for (const content of [null]) { return ${el("content")}; } return null; }`]],
    ["a parameter", false, [outer, `export function f(content) { return ${el("content")}; }`]],
    ["a parameter default that refers to an earlier parameter", false, [outer, `export function f(content = null, view = ${el("content")}) { return view; }`]],
    ["a hoisted inner function declaration", false, [outer, `export function f() { const v = ${el("content")}; return v; function content() { return null; } }`]],
    ["an import shadowed by a local", false, [`export function f(ExampleSchemaForm) { return ${el("<ExampleSchemaForm />")}; }`]],
  ];

  it.each(cases)("%s: followed only when the name is the application element (finding: %s)", (_name, finding, lines) => {
    const rel = "src/s/view.tsx";
    const found = scanFixture({ [rel]: [...head, ...lines, ""].join("\n") }).setup ?? {};
    // The control module, the same head with the element given in place, is always a finding.
    const control = "src/s/control.tsx";
    const controlFound = scanFixture({ [control]: [...head, `export const v = ${el("<LocalForm />")};`, ""].join("\n") }).setup ?? {};
    expect(controlFound[`${control} :: setup :: ConnectorSetupColumns`]).toBe(1);
    expect(found[`${rel} :: setup :: ConnectorSetupColumns`]).toBe(finding ? 1 : undefined);
  });

  it("a name with a type or overload signatures of the same name is still followed; a value name declared twice is not", () => {
    const typed = "src/s/typed.tsx";
    const typedText = [...head, `type content = unknown;`, outer, `export const v = ${el("content")};`, ""].join("\n");
    expect((scanFixture({ [typed]: typedText }).setup ?? {})[`${typed} :: setup :: ConnectorSetupColumns`]).toBe(1);
    const overloaded = "src/s/overloaded.tsx";
    const overloadedText = [...head, `function Pick(): null;`, `function Pick() { return null; }`, `export const v = ${el("<Pick />")};`, ""].join("\n");
    expect((scanFixture({ [overloaded]: overloadedText }).setup ?? {})[`${overloaded} :: setup :: ConnectorSetupColumns`]).toBe(1);
    const twice = "src/s/twice.jsx";
    const twiceText = [...head, `function Form() { return null; }`, `function Form() { return null; }`, `export const v = ${el("<Form />")};`, ""].join("\n");
    expect((scanFixture({ [twice]: twiceText }).setup ?? {})[`${twice} :: setup :: ConnectorSetupColumns`]).toBeUndefined();
  });

  it("stated limit: a registry reached through an alias is not read; the direct registry is", () => {
    const direct = "src/s/registry-direct.tsx";
    const directText = [...head, `const Parts = { Form: LocalForm };`, `export const v = ${el("<Parts.Form />")};`, ""].join("\n");
    expect((scanFixture({ [direct]: directText }).setup ?? {})[`${direct} :: setup :: ConnectorSetupColumns`]).toBe(1);
    const alias = "src/s/registry-alias.tsx";
    const aliasText = [...head, `const Registry = { Form: LocalForm };`, `const Parts = Registry;`, `export const v = ${el("<Parts.Form />")};`, ""].join("\n");
    expect((scanFixture({ [alias]: aliasText }).setup ?? {})[`${alias} :: setup :: ConnectorSetupColumns`]).toBeUndefined();
  });
});

describe("test of record: the application border floor over the real tree", () => {
  let committed;
  let live;
  let vocabulary;

  beforeAll(() => {
    // Fail closed on an absent tree: never skip, never a vacuous pass.
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    const expected = Object.keys(pkg.cinatra?.devExtensions ?? {}).length;
    const found = discoverExtensionDirs(join(REPO_ROOT, "extensions")).length;
    expect(
      found,
      "extension tree must be cloned back (scripts/ci/sync-dev-extensions.mjs) before this suite",
    ).toBeGreaterThanOrEqual(expected);
    committed = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    vocabulary = loadClaimedTypeVocabulary(REPO_ROOT);
    const started = Date.now();
    live = scanApplicationBorder(REPO_ROOT, { vocabulary });
    console.log(`[application-border-gate test of record] scan took ${Date.now() - started} ms`);
  }, 120_000);

  for (const section of SECTIONS) {
    it(`${section}: no new finding (a new key or a grown count fails, naming it)`, () => {
      expect(diffGrown(sectionCounts(committed, section), live[section])).toEqual([]);
    });

    it(`${section}: no stale floor entry (a fallen count fails until the floor is ratcheted down)`, () => {
      expect(diffShrunk(sectionCounts(committed, section), live[section])).toEqual([]);
    });
  }

  it("the sections are exactly classes 1, 3 and 4 (class 2 is removed, cinatra#5060)", () => {
    expect(SECTIONS).toEqual(["types", "ceilings", "setup"]);
    expect(Object.keys(committed.setup ?? {}).length).toBeGreaterThan(0);
    expect(committed.names).toBeUndefined();
  });

  it("every floor entry names the extension that will own the code", () => {
    expect(ownerProblems(committed)).toEqual([]);
  });

  it("every floor entry carries a valid count", () => {
    expect(countProblems(committed)).toEqual([]);
  });

  it("the CMS snapshot capture left the class 3 ceilings with its module (cinatra#3862)", () => {
    // Built from parts so that this file does not name the retired module
    // (src/lib/__tests__/cms-snapshot-writer-retired-3862.test.ts reads the JS,
    // TS and JSON files under src/, packages/, scripts/ and config/, except
    // inside directories named node_modules, .next, dist, build, coverage or
    // .turbo).
    const writer = "src/lib/artifacts/" + "cms-content-snapshot" + "-capture.ts";
    expect(committed.ceilings[writer]).toBeUndefined();
  });

  it("every class 4 module is a subpath the SDK package exports", () => {
    const modules = gate.CONNECTOR_SETUP_PAGE_MODULES ?? [];
    expect(modules.length).toBeGreaterThan(0);
    const sdk = JSON.parse(readFileSync(join(REPO_ROOT, "packages", "sdk-ui", "package.json"), "utf8"));
    for (const specifier of modules) {
      expect(specifier.startsWith(`${sdk.name}/`), specifier).toBe(true);
      expect(sdk.exports[`.${specifier.slice(sdk.name.length)}`], specifier).toBeTypeOf("string");
    }
  });

  it("the vocabulary holds more than zero claimed ids", () => {
    expect(vocabulary.ids.size).toBeGreaterThan(0);
  });
});
