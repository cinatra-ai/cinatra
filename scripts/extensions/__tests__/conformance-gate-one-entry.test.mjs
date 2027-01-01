// cinatra#7013: the CI gate runs the rules through the one entry of the check package. A rule added
// there runs here too, and what the gate does not report stands in one list, with its reason.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import * as rules from "../../../packages/extensions/check/src/conformance-rules.mjs";
import * as entry from "../../../packages/extensions/check/src/index.mjs";
import { readInstalledPackage } from "../../../src/lib/extension-install-check-reading.mjs";
import { stripComments } from "../../audit/lib/strip-comments.mjs";
import * as gate from "../conformance-gate.mjs";
import { resolvePacklist } from "../lib/conformance-rules.mjs";

/** What the run takes from the shared rules. Besides the entry, none of it reports what a package breaks. */
const NO_RULE = {
  AGENT_DEFINITION_PATHS: "the paths of a flow document",
  AGENT_HOST_READ_DIRS: "the folders of an agent that the host reads",
  CONNECTOR_ARTIFACT_BORDER_FLOOR: "a recorded list",
  CONNECTOR_KNOWN_FINDINGS_FLOOR: "a recorded list",
  CONNECTOR_OBJECT_WRITE_FLOOR: "a recorded list",
  FILE_LIST_RULES: "names of rules",
  FLOW_RECORDED_REL: "the path of a recorded list",
  NODE_FS_ALLOWLIST: "a recorded list",
  PROCESS_ENV_ALLOWLIST: "a recorded list",
  RULES_BY_PART: "names of rules",
  SETUP_PAGE_FILES: "the paths of a setup page",
  ScannerError: "the class of a failure",
  applyConnectorKnownFindingsFloor: "parts the findings by a recorded list",
  folderTree: "the files of a folder, as the rules read them",
  SOURCE_EXTENSIONS: "the endings of source code",
  isInScope: "which files the names in `files` publish, where npm gives no list",
  loadLiveRules: "the values of the SDK that the rules compare with",
  packageFindings: "the one entry",
  partitionAgainstBaseline: "parts the findings by the recorded list",
  readRecorded: "reads a recorded list",
  resolvePacklist: "npm's list of the published files",
};

/** The names that a declaration binds: one, or those that it takes out of a value. */
const boundNames = (name) => (ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((e) => (ts.isBindingElement(e) ? boundNames(e.name) : [])));

/**
 * The names that `runConformanceGate` and the functions of the gate that it calls take from the shared
 * rules, by an import of any form: of a namespace the names that are asked of it, and "*" where it is
 * used in another way.
 */
function usedByTheRun(text) {
  const file = ts.createSourceFile("gate.mjs", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  // What gives each name of the gate its value: a function, a class, a variable, and a later assignment.
  const own = new Map();
  const give = (name, node) => own.set(name, [...(own.get(name) ?? []), node]);
  const shared = new Map();
  const whole = new Set();
  for (const node of file.statements) {
    if (ts.isImportDeclaration(node) && /extensions\/check\/|conformance-rules/.test(node.moduleSpecifier.text)) {
      const { name, namedBindings } = node.importClause ?? {};
      if (name) shared.set(name.text, "default");
      if (namedBindings && ts.isNamespaceImport(namedBindings)) whole.add(namedBindings.name.text);
      else for (const e of namedBindings?.elements ?? []) shared.set(e.name.text, (e.propertyName ?? e.name).text);
    }
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) give(node.name.text, node);
    if (ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression)) {
      let left = node.expression.left;
      while (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) left = left.expression;
      if (ts.isIdentifier(left)) give(left.text, node.expression.right);
    }
    if (ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) for (const name of boundNames(d.name)) give(name, d);
  }
  const used = new Set();
  // Another way to load one of these files (`import()`, `require`, a re-export) counts as all of it.
  const loads = (node) => {
    if (ts.isStringLiteralLike(node) && !ts.isImportDeclaration(node.parent) && /^(?:\.{1,2}\/|@).*(?:extensions?[/-]check\b|conformance-rules)/.test(node.text)) used.add("*");
    ts.forEachChild(node, loads);
  };
  loads(file);
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const walk = (node) => {
      if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        if (own.has(node.text)) visit(node.text);
        else if (shared.has(node.text)) used.add(shared.get(node.text));
        else if (whole.has(node.text)) used.add(ts.isPropertyAccessExpression(node.parent) ? node.parent.name.text : "*");
      }
      ts.forEachChild(node, walk);
    };
    own.get(name).forEach(walk);
  };
  visit("runConformanceGate");
  return [...used].sort();
}

describe("the CI gate", () => {
  const text = readFileSync(new URL("../conformance-gate.mjs", import.meta.url), "utf8");

  // red-first-expect: to deeply equal [ 'AGENT_DEFINITION_PATHS'
  it("runs the rules through the one entry and calls none by itself", () => {
    expect(usedByTheRun(text)).toEqual(Object.keys(NO_RULE).sort());
  });

  // red-first-pin: no longer does when a function that it calls takes a rule
  it("no longer does when a function that it calls takes a rule", () => {
    const changed = text.replace("function recordedFlowSteps() {", "$&\n  other(pkg, [], String);");
    expect(usedByTheRun(`import { licenseTextFindings as other } from "../../packages/extensions/check/src/license-text.mjs";\n${changed}`)).toContain("licenseTextFindings");
  });

  // red-first-expect: to deeply equal
  it.each([
    ["a name of a namespace", 'import * as more from "../../packages/extensions/check/src/index.mjs";', "more.licenseTextFindings(pkg, [], String);", ["licenseTextFindings"]],
    ["the entry by a namespace", 'import * as more from "../../packages/extensions/check/src/index.mjs";', "more.packageFindings(tree, pkg);", []],
    ["a namespace as a value", 'import * as more from "../../packages/extensions/check/src/index.mjs";', "other(more);", ["*"]],
    ["a name taken out of a namespace", 'import * as more from "../../packages/extensions/check/src/index.mjs";\nconst { licenseTextFindings: [other] } = more;', "other(pkg);", ["*"]],
    ["a default import", 'import more from "../../packages/extensions/check/src/index.mjs";', "more();", ["default"]],
    ["a name of a dynamic import", 'const { licenseTextFindings: other } = await import("../../packages/extensions/check/src/index.mjs");', "other(pkg);", ["*"]],
    ["a class of the gate", 'import { licenseTextFindings as more } from "../../packages/extensions/check/src/index.mjs";\nclass Other { run(pkg) { return more(pkg); } }', "new Other().run(pkg);", ["licenseTextFindings"]],
    ["a later assignment", 'import { licenseTextFindings as more } from "../../packages/extensions/check/src/index.mjs";\nconst other = {};\nother.run = more;', "other.run(pkg);", ["licenseTextFindings"]],
    ["a require", 'const other = require("../../packages/extensions/check/src/index.mjs");', "other.licenseTextFindings(pkg);", ["*"]],
    ["an import for its effect alone", 'import "../../packages/extensions/check/src/index.mjs";', "", []],
  ])("reads %s", (_form, line, use, more) => {
    const changed = text.replace("function recordedFlowSteps() {", `$&\n  ${use}`);
    expect(usedByTheRun(`${line}\n${changed}`)).toEqual([...Object.keys(NO_RULE), ...more].sort());
  });

  // red-first-pin: reads a file whose name is the one of a folder that is left out
  it("reads a file whose name is the one of a folder that is left out", () => {
    const root = mkdtempSync(join(tmpdir(), "one-entry-"));
    try {
      cpSync(fileURLToPath(new URL("../../../packages/extensions/check/test-packages/skill-good", import.meta.url)), root, { recursive: true });
      mkdirSync(join(root, "src/components/ui"), { recursive: true });
      for (const name of ["node_modules", ".git"]) writeFileSync(join(root, "src/components/ui", name), "");
      const { blocking } = gate.runConformanceGate({ packageDir: root, sdkRoot: fileURLToPath(new URL("../../..", import.meta.url)), baseline: {} });
      const COPY = "roles.primitive-copy-in-agent-skill-or-workflow";
      expect(blocking.filter((f) => f.rule === COPY).map((f) => f.file)).toContain("src/components/ui/node_modules");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A name that is no UTF-8 text is read as another name, so the file is not found under it. Linux allows such a name.
  // red-first-pin: passes a package with a file that no rule opens and whose name cannot be read
  it.runIf(process.platform === "linux")("passes a package with a file that no rule opens and whose name cannot be read", () => {
    const root = mkdtempSync(join(tmpdir(), "one-entry-"));
    try {
      cpSync(fileURLToPath(new URL("../../../packages/extensions/check/test-packages/skill-good", import.meta.url)), root, { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(root, "package.json"), "utf8")), files: ["skills"] }));
      const run = () => gate.runConformanceGate({ packageDir: root, sdkRoot: fileURLToPath(new URL("../../..", import.meta.url)), baseline: {} });
      const before = run();
      writeFileSync(Buffer.concat([Buffer.from(`${root}/caf`), Buffer.from([0xe9]), Buffer.from(".txt")]), "x");
      expect(before.blocking).toEqual([]);
      expect(run()).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Read as text the name is longer than a file name may be, and npm gives no list for these workspaces.
  // red-first-pin: gives its report where npm gives no list and a name cannot be looked up
  it.runIf(process.platform === "linux")("gives its report where npm gives no list and a name cannot be looked up", () => {
    const root = mkdtempSync(join(tmpdir(), "one-entry-"));
    try {
      cpSync(fileURLToPath(new URL("../../../packages/extensions/check/test-packages/skill-good", import.meta.url)), root, { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(root, "package.json"), "utf8")), files: ["skills"], workspaces: [] }));
      writeFileSync(Buffer.concat([Buffer.from(`${root}/skills/`), Buffer.alloc(86, 0xe9), Buffer.from(".md")]), "x");
      const { blocking } = gate.runConformanceGate({ packageDir: root, sdkRoot: fileURLToPath(new URL("../../..", import.meta.url)), baseline: {} });
      expect(blocking.map((f) => f.rule)).toContain("packlist.pack-dry-run-failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // red-first-pin: takes a package for an agent when its definition stands behind a linked folder
  it("takes a package for an agent when its definition stands behind a linked folder", () => {
    const root = mkdtempSync(join(tmpdir(), "one-entry-"));
    try {
      for (const folder of ["src", "flow"]) mkdirSync(join(root, folder));
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@example-org/made-up", version: "0.1.0", cinatra: { kind: "connector" } }));
      writeFileSync(join(root, "src/a.tsx"), 'export { useState } from "react";\n');
      writeFileSync(join(root, "flow/oas.json"), "{}");
      const screens = () => gate.runConformanceGate({ packageDir: root, sdkRoot: fileURLToPath(new URL("../../..", import.meta.url)), baseline: {} }).blocking.filter((f) => f.rule === rules.UI_IMPORT_RULES.uiImport).map((f) => f.file);
      expect(screens()).toEqual([]);
      symlinkSync("flow", join(root, "cinatra"));
      expect(screens()).toEqual(["src/a.tsx"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // red-first-expect: expected [] to include
  it("says in one list what it does not report, each once and with a reason", () => {
    const groups = gate.RULES_LEFT_OUT_IN_A_REPOSITORY ?? [];
    const rules = groups.flatMap((group) => group.rules);
    expect(rules).toContain("manifest.license-missing");
    expect(rules.filter((rule, i) => rules.indexOf(rule) !== i)).toEqual([]);
    for (const { rules: of, reason } of groups) expect(reason.trim(), of.join()).not.toBe("");
  });
});

describe("the files that a package publishes", () => {
  const SDK_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
  const inFolder = (files, run) => {
    const root = mkdtempSync(join(tmpdir(), "published-"));
    try {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
      return run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const PATHS = ["README.md", "LICENSE", "index.js", "lib/main.js", "src/a.ts", "src/__tests__/a.test.ts", "src/deep/b.ts", "src/deep/a.ts", "src/.DS_Store", "src/c.orig", "dist/a.js", "dist/sub/b.js", "cinatra/oas.json", "cinatra/dev/x.json", "package-lock.json", "README~", ".npmrc", "npm-debug.log", "src/test.log", "src/npm-debug.log", "README.assets/words.txt", "lib/A.js", "lib/.env", "cli.js", "archived-packages/a.js"];

  const sameAsNpm = (more) => {
    expect(typeof rules.publishedPaths).toBe("function");
    const pkg = { name: "made-up", version: "1.0.0", ...more };
    inFolder({ ...Object.fromEntries(PATHS.map((path) => [path, "x"])), "package.json": JSON.stringify(pkg) }, (root) => {
      const { files, error } = resolvePacklist(root);
      expect(error).toBeNull();
      expect(rules.publishedPaths(pkg, ["package.json", ...PATHS, "node_modules/b/index.js"]).sort()).toEqual([...files].sort());
    });
  };
  // Each row is asked of npm too.
  // red-first-expect: expected 'undefined' to be 'function'
  it.each([
    [undefined], [[]], [["src"]], [["src/"]], [["./src"]], [["/src"]], [["dist/*"]], [["dist/**"]], [["dist/**/*"]], [["src/a.ts"]], [["dist", "index.js"]],
    [["src", "!src/__tests__"]], [["src", "!src/__tests__/"]], [["src", "!src/__tests__/**"]], [["!src/__tests__", "src"]], [["src", "!src/deep", "src/deep/b.ts"]], [["src", "!./src/deep"]], [["cinatra", "!cinatra/dev"]],
    [["src/a.ts", "!src"]], [["!src/a.ts", "src/a.ts"]], [["src", "!test.log"]], [["npm-debug.log", "src/.DS_Store"]], [["DIST", "LIB/a.js"]], [["DIST/**"]], [["package-lock.json", ".npmrc", "archived-packages"]],
    [["src", "!__tests__/"]], [["."]], [["./"]], [["src", "!"]], [["src", "!*"]], [["src", "src/.DS_Store"]], [["cinatra", "!!dist"]], [["cinatra", "src "]], [["cinatra", "src/a.ts "]], [["cinatra", "src\\a.ts"]], [["src", "src/a.ts", "!src/deep/a.ts"]],
  ])("are for the names %j the ones that npm gives", (names) => {
    sameAsNpm(names ? { files: names } : {});
  });

  // red-first-expect: expected 'undefined' to be 'function'
  it.each([
    [{ main: "lib/main.js", bin: { made: "./index.js" } }],
    [{ main: "./lib/main.js", browser: "LIB/a.js" }],
    [{ bin: "./dist/sub/b.js" }],
    [{ main: "dist\\a.js" }],
    [{ main: "dist//a.js", directories: { bin: "./lib" } }],
    [{ bin: ["cli.js", "./lib/main.js"] }],
    [{ bin: { made: "dist\\sub\\b.js", other: "./cli.js" } }],
    [{ bin: "lib/main.js/" }],
    [{ bin: { "": "cli.js" } }],
  ])("are with %j the ones that npm gives", (more) => {
    sameAsNpm({ files: ["cinatra"], ...more });
  });

  // red-first-expect: expected 'undefined' to be 'function'
  it("are all files where a name cannot be read, and such a name takes nothing out", () => {
    expect(typeof rules.publishedPaths).toBe("function");
    for (const files of [["dist/*.js"], ["src", "**/*.js"], [7], "src"]) expect(rules.publishedPaths({ files }, ["src/a.ts", "x/b.ts"])).toEqual(["src/a.ts", "x/b.ts"]);
    expect(rules.publishedPaths({ files: ["src", "!**/*.test.ts"] }, ["src/a.test.ts", "x/b.ts"])).toEqual(["src/a.test.ts"]);
  });

  // red-first-expect: expected 'undefined' to be 'function'
  it("are found for many paths and many names in a short time", () => {
    expect(typeof rules.publishedPaths).toBe("function");
    const names = Array.from({ length: 19_000 }, (_, i) => `data/${i}.txt`);
    const start = performance.now();
    expect(rules.publishedPaths({ files: names }, names)).toEqual(names);
    expect(performance.now() - start).toBeLessThan(5_000);
  }, 120_000);

  /**
   * What each road finds in the repository that `files` are, as `<rule> <file>` of the rules that `of` names.
   * A submission brings the files that npm publishes, and with `all` every one.
   */
  const onEachRoad = (pkg, files, of, all = false) => {
    const said = (findings) => findings.filter((f) => of.test(f.rule)).map((f) => `${f.rule} ${f.file}`).sort();
    const atInstall = (root, wholeTree) => readInstalledPackage({
      storeDir: root, expectedKind: pkg.cinatra.kind, wholeTree, warnings: true, allRules: entry.builtInRules(), refusingRules: entry.builtInRules(),
      notRunAtInstall: new Set(Object.values(entry.RULES_BY_PART).flat()), warnsOnly: { has: () => true }, definitionFile: "cinatra/oas.json", passthroughUrl: "",
    }, () => {});
    return inFolder({ "package.json": JSON.stringify(pkg), ...files }, (root) => {
      const { blocking, advisory } = gate.runConformanceGate({ packageDir: root, sdkRoot: SDK_ROOT, baseline: {} });
      const packed = resolvePacklist(root).files;
      const textOf = (path) => readFileSync(join(root, path), "utf8");
      const sent = all ? ["package.json", ...Object.keys(files)] : packed;
      const tree = entry.packageTree(sent.map((path) => ({ path, bytes: Buffer.from(textOf(path)) })));
      return {
        gate: said([...blocking, ...advisory]),
        repository: said(atInstall(root, true)),
        package: inFolder(Object.fromEntries(packed.map((path) => [path, textOf(path)])), (store) => said(atInstall(store, false))),
        // A submission leaves some rules out of its report. Here they are in, so that the files they read show.
        submission: said(entry.packageFindings(tree, pkg, { finished: true, stripComments })),
      };
    });
  };

  // red-first-expect: to deeply equal
  it("are read alike by the gate, at both forms of an installation, and with the files of a submission", () => {
    const host = `http://${[10, 0, 0, 1].join(".")}/`;
    const fault = 'import { a } from "@/lib/made-up";\nexport { a };\n';
    const pkg = { name: "@example-org/made-up-connector", version: "1.0.0", files: ["dist/**", "cinatra", "!cinatra/dev"], cinatra: { kind: "connector" } };
    const files = {
      "README.md": host, "dist/ask.mjs": `${fault}// ${host}\n`, "dist/words.txt": host, "dist/picture.bin": `\0${host}`,
      "cinatra/config.json": JSON.stringify({ note: host }), "cinatra/dev/draft.json": host, "tools/a.mjs": `${fault}// ${host}\n`, "notes.md": host,
    };
    const roads = onEachRoad(pkg, files, /^(?:hygiene|imports)\./);
    const published = ["hygiene.internal-hostname-reference README.md", "hygiene.internal-hostname-reference cinatra/config.json", "hygiene.internal-hostname-reference dist/ask.mjs", "hygiene.internal-hostname-reference dist/words.txt", "imports.core-internal dist/ask.mjs"];
    expect(roads).toEqual({ gate: published, repository: published, package: published, submission: published });
  }, 60_000);

  // A file that the package does not publish: a repository has it when it is installed, and a package does not.
  // red-first-pin: a folder for migrations: each road reads the files that are there when the package is installed
  // red-first-pin: a chat request of a connector: each road reads the files that are there when the package is installed
  // red-first-pin: the flow of an agent: each road reads the files that are there when the package is installed
  // red-first-pin: a copy of the SDK: each road reads the files that are there when the package is installed
  it.each([
    ["a folder for migrations", "connector", { migrationsDir: "./migrations" }, { "migrations/ext_example-org_made-up__0001_a.mjs": "export const up = () => {};\n" }, "manifest.migrations-folder-invalid", { inPackage: ["package.json"], inRepository: [] }],
    ["a chat request of a connector", "connector", {}, { "tools/a.mjs": 'export const ask = () => fetch("/api/chat");\n' }, "connector.calls-chat-route", { inPackage: [], inRepository: ["tools/a.mjs"] }],
    ["the flow of an agent", "agent", {}, { "cinatra/oas.json": JSON.stringify({ component_type: "Flow", name: "f", nodes: [{ name: "a" }, { name: "a" }] }) }, "flow.start-step-not-one", { inPackage: [], inRepository: ["cinatra/oas.json"] }],
    ["a copy of the SDK", "connector", {}, { "node_modules/@cinatra-ai/sdk-ui/index.js": "export {};\n" }, "manifest.sdk-copy-in-package", { inPackage: [], inRepository: ["node_modules/@cinatra-ai/sdk-ui/index.js"] }],
  ])("%s: each road reads the files that are there when the package is installed", (_what, kind, block, files, rule, { inPackage, inRepository }) => {
    const pkg = { name: "@example-org/made-up", version: "1.0.0", files: ["dist"], cinatra: { kind, ...block } };
    const [a, b] = [inPackage, inRepository].map((found) => found.map((file) => `${rule} ${file}`));
    expect(onEachRoad(pkg, { "dist/a.mjs": "export {};\n", ...files }, new RegExp(`^${rule.replace(".", "\\.")}$`), true)).toEqual({ gate: a, repository: b, package: a, submission: b });
  }, 60_000);
});
