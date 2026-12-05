// agent-extension-ui-imports-gate tests (cinatra#4532).
//
// The gate module is imported inside each test, so a checkout without it fails
// every case by an assertion rather than failing to load. The fixture packs
// live under a temporary directory, in an `example-org` scope folder; each is
// a git repository of its own, and the locks pin each to a commit, as the CI
// clone makes them. The last block is the TEST OF RECORD: it runs the gate's
// own scan over the real pinned tree and holds the committed list against it,
// and on a pull request's run the list against the base, so the root suite
// refuses a new or stale item on every pull request.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { NO_PULL_REQUEST_RUN, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = resolve(HERE, "..", "..", "..");
const GATE_SOURCE = join(HERE, "..", "agent-extension-ui-imports-gate.mjs");
const CODE_GATE_SOURCE = join(HERE, "..", "agent-extension-code-gate.mjs");
const RULES_SOURCE = join(HERE, "..", "..", "extensions", "lib", "conformance-rules.mjs");
const RECORD_TIMEOUT = 120_000;
const FIXTURE_TIMEOUT = 60_000;

async function gate() {
  try {
    return await import("../agent-extension-ui-imports-gate.mjs");
  } catch (err) {
    expect.fail(`the agent extension UI imports gate module does not load: ${err?.message ?? err}`);
  }
}

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const commitAll = (cwd, msg) => {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-qm", msg, "--allow-empty");
  return git(cwd, "rev-parse", "HEAD").trim();
};

const LOCKS = ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"];
const packDir = (root, dir) => join(root, "extensions", "example-org", dir);

/** Point the lock entry of `name` at `sha`. */
function pin(root, name, sha) {
  for (const f of LOCKS) {
    const lock = JSON.parse(readFileSync(join(root, f), "utf8"));
    for (const p of lock.packages) if (p.packageName === name) p.resolvedSha = sha;
    writeJson(join(root, f), lock);
  }
}
/** Commit everything in the pack at `dir` and pin `name` to that commit. */
const repin = (root, dir, name) => pin(root, name, commitAll(packDir(root, dir), "change"));

/** packs: dir -> { packageJson, files: { rel: text } }, each committed in its own git repository and pinned to that commit. */
function makeRoot(packs) {
  const root = mkdtempSync(join(tmpdir(), "agent-extension-ui-imports-"));
  temps.push(root);
  const shas = new Map();
  for (const [dir, pack] of Object.entries(packs)) {
    const base = packDir(root, dir);
    writeJson(join(base, "package.json"), pack.packageJson);
    for (const [rel, text] of Object.entries(pack.files ?? {})) writeFile(join(base, rel), text);
    git(base, "init", "-q");
    shas.set(pack.packageJson.name, commitAll(base, "pin"));
  }
  const names = [...shas.keys()];
  const entry = (packageName) => ({ packageName, resolvedSha: shas.get(packageName) });
  const [first, ...rest] = names;
  writeJson(join(root, LOCKS[0]), { packages: [entry(first)] });
  writeJson(join(root, LOCKS[1]), { packages: rest.map(entry) });
  writeJson(join(root, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries(names.map((n) => [n, "https://example.invalid/x.git"])) } });
  writeFile(join(root, ".gitignore"), "extensions/\n");
  return root;
}

const NO_BASE = { GITHUB_EVENT_NAME: "", GITHUB_BASE_REF: "", AGENT_EXTENSION_UI_IMPORTS_BASE: "" };
/** Run the gate's command line in-process; `{ status, out }` with every line it printed. */
function run(m, root, args = [], env = {}) {
  const lines = [];
  const out = { log: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) };
  const status = m.main([...args, "--repo-root", root], { env: { ...NO_BASE, ...env }, out });
  return { status, out: `${lines.join("\n")}\n` };
}
const writeList = (m, root, items) => writeFile(join(root, m.LIST_REL), m.listDocument(items));

const READ = "@example-org/read-agent";
const SKILL = "@example-org/pick-skill";
const WORKFLOW = "@example-org/post-workflow";
const NOTE_ARTIFACT = "@example-org/note-artifact";
const CONNECTOR = "@example-org/mail-connector";
const OAS_CONNECTOR = "@example-org/oas-connector";

const REACT_VIEW = 'import { createElement } from "react"; export const view = () => createElement("div", null);\n';
const TYPES_ONLY = 'import type { ReactNode } from "react"; export type { Props } from "@cinatra-ai/sdk-ui/types"; export type Slot = ReactNode;\n';
const NOT_STATIC = "export const load = () => import(\"react\"); const r = require(\"react-dom\"); const s = 'import x from \"react\"'; export { r, s }; // import \"react\"\n";
const BROKEN = 'import { from "react";\n';

const impPacks = () => ({
  "read-agent": {
    packageJson: { name: READ, cinatra: { kind: "agent" } },
    files: {
      "README.md": "#\n",
      "cinatra/oas.json": "{}\n",
      // Items: a plain .ts file written with createElement; type-only declarations.
      "src/view.ts": REACT_VIEW,
      "src/types.ts": TYPES_ONLY,
      // Not items: dynamic import(), require(), text in a string or a comment; a test file; a declaration file.
      "src/dynamic.ts": NOT_STATIC,
      "src/view.test.ts": 'import "react";\n',
      "src/ui.d.ts": 'import "react";\n',
    },
  },
  "pick-skill": {
    packageJson: { name: SKILL, cinatra: { kind: "skill" } },
    files: {
      "SKILL.md": "# pick\n",
      "scripts/serve.mjs": 'export * from "react-dom/server"; import "@cinatra-ai/design-primitives/styles.css"; import React from "react"; import { useState } from "react"; export { React, useState };\n',
      "src/panel.tsx": 'import { Card } from "@cinatra-ai/design-primitives"; export const P = () => <Card />;\n',
      // Look-alike specifiers are not UI packages.
      "src/plain.js": 'import md from "react-markdown"; import t from "@types/react"; import p from "preact"; import k from "@cinatra-ai/sdk-ui-kit"; import l from "./react"; import d from "react-dom-x"; import e from "@cinatra-ai/design-primitives-extra"; export { md, t, p, k, l, d, e };\n',
    },
  },
  "post-workflow": {
    packageJson: { name: WORKFLOW, cinatra: { kind: "workflow" } },
    files: { "lib/view.jsx": 'import React from "react"; export default () => <div />;\n', "lib/step.cjs": 'const React = require("react"); module.exports = React;\n' },
  },
  // Another kind's pack is not read, not even a file that does not parse.
  "note-artifact": { packageJson: { name: NOTE_ARTIFACT, cinatra: { kind: "artifact" } }, files: { "src/card.tsx": 'import React from "react"; export const C = () => <div />;\n', "src/broken.ts": BROKEN } },
  "mail-connector": { packageJson: { name: CONNECTOR, cinatra: { kind: "connector" } }, files: { "src/setup.ts": 'import "react";\n', "src/broken.ts": BROKEN } },
  // A connector whose pinned tree holds `cinatra/oas.json` is an agent by the code gate's own rule.
  "oas-connector": { packageJson: { name: OAS_CONNECTOR, cinatra: { kind: "connector" } }, files: { "cinatra/oas.json": "{}\n", "src/w.mts": 'import { jsx } from "react/jsx-runtime"; export { jsx };\n' } },
});
const IMP_ITEMS = () => ({
  [OAS_CONNECTOR]: { count: 1, items: ["src/w.mts -> react/jsx-runtime"] },
  [SKILL]: { count: 4, items: ["scripts/serve.mjs -> @cinatra-ai/design-primitives/styles.css", "scripts/serve.mjs -> react", "scripts/serve.mjs -> react-dom/server", "src/panel.tsx -> @cinatra-ai/design-primitives"] },
  [WORKFLOW]: { count: 1, items: ["lib/view.jsx -> react"] },
  [READ]: { count: 3, items: ["src/types.ts -> @cinatra-ai/sdk-ui/types", "src/types.ts -> react", "src/view.ts -> react"] },
});
const IMP_SUMMARY = /9 uiImports in 4 package\(s\) over 6 pinned package\(s\)/;

describe("the rule", () => {
  it("reads a static import or re-export declaration, type-only too, whose specifier is a UI package of the dependency rule or a subpath of one; nothing else", async () => {
    const m = await gate();
    expect(m.uiImportSpecifiers, "the gate has no uiImportSpecifiers").toBeTypeOf("function");
    const specs = (text, rel = "src/a.tsx") => m.uiImportSpecifiers(rel, text);

    // Every static form counts, type-only included; each specifier once per file; sorted.
    const forms = [
      'import React from "react";',
      'import * as R from "react";',
      "import { createRoot } from 'react-dom/client';",
      'import "@cinatra-ai/design-primitives/styles.css";',
      'export { Button } from "@cinatra-ai/sdk-ui";',
      'export * from "react/jsx-runtime";',
      'export * as dp from "@cinatra-ai/design-primitives";',
      'import type { FC } from "react";',
      'import { type ReactNode } from "react";',
      'export type { Props } from "@cinatra-ai/sdk-ui/field-renderer-props";',
      'import json from "react-dom" with { type: "json" };',
    ].join("\n");
    expect(specs(forms)).toEqual(["@cinatra-ai/design-primitives", "@cinatra-ai/design-primitives/styles.css", "@cinatra-ai/sdk-ui", "@cinatra-ai/sdk-ui/field-renderer-props", "react", "react-dom", "react-dom/client", "react/jsx-runtime"]);
    expect(specs('import type { FC } from "react";\nexport type X = FC;\n', "src/types.ts")).toEqual(["react"]);

    // Not read: dynamic import(), require(), `import = require`, text in strings, templates and comments, look-alike names, relative paths, JSX without an import.
    const notRead = [
      'const a = await import("react");',
      'const b = require("react-dom");',
      "const c = `import x from \"react\"`;",
      "const d = 'export * from \"@cinatra-ai/sdk-ui\"';",
      '// import "react";',
      '/* import "react-dom"; */',
      'import md from "react-markdown";',
      'import t from "@types/react";',
      'import p from "preact";',
      'import k from "@cinatra-ai/sdk-ui-kit";',
      'import e from "@cinatra-ai/design-primitives-extra";',
      'import r from "./react";',
      'import q from "../react-dom";',
      'import u from "React";',
      "export { md, t, p, k, e, r, q, u };",
      "export const V = () => <div />;",
    ].join("\n");
    expect(specs(notRead)).toEqual([]);
    expect(specs('import R = require("react");\nexport = R;\n', "src/a.ts")).toEqual([]);
  });

  it("uses the one list of the dependency rule: UI_PACKAGES of the shared conformance rules, typed once there and never in this gate or the code gate", async () => {
    const m = await gate();
    expect(m.isUiSpecifier, "the gate has no isUiSpecifier").toBeTypeOf("function");
    const code = await import("../agent-extension-code-gate.mjs");
    const rules = await import("../../extensions/lib/conformance-rules.mjs");
    expect(code.UI_PACKAGES).toBe(rules.UI_PACKAGES);
    for (const name of rules.UI_PACKAGES) {
      expect(m.isUiSpecifier(name), name).toBe(true);
      expect(m.isUiSpecifier(`${name}/sub/path`), name).toBe(true);
      expect(m.isUiSpecifier(`${name}-x`), name).toBe(false);
    }
    const source = readFileSync(GATE_SOURCE, "utf8");
    const codeSource = readFileSync(CODE_GATE_SOURCE, "utf8");
    const rulesSource = readFileSync(RULES_SOURCE, "utf8");
    for (const name of rules.UI_PACKAGES) {
      expect(source.includes(`"${name}"`), `${name} is typed in the UI imports gate`).toBe(false);
      expect(codeSource.includes(`"${name}"`), `${name} is typed in the code gate`).toBe(false);
      expect(rulesSource.split(`"${name}"`).length - 1, `${name} is typed more than once in the shared rules`).toBe(1);
    }
    // The role-pack decision, the test-file predicate and the parse come from the shared rules; the pinned-tree reading from the code gate.
    expect(source).toMatch(/import \{[^}]*\bisRolePack\b[^}]*\buiImportSpecifiers\b[^}]*\} from "\.\.\/extensions\/lib\/conformance-rules\.mjs"/s);
    expect(m.uiImportSpecifiers).toBe(rules.uiImportSpecifiers);
  });

  it("parses by the file kind, and a file that does not parse is a scanner error naming it", async () => {
    const m = await gate();
    expect(m.uiImportSpecifiers, "the gate has no uiImportSpecifiers").toBeTypeOf("function");
    const specs = (text, rel) => m.uiImportSpecifiers(rel, text);
    for (const rel of ["src/a.tsx", "src/a.jsx", "src/a.js", "src/a.mjs"]) expect(specs('import React from "react"; export const V = () => <div />;\n', rel), rel).toEqual(["react"]);
    for (const rel of ["src/a.ts", "src/a.mts", "src/a.cts"]) expect(() => specs("export const V = () => <div />;\n", rel), rel).toThrow(/does not parse/);
    expect(() => m.uiImportSpecifiers("src/broken.ts", BROKEN, "pack/src/broken.ts at the pinned commit abc")).toThrow(
      /^pack\/src\/broken\.ts at the pinned commit abc does not parse \(.+ at 1:\d+\); the check fails closed$/,
    );
    expect(() => specs("import {\n", "src/x.js")).toThrow(m.ScannerError);
  });

  it("reads the code kinds, no declaration file and no test file by the code gate's own predicate; the case of the extension aside", async () => {
    const m = await gate();
    expect(m.isUiImportFile, "the gate has no isUiImportFile").toBeTypeOf("function");
    for (const rel of ["a.ts", "src/a.tsx", "a.mts", "a.cts", "lib/a.js", "a.jsx", "a.mjs", "a.cjs", "src/A.TS", "src/__tests__/helper.ts", "test/helper.mjs", "src/a.d.tsx", "src/d.ts", "src/a.tests.ts"]) {
      expect(m.isUiImportFile(rel), rel).toBe(true);
    }
    for (const rel of ["a.d.ts", "src/a.d.mts", "src/a.d.cts", "src/styles.d.css.ts", "src/A.D.TS", "src/a.test.ts", "src/a.spec.tsx", "a.test.mjs", "a.json", "a.md", "a.css", "a.vue", "a.svelte", "a.ts.bak", "a", "ts", "src/a.mtsx"]) {
      expect(m.isUiImportFile(rel), rel).toBe(false);
    }
  });

  it("names no package of today: no key or file of the real list appears in the gate's source", async () => {
    const m = await gate();
    const listPath = join(REAL_ROOT, m.LIST_REL);
    expect(existsSync(listPath), "the real list exists").toBe(true);
    const list = m.parseList(readFileSync(listPath, "utf8"));
    const source = readFileSync(GATE_SOURCE, "utf8");
    for (const [key, entry] of Object.entries(list)) {
      expect(source.includes(key), key).toBe(false);
      for (const item of entry.items) expect(source.includes(item.slice(0, item.indexOf(" -> "))), item).toBe(false);
    }
  });

  it("refuses a malformed list; a parsed list carries no prototype", async () => {
    const m = await gate();
    expect(m.parseList, "the gate has no parseList").toBeTypeOf("function");
    expect(() => m.parseList("{}")).toThrow(/no items object/);
    expect(() => m.parseList(JSON.stringify({ items: { a: { count: 2, items: ["x"] } } }))).toThrow(/not \{ count, items \}/);
    expect(() => m.parseList(JSON.stringify({ items: { a: { count: 1, items: [1] } } }))).toThrow(/not \{ count, items \}/);
    const parsed = m.parseList(JSON.stringify({ items: { __proto__: { count: 1, items: ["a"] }, b: { count: 1, items: ["b"] } } }));
    expect(Object.getPrototypeOf(parsed)).toBe(null);
  });
});

describe("the gate over a fixture tree", () => {
  it(
    "fails for a UI import of an agent, skill or workflow pack until it is recorded; other kinds' packs, test and declaration files, dynamic loads and links are not read",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(impPacks());
      writeList(m, root, {});
      const res = run(m, root);
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain(
        [
          "[agent-extension-ui-imports] FAIL — items the list does not hold (a code file of an agent, skill or workflow extension imports or re-exports no UI package):",
          "  + @example-org/oas-connector: src/w.mts -> react/jsx-runtime",
          "  + @example-org/pick-skill: scripts/serve.mjs -> @cinatra-ai/design-primitives/styles.css",
          "  + @example-org/pick-skill: scripts/serve.mjs -> react",
          "  + @example-org/pick-skill: scripts/serve.mjs -> react-dom/server",
          "  + @example-org/pick-skill: src/panel.tsx -> @cinatra-ai/design-primitives",
          "  + @example-org/post-workflow: lib/view.jsx -> react",
          "  + @example-org/read-agent: src/types.ts -> @cinatra-ai/sdk-ui/types",
          "  + @example-org/read-agent: src/types.ts -> react",
          "  + @example-org/read-agent: src/view.ts -> react",
          "",
        ].join("\n"),
      );
      expect(res.out).not.toMatch(/note-artifact|mail-connector|dynamic|view\.test|ui\.d\.ts|plain\.js|step\.cjs/);
      const report = run(m, root, ["--report"]);
      expect(report.status).toBe(0);
      expect(report.out).toMatch(IMP_SUMMARY);
      expect(report.out).toContain("  @example-org/pick-skill: 4\n    scripts/serve.mjs -> @cinatra-ai/design-primitives/styles.css\n");

      writeList(m, root, IMP_ITEMS());
      const ok = run(m, root);
      expect(ok.status, ok.out).toBe(0);
      expect(ok.out).toMatch(IMP_SUMMARY);

      // Not read: another kind's pack, a test or declaration file, a non-code file, a dynamic load; a link, even when its target text would not parse.
      for (const [dir, name, rel, text] of [
        ["note-artifact", NOTE_ARTIFACT, "src/more.ts", 'import "react";\n'],
        ["mail-connector", CONNECTOR, "src/more.ts", BROKEN],
        ["pick-skill", SKILL, "src/more.test.ts", BROKEN],
        ["pick-skill", SKILL, "src/more.d.ts", 'import "react";\n'],
        ["pick-skill", SKILL, "src/notes.md", 'import "react";\n'],
        ["pick-skill", SKILL, "src/panel.css", '@import "react";\n'],
        ["post-workflow", WORKFLOW, "lib/later.ts", 'export const later = () => import("react-dom");\n'],
      ]) {
        writeFile(join(packDir(root, dir), rel), text);
        repin(root, dir, name);
      }
      const skill = packDir(root, "pick-skill");
      symlinkSync("import {", join(skill, "src/alias.ts"));
      repin(root, "pick-skill", SKILL);
      const quiet = run(m, root);
      expect(quiet.status, quiet.out).toBe(0);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "reads the pinned commit only; a type-only re-export alone is an item; a code file that does not parse is a scanner error naming it; a gone item is stale; the list only shrinks",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(impPacks());
      writeList(m, root, IMP_ITEMS());
      expect(run(m, root).status).toBe(0);
      const skill = packDir(root, "pick-skill");

      // The pinned commit decides: a later commit counts only once the lock moves to it; the working tree and the index are never read.
      writeFile(join(skill, "src/late.ts"), 'import { flushSync } from "react-dom"; export { flushSync };\n');
      expect(run(m, root).status).toBe(0);
      git(skill, "add", "-A");
      expect(run(m, root).status).toBe(0);
      const lateSha = commitAll(skill, "late");
      expect(run(m, root).status).toBe(0);
      pin(root, SKILL, lateSha);
      const moved = run(m, root);
      expect(moved.status, moved.out).toBe(1);
      expect(moved.out).toMatch(/items the list does not hold[^\n]*\n {2}\+ @example-org\/pick-skill: src\/late\.ts -> react-dom\n/);
      // --write-baseline never adds an item to an existing list.
      const refused = run(m, root, ["--write-baseline"]);
      expect(refused.status, refused.out).toBe(1);
      expect(refused.out).toMatch(/REFUSING --write-baseline — the list only shrinks:\n {2}\+ @example-org\/pick-skill: src\/late\.ts -> react-dom\n/);

      // A type-only re-export alone is an item.
      writeFile(join(skill, "src/late.ts"), 'export type { FieldRendererProps } from "@cinatra-ai/sdk-ui/field-renderer-props";\n');
      repin(root, "pick-skill", SKILL);
      expect(run(m, root).out).toContain("  + @example-org/pick-skill: src/late.ts -> @cinatra-ai/sdk-ui/field-renderer-props\n");

      // A code file that does not parse is a scanner error that names it, never a pass; --report reads it too.
      writeFile(join(skill, "src/late.ts"), BROKEN);
      repin(root, "pick-skill", SKILL);
      const broken = run(m, root);
      expect(broken.status, broken.out).toBe(2);
      expect(broken.out).toMatch(/SCANNER ERROR — extensions\/example-org\/pick-skill\/src\/late\.ts at the pinned commit [0-9a-f]{40} does not parse \([^)]*\)/);
      expect(run(m, root, ["--report"]).status).toBe(2);

      // A recorded item that is gone is stale; --write-baseline shrinks the list.
      rmSync(join(skill, "src/late.ts"));
      rmSync(join(skill, "scripts/serve.mjs"));
      repin(root, "pick-skill", SKILL);
      const stale = run(m, root);
      expect(stale.status, stale.out).toBe(1);
      expect(stale.out).toContain(
        "recorded items that are gone (shrink the list: --write-baseline):\n  - @example-org/pick-skill: scripts/serve.mjs -> @cinatra-ai/design-primitives/styles.css\n  - @example-org/pick-skill: scripts/serve.mjs -> react\n  - @example-org/pick-skill: scripts/serve.mjs -> react-dom/server\n",
      );
      expect(run(m, root, ["--write-baseline"]).status).toBe(0);
      expect(m.parseList(readFileSync(join(root, m.LIST_REL), "utf8"))[SKILL]).toEqual({ count: 1, items: ["src/panel.tsx -> @cinatra-ai/design-primitives"] });
      expect(run(m, root).status).toBe(0);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "fails closed: a missing list, an unreadable list, a pinned pack that is not checked out, a manifest without a kind",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(impPacks());
      const missing = run(m, root);
      expect(missing.status, missing.out).toBe(2);
      expect(missing.out).toMatch(/SCANNER ERROR — scripts\/audit\/agent-extension-ui-imports-gate\.baseline\.json is missing/);
      for (const flag of ["--report", "--write-baseline"]) {
        const noList = run(m, root, [flag]);
        expect(noList.status, noList.out).toBe(2);
        expect(noList.out).toMatch(/is missing/);
        expect(existsSync(join(root, m.LIST_REL)), flag + " must not create the list").toBe(false);
      }
      writeFile(join(root, m.LIST_REL), "{ not json");
      const unreadable = run(m, root);
      expect(unreadable.status, unreadable.out).toBe(2);
      expect(unreadable.out).toMatch(/is not a readable list/);
      writeList(m, root, IMP_ITEMS());
      const workflow = packDir(root, "post-workflow");
      writeJson(join(workflow, "package.json"), { name: WORKFLOW });
      repin(root, "post-workflow", WORKFLOW);
      const kindless = run(m, root);
      expect(kindless.status, kindless.out).toBe(2);
      expect(kindless.out).toMatch(/the pinned pack @example-org\/post-workflow \(extensions\/example-org\/post-workflow\) has no readable cinatra\.kind/);
      const noTree = makeRoot(impPacks());
      writeList(m, noTree, IMP_ITEMS());
      rmSync(join(noTree, "extensions", "example-org", "post-workflow"), { recursive: true, force: true });
      const absent = run(m, noTree);
      expect(absent.status, absent.out).toBe(2);
      expect(absent.out).toMatch(/the pinned pack @example-org\/post-workflow is not checked out/);
    },
    FIXTURE_TIMEOUT,
  );
});

describe("the list against the base", () => {
  /** A fixture root that is a git repository of its own: `base` commits the given list (or none) and, with `withGate`, a stand-in of this script. */
  function baseRepo(m, { list, withGate = false }) {
    const root = makeRoot(impPacks());
    if (list) writeList(m, root, list);
    if (withGate) writeFile(join(root, m.GATE_REL), "// the gate\n");
    git(root, "init", "-q");
    const base = commitAll(root, "base");
    git(root, "update-ref", "refs/remotes/origin/main", base);
    return { root, base };
  }

  it(
    "a base that holds neither the list nor this script is the introducing change; a base with the script and no list fails closed; a base that cannot be read fails closed",
    async () => {
      const m = await gate();
      expect(m.checkListAgainstBase, "the gate has no checkListAgainstBase").toBeTypeOf("function");
      const { root } = baseRepo(m, {});
      writeList(m, root, IMP_ITEMS());
      commitAll(root, "seed the list");
      const seed = run(m, root, [], { ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" });
      expect(seed.status, seed.out).toBe(0);
      expect(seed.out).toMatch(/holds neither scripts\/audit\/agent-extension-ui-imports-gate\.baseline\.json nor scripts\/audit\/agent-extension-ui-imports-gate\.mjs — this change introduces the gate/);
      const nameless = run(m, root, [], { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "no-such-base-4532", FLOOR_BASE_FETCH: "0" });
      expect(nameless.status, nameless.out).toBe(1);
      expect(nameless.out).toMatch(/cannot be compared with the base[^\n]*Failing closed/);

      const gated = baseRepo(m, { withGate: true });
      writeList(m, gated.root, IMP_ITEMS());
      const closed = run(m, gated.root, [], { AGENT_EXTENSION_UI_IMPORTS_BASE: gated.base });
      expect(closed.status, closed.out).toBe(1);
      expect(closed.out).toMatch(/cannot be compared with the base[^\n]*Failing closed/);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "a list that holds an item the base does not hold fails, even when the tree has the item; no pull request and no base named compares with no base",
    async () => {
      const m = await gate();
      expect(m.checkRecord, "the gate exports checkRecord, the test of record's check").toBeTypeOf("function");
      const { root, base } = baseRepo(m, { list: IMP_ITEMS(), withGate: true });
      const workflow = packDir(root, "post-workflow");
      writeFile(join(workflow, "lib/more.js"), 'import "react-dom";\n');
      repin(root, "post-workflow", WORKFLOW);
      const grown = IMP_ITEMS();
      grown[WORKFLOW] = { count: 2, items: ["lib/more.js -> react-dom", "lib/view.jsx -> react"] };
      writeList(m, root, grown);
      const grew = run(m, root, [], { AGENT_EXTENSION_UI_IMPORTS_BASE: base });
      expect(grew.status, grew.out).toBe(1);
      expect(grew.out).toMatch(/GREW against the base[\s\S]*@example-org\/post-workflow: lib\/more\.js -> react-dom \(the base does not hold it\)/);

      commitAll(root, "head");
      const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" } });
      expect(pr.fresh).toEqual([]);
      expect(pr.stale).toEqual([]);
      expect(pr.guard.ok, pr.guard.lines.join("\n")).toBe(false);
      expect(pr.guard.status).toBe("grew");
      expect(pr.guard.growth).toEqual(["@example-org/post-workflow: lib/more.js -> react-dom (the base does not hold it)"]);
      const push = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...NO_PULL_REQUEST_RUN } });
      expect(push.guard.status).toBe("no-base");
      const unreadable = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "no-such-base-4532", FLOOR_BASE_FETCH: "0" } });
      expect(unreadable.guard.ok).toBe(false);
    },
    FIXTURE_TIMEOUT,
  );
});

// ---------------------------------------------------------------------------
// TEST OF RECORD: the real pinned tree against the committed list and, on a
// pull request's run (GITHUB_BASE_REF, GITHUB_EVENT_NAME), the list against the
// base: a list that grew against the base fails, a base that cannot be read
// fails. Without the extension tree it skips on a machine and fails in CI.
// ---------------------------------------------------------------------------

function realTreeEmpty() {
  const ext = join(REAL_ROOT, "extensions");
  if (!existsSync(ext)) return true;
  try {
    return readdirSync(ext).length === 0;
  } catch {
    return true;
  }
}
const REAL_TREE_EMPTY = realTreeEmpty();

describe("test of record", () => {
  it.skipIf(REAL_TREE_EMPTY && !process.env.CI)(
    "no agent, skill or workflow package imports a UI package beyond the committed list, and the list holds no stale item",
    async () => {
      const m = await gate();
      if (REAL_TREE_EMPTY) {
        throw new Error("the extension tree is not materialized on a CI run; clone it back before the root suite");
      }
      const { fresh, stale, guard } = m.checkRecord({ repoRoot: REAL_ROOT, env: process.env });
      expect(fresh, "a code file of an agent, skill or workflow package imports a UI package the list does not hold").toEqual([]);
      expect(stale, "a recorded item is gone; shrink the list with --write-baseline").toEqual([]);
      expect(guard.ok, guard.lines.join("\n")).toBe(true);
      if (["pull_request", "pull_request_target"].includes(process.env.GITHUB_EVENT_NAME ?? "")) {
        expect(guard.status, "a pull request's run compares the list with its base").not.toBe("no-base");
      }
    },
    RECORD_TIMEOUT,
  );
});
