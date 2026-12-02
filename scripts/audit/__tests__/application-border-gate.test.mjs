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
//        the SDK's setup-page modules (cinatra#3968).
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
});

describe("T-A6 class 4 — application code draws a connector's setup page (cinatra#3968)", () => {
  const PAGE = "@cinatra-ai/sdk-ui/connector-setup-page";
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const files = {
    // The application draws the setup form of a made-up connector inside the SDK page shell.
    "src/components/example-setup.tsx": [
      `import { ConnectorSetupPage } from "${PAGE}";`,
      `import { ExampleSchemaForm } from "@/components/example-schema-form";`,
      `export function ExampleSetup() {`,
      `  return <ConnectorSetupPage title="Example">{<ExampleSchemaForm />}</ConnectorSetupPage>;`,
      `}`,
      "",
    ].join("\n"),
    // The fields column filled by a call of the module, through an alias.
    "src/components/example-columns.tsx": [
      `import { ConnectorSetupColumns as Columns } from "${COLUMNS}";`,
      `export function ExampleColumns(p: { rows: string[] }) {`,
      `  const renderRows = (rows: string[]) => rows.map((r) => <p key={r}>{r}</p>);`,
      `  return <Columns conformanceId="connector-setup" fields={renderRows(p.rows)} aside={null} />;`,
      `}`,
      "",
    ].join("\n"),
    // Through a same-module constant and a namespace import.
    "src/app/example/indirect.tsx": [
      `import * as Setup from "${COLUMNS}";`,
      `import { ExampleSchemaForm } from "@/components/example-schema-form";`,
      `export function Indirect() {`,
      `  const body = (<ExampleSchemaForm />);`,
      `  return <Setup.ConnectorSetupColumns conformanceId="connector-setup" fields={body} aside={null} />;`,
      `}`,
      "",
    ].join("\n"),
    // The error state: no setup content.
    "src/app/example/error-state.tsx": [
      `import { ConnectorSetupColumns } from "${COLUMNS}";`,
      `export function ErrorState() {`,
      `  return <ConnectorSetupColumns conformanceId="connector-setup" state="error" fields={null} aside={null} />;`,
      `}`,
      "",
    ].join("\n"),
    // The connector's own page, loaded at run time, in the fields column.
    "src/app/example/loaded.tsx": [
      `import { ConnectorSetupColumns } from "${COLUMNS}";`,
      `export async function Loaded(p: { load: () => Promise<{ default: () => null }> }) {`,
      `  const mod = await p.load();`,
      `  const LoadedPage = mod.default;`,
      `  const page = (<LoadedPage />);`,
      `  return <ConnectorSetupColumns conformanceId="connector-setup" fields={page} aside={null} />;`,
      `}`,
      "",
    ].join("\n"),
    // An element of another module with a `fields` attribute.
    "src/app/example/other.tsx": [
      `import { Columns } from "@/components/example-layout";`,
      `import { ExampleSchemaForm } from "@/components/example-schema-form";`,
      `export function Other() { return <Columns fields={<ExampleSchemaForm />} />; }`,
      "",
    ].join("\n"),
    // A test file is exempt.
    "src/components/__tests__/example-setup.test.tsx": [
      `import { ConnectorSetupPage } from "${PAGE}";`,
      `export const t = <ConnectorSetupPage title="t"><div /></ConnectorSetupPage>;`,
      "",
    ].join("\n"),
  };
  const live = scanFixture(files);

  it("the SDK page shell given an element the application draws is a new setup key, and the check refuses it", () => {
    expect(live.setup?.["src/components/example-setup.tsx :: setup :: ConnectorSetupPage"]).toBe(1);
    expect(diffGrown({}, live.setup ?? {})).toContain(
      "src/components/example-setup.tsx :: setup :: ConnectorSetupPage (0 -> 1)",
    );
  });

  it("the fields column filled by the module's own call is keyed by the SDK export name, also through an alias", () => {
    expect(live.setup?.["src/components/example-columns.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
  });

  it("content reached through a same-module constant and a namespace import is read", () => {
    expect(live.setup?.["src/app/example/indirect.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
  });

  it("an empty fields column, a page loaded at run time, another module's element and a test file yield no setup key", () => {
    expect(Object.keys(live.setup ?? {}).sort()).toEqual([
      "src/app/example/indirect.tsx :: setup :: ConnectorSetupColumns",
      "src/components/example-columns.tsx :: setup :: ConnectorSetupColumns",
      "src/components/example-setup.tsx :: setup :: ConnectorSetupPage",
    ]);
  });

  it("a setup module element also counts inside a module that holds no claimed type id, and adds no ceiling", () => {
    expect(live.ceilings).toEqual({});
  });

  it("a new setup key is never admitted by the vocabulary-born admission", () => {
    const owner = "@example-org/example-connector";
    const key = "src/components/example-setup.tsx :: setup :: ConnectorSetupPage";
    const base = { types: {}, ceilings: {}, setup: {} };
    const committed = { types: {}, ceilings: {}, setup: { [key]: { count: 1, owner } } };
    expect(baseGrowth(base, committed, { isUnchangedAtBase: () => true })).toEqual([`setup: ${key} (0 -> 1)`]);
    const grown = { types: {}, ceilings: {}, setup: { [key]: 1 } };
    expect(() => writeBaselineDoc(base, grown, { isUnchangedAtBase: () => true })).toThrow(/GROWN/);
  });

  it("a setup section the base floor does not hold yet is introduced without a constraint", () => {
    const key = "src/components/example-setup.tsx :: setup :: ConnectorSetupPage";
    const committed = { types: {}, ceilings: {}, setup: { [key]: { count: 1, owner: "x" } } };
    expect(baseGrowth({ types: {}, ceilings: {} }, committed, { isUnchangedAtBase: () => false })).toEqual([]);
    const written = writeBaselineDoc({ types: {}, ceilings: {} }, { types: {}, ceilings: {}, setup: { [key]: 1 } }, {
      isUnchangedAtBase: () => false,
    });
    expect(written.setup?.[key]).toEqual({ count: 1, owner: UNASSIGNED_OWNER });
  });
});

describe("T-A7 class 4 — every content prop the SDK renders, run-time loaders, empty strings (cinatra#3968)", () => {
  const PAGE = "@cinatra-ai/sdk-ui/connector-setup-page";
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const form = `import { ExampleSchemaForm } from "@/components/example-schema-form";`;
  const module = (imports, body) => [...imports, `export function View() {`, `  return ${body};`, `}`, ""].join("\n");
  const files = {
    "src/x/page-children-attribute.tsx": module([`import { ConnectorSetupPage } from "${PAGE}";`, form], `<ConnectorSetupPage title="t" children={<ExampleSchemaForm />} />`),
    "src/x/page-actions.tsx": module([`import { ConnectorSetupPage } from "${PAGE}";`, form], `<ConnectorSetupPage title="t" actions={<ExampleSchemaForm />}>{null}</ConnectorSetupPage>`),
    "src/x/columns-aside.tsx": module([`import { ConnectorSetupColumns } from "${COLUMNS}";`, form], `<ConnectorSetupColumns fields={null} aside={<ExampleSchemaForm />} />`),
    "src/x/columns-factory.tsx": module(
      [`import { ConnectorSetupColumns } from "${COLUMNS}";`, `import { makeForm } from "@/components/example-form-factory";`, `const Made = makeForm();`],
      `<ConnectorSetupColumns fields={<Made />} aside={null} />`,
    ),
    "src/x/columns-text.tsx": module([`import { ConnectorSetupColumns } from "${COLUMNS}";`], `<ConnectorSetupColumns fields={"x"} aside={null} />`),
    "src/x/columns-lazy.tsx": module(
      [
        `import { lazy } from "react";`,
        `import { ConnectorSetupColumns } from "${COLUMNS}";`,
        `declare const entry: { load: () => Promise<{ default: () => null }> };`,
        `const Loaded = lazy(async () => { const mod = await entry.load(); return { default: mod.default }; });`,
      ],
      `<ConnectorSetupColumns fields={<Loaded />} aside={null} />`,
    ),
    "src/x/columns-lazy-literal.tsx": module(
      [`import { lazy } from "react";`, `import { ConnectorSetupColumns } from "${COLUMNS}";`, `const Own = lazy(() => import("@/components/example-schema-form"));`],
      `<ConnectorSetupColumns fields={<Own />} aside={null} />`,
    ),
    "src/x/columns-empty-literal.tsx": module([`import { ConnectorSetupColumns } from "${COLUMNS}";`], `<ConnectorSetupColumns fields="" aside={null} />`),
    "src/x/columns-blank-braces.tsx": module([`import { ConnectorSetupColumns } from "${COLUMNS}";`], `<ConnectorSetupColumns fields={" "} aside={\`\`} />`),
  };
  const live = scanFixture(files);
  const key = (file, name) => `src/x/${file}.tsx :: setup :: ${name}`;

  it("a children attribute of the page shell with content the application draws is refused", () => {
    expect(live.setup?.[key("page-children-attribute", "ConnectorSetupPage")]).toBe(1);
  });

  it("the page shell's header actions with content the application draws are refused", () => {
    expect(live.setup?.[key("page-actions", "ConnectorSetupPage")]).toBe(1);
  });

  it("the status column of the columns with content the application draws is refused", () => {
    expect(live.setup?.[key("columns-aside", "ConnectorSetupColumns")]).toBe(1);
  });

  it("a component an ordinary factory call returns is application content and is refused", () => {
    expect(live.setup?.[key("columns-factory", "ConnectorSetupColumns")]).toBe(1);
  });

  it("a text value in braces is content and is refused", () => {
    expect(live.setup?.[key("columns-text", "ConnectorSetupColumns")]).toBe(1);
  });

  it("a component made from a loader that names no module (run time) is not refused", () => {
    expect(live.setup?.[key("columns-lazy", "ConnectorSetupColumns")]).toBeUndefined();
    expect(live.setup?.[key("columns-factory", "ConnectorSetupColumns")]).toBe(1);
  });

  it("a component made from a loader that imports a named module is application content and is refused", () => {
    expect(live.setup?.[key("columns-lazy-literal", "ConnectorSetupColumns")]).toBe(1);
  });

  it("an empty string attribute and blank strings in braces are no content", () => {
    expect(live.setup?.[key("columns-empty-literal", "ConnectorSetupColumns")]).toBeUndefined();
    expect(live.setup?.[key("columns-blank-braces", "ConnectorSetupColumns")]).toBeUndefined();
    expect(live.setup?.[key("columns-text", "ConnectorSetupColumns")]).toBe(1);
  });
});

describe("T-A8 class 4 — the content and component principles (cinatra#3968, review round 2)", () => {
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const head = `import { ConnectorSetupColumns } from "${COLUMNS}";`;
  const form = `import { ExampleSchemaForm } from "@/components/example-schema-form";`;
  const module = (lines, fields) =>
    [head, ...lines, `export function View(p: { schema: string; ready: boolean }) {`, `  return <ConnectorSetupColumns fields={${fields}} aside={null} />;`, `}`, ""].join("\n");
  const files = {
    "src/y/factory-with-argument.tsx": module(
      // `schema` is a name the module does not bind, as a parameter of an enclosing scope would be.
      [`import { makeForm } from "@/components/example-form-factory";`, `const Made = makeForm(schema);`],
      `<Made />`,
    ),
    "src/y/member-loader.tsx": module(
      [`import { lazy } from "react";`, `declare const entry: { load: () => Promise<{ default: () => null }> };`, `const Loaded = lazy(entry.load);`],
      `<Loaded />`,
    ),
    "src/y/call-loader.tsx": module(
      [
        `import { lazy } from "react";`,
        `declare function loaderFor(slug: string): () => Promise<{ default: () => null }>;`,
        `const Loaded = lazy(loaderFor("example"));`,
      ],
      `<Loaded />`,
    ),
    "src/y/registry.tsx": module([form, `const Parts = { Form: ExampleSchemaForm };`], `<Parts.Form />`),
    "src/y/negated-boolean.tsx": module([], `!p.ready`),
    "src/y/memo-wrapper.tsx": module([form, `import { memo } from "react";`, `const Wrapped = memo(ExampleSchemaForm);`], `<Wrapped />`),
    "src/y/prop-value.tsx": module([], `p.schema`),
    "src/y/markup.tsx": module([], `<input name="example" />`),
  };
  const live = scanFixture(files);
  const key = (file) => `src/y/${file}.tsx :: setup :: ConnectorSetupColumns`;

  it("a component an application factory returns for an argument is application content and is refused", () => {
    expect(live.setup?.[key("factory-with-argument")]).toBe(1);
  });

  it("a component made from a member loader (run time) is not refused", () => {
    expect(live.setup?.[key("member-loader")]).toBeUndefined();
    expect(live.setup?.[key("call-loader")]).toBeUndefined();
    expect(live.setup?.[key("factory-with-argument")]).toBe(1);
  });

  it("a component reached through a same-module registry is application content and is refused", () => {
    expect(live.setup?.[key("registry")]).toBe(1);
  });

  it("a boolean of any form, and a prop, is no content", () => {
    expect(live.setup?.[key("negated-boolean")]).toBeUndefined();
    expect(live.setup?.[key("prop-value")]).toBeUndefined();
    expect(live.setup?.[key("registry")]).toBe(1);
  });

  it("markup the module writes itself is application content and is refused", () => {
    expect(live.setup?.[key("markup")]).toBe(1);
  });

  it("an application component wrapped by a library call is application content and is refused", () => {
    expect(live.setup?.[key("memo-wrapper")]).toBe(1);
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
