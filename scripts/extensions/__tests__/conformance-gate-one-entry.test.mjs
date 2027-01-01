// cinatra#7013: the CI gate runs the rules through the one entry of the check package. A rule added
// there runs here too, and what the gate does not report stands in one list, with its reason.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { isInScope } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import * as rules from "../../../packages/extensions/check/src/conformance-rules.mjs";
import * as gate from "../conformance-gate.mjs";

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
  SOURCE_EXTENSIONS: "the endings of source code",
  ScannerError: "the class of a failure",
  applyConnectorKnownFindingsFloor: "parts the findings by a recorded list",
  declaredServerEntry: "the start file that the manifest names",
  folderTree: "the files of a folder, as the rules read them",
  scopeOf: "which files the names in `files` publish",
  loadLiveRules: "the values of the SDK that the rules compare with",
  packageFindings: "the one entry",
  partitionAgainstBaseline: "parts the findings by the recorded list",
  readRecorded: "reads a recorded list",
  resolvePacklist: "npm's list of the published files",
};

/** The names that `runConformanceGate` and the functions of the gate that it calls take from the shared rules, by an import. */
function usedByTheRun(text) {
  const file = ts.createSourceFile("gate.mjs", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const own = new Map();
  const shared = new Map();
  for (const node of file.statements) {
    if (ts.isImportDeclaration(node) && /extensions\/check\/|conformance-rules/.test(node.moduleSpecifier.text)) {
      for (const e of node.importClause.namedBindings.elements) shared.set(e.name.text, (e.propertyName ?? e.name).text);
    }
    if (ts.isFunctionDeclaration(node)) own.set(node.name.text, node);
    if (ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) own.set(d.name.getText(), d);
  }
  const used = new Set();
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const walk = (node) => {
      if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        if (own.has(node.text)) visit(node.text);
        else if (shared.has(node.text)) used.add(shared.get(node.text));
      }
      ts.forEachChild(node, walk);
    };
    walk(own.get(name));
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

describe("the files that the names in `files` publish", () => {
  /** The rule in its plain form: one name after the other. */
  const plainly = (path, files) => {
    const names = (Array.isArray(files) && files.length > 0 ? files : ["src", "cinatra"]).map((name) => (typeof name === "string" ? name : ""));
    const under = (of) => of.map((name) => name.replace(/\/+$/, "")).some((name) => path === name || path.startsWith(`${name}/`));
    return under(names.filter((name) => !name.startsWith("!"))) && !under(names.filter((name) => name.startsWith("!")).map((name) => name.slice(1)));
  };

  // red-first-pin: are the same by each way to write them
  it("are the same by each way to write them", () => {
    const lists = [undefined, null, "src", {}, [], ["src"], ["src/"], ["src//"], ["src", "!src/a"], ["!src"], ["src/a", "!src/a/b.ts"], ["", "src"], ["/"], ["src", 7], ["."], ["a.ts"], ["src/a.ts/"], ["sr"], ["src/**"], ["!"]];
    const paths = ["a.ts", "src", "src/a", "src/a.ts", "src/ab/c.ts", "src/a/b.ts", "src/a/b.ts/c", "srcs/a.ts", "cinatra/oas.json", "x/src/a.ts", "/src/a.ts", "src//a.ts", "src/", "./src/a.ts", "sr/a", "src/**", ""];
    for (const files of lists) for (const path of paths) expect(isInScope(path, files), JSON.stringify([path, files])).toBe(plainly(path, files));
  });

  // red-first-expect: expected 'undefined' to be 'function'
  it("are found for many paths and many names in a short time", () => {
    expect(typeof rules.scopeOf).toBe("function");
    const names = Array.from({ length: 19_000 }, (_, i) => `data/${i}.txt`);
    const start = performance.now();
    expect(names.filter(rules.scopeOf(names))).toEqual(names);
    expect(performance.now() - start).toBeLessThan(5_000);
  }, 120_000);
});
