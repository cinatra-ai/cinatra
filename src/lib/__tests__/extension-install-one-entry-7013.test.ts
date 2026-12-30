// cinatra#7013: the install road calls the rules through one entry of the check
// package, and what does not refuse there stands in one list. That each refusal is
// the same as before is held by the tests beside this one.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import * as gate from "@/lib/extension-kind-role-install-gate";
import * as check from "../../../packages/extensions/check/src/index.mjs";

const { packageFindings = () => ["the entry is missing"], RULES_BY_PART = {} } = check as unknown as {
  packageFindings: (tree: unknown, pkg: unknown, options?: object) => Array<{ rule: string }>;
  RULES_BY_PART: Record<string, readonly string[]>;
};
const settings = (gate as { RULES_THAT_ONLY_WARN_AT_INSTALL?: typeof gate.RULES_THAT_ONLY_WARN_AT_INSTALL }).RULES_THAT_ONLY_WARN_AT_INSTALL ?? [];
const known = [...Object.values(check.RULE_DAYS).flat(), ...(RULES_BY_PART.license ?? []), "files.too-many-entries", "files.file-too-large", "files.total-too-large", "files.unsafe-path"];

const connector = { name: "@made-up/probe-connector", version: "1.0.0", cinatra: { kind: "connector", uiSurface: "bundled-react" } };
const treeOf = (files: Record<string, string>) => check.packageTree(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) })));

describe("the rules that refuse no install", () => {
  // red-first-expect: expected 0 to be greater than 0
  it("stand in one list, each once, each with a reason", () => {
    expect(settings.length).toBeGreaterThan(0);
    for (const { rules, reason } of settings) {
      expect(rules.length, reason).toBeGreaterThan(0);
      expect(reason.trim(), rules.join()).not.toBe("");
    }
    const all = settings.flatMap(({ rules }) => rules);
    expect(all.filter((rule, i) => all.indexOf(rule) !== i)).toEqual([]);
    expect(all.filter((rule) => !known.includes(rule))).toEqual([]);
  });
});

/** All that the install gate may take from the check package. Of the rules it is `packageFindings` alone. */
const TAKEN_FROM_THE_CHECK: Record<string, string> = {
  FILE_LIST_RULES: "names of rules, for the list of settings",
  MORE_ROLE_RULES: "names of rules, for the list of settings",
  RULES_BY_PART: "names of rules, for the list of settings",
  agentFilesShippedFromTree: "which files of a repository the agent ships: an input of the entry",
  connectorConnectionProblems: "only asks whether the list of sign-in methods is well formed, before the application compares it with its own library; the entry reports what it finds, and nothing of it is reported here",
  isAgentManifest: "which kind the manifest has: an input of the entry",
  isAgentPack: "which kind the package has: an input of the entry",
  loadTypeScriptParser: "hands the application's parser to the rules",
  packageFindings: "the one entry",
  packageTree: "the files of the package: an input of the entry",
};

/**
 * Every name that a source takes from the shared rules by a named import. A string that names
 * one of their files anywhere else (`require`, `import()`, a re-export, a namespace) counts as all of it.
 */
function takenFromTheRules(source: string): string[] {
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && /(^|\/)packages\/extensions\/check(\/|$)|(^|\/)scripts\/extensions\/|^@cinatra-ai\/extension-check(\/|$)/.test(node.text)) {
      const clause = ts.isImportDeclaration(node.parent) ? node.parent.importClause : undefined;
      if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) names.push(...clause.namedBindings.elements.map((e) => (e.propertyName ?? e.name).text));
      else names.push(`all of ${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true));
  return names.sort();
}

describe("the one entry", () => {
  const gateSource = readFileSync(new URL("../extension-kind-role-install-gate.ts", import.meta.url), "utf8");

  // red-first-expect: to deeply equal [ 'FILE_LIST_RULES'
  it("is the only rule that the install gate takes from the check package", () => {
    expect(takenFromTheRules(gateSource)).toEqual(Object.keys(TAKEN_FROM_THE_CHECK).sort());
  });

  const RULES_FILE = "../../packages/extensions/check/src/conformance-rules.mjs";
  // red-first-expect: to deeply equal [ 'FILE_LIST_RULES'
  it.each([
    ["a named import", `import { readmeFindings as other } from "${RULES_FILE}";`, "readmeFindings"],
    ["a named import of the other path", 'import { readmeFindings } from "../../scripts/extensions/lib/conformance-rules.mjs";', "readmeFindings"],
    ["a namespace import", `import * as rules from "${RULES_FILE}";`, `all of ${RULES_FILE}`],
    ["require", `const { readmeFindings } = require("${RULES_FILE}") as typeof import("${RULES_FILE}");`, `all of ${RULES_FILE}`],
    ["a dynamic import", `const rules = await import("${RULES_FILE}");`, `all of ${RULES_FILE}`],
    ["a re-export", `export { readmeFindings } from "${RULES_FILE}";`, `all of ${RULES_FILE}`],
  ])("is no longer the only one when the gate takes another rule by %s", (_form, line, name) => {
    const taken = takenFromTheRules(`${gateSource}\n${line}\n`);
    expect(taken).toContain(name);
    expect(taken.filter((one) => one !== name)).toEqual(Object.keys(TAKEN_FROM_THE_CHECK).sort());
  });

  // red-first-pin: logs a file limit also when a later rule cannot read a file of a connector
  // red-first-pin: logs a file limit also when a later rule cannot read a file of a whole repository of an agent
  it.each([
    ["a connector", connector, false],
    ["a whole repository of an agent", { name: "@made-up/probe-agent", version: "1.0.0", files: ["src"], cinatra: { kind: "agent" } }, true],
  ])("logs a file limit also when a later rule cannot read a file of %s", async (_what, pkg, wholeTree) => {
    const dir = mkdtempSync(join(tmpdir(), "one-entry-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mkdirSync(join(dir, "src"));
      for (const [path, text] of [["package.json", JSON.stringify(pkg)], ["a\\b.txt", ""], ["src/a.ts", `import { Panel } from "${check.SHARING_PANELS_SPECIFIERS[0]}";\nimport {`]]) writeFileSync(join(dir, path), text);
      await expect(gate.readKindRoleFindingsFromStore(dir, pkg.cinatra.kind, wholeTree)).rejects.toThrow("src/a.ts does not parse");
      expect(warn.mock.calls.map(([line]) => /\[(files\.[a-z-]+)\]/.exec(String(line))?.[1])).toEqual(["files.unsafe-path"]);
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // red-first-expect: expected [] to deeply equal [ 'manifest.file-name-case' ]
  it("reads the capitals of the names in imports for a list of files, and not at install", async () => {
    const pkg = { ...connector, cinatra: { kind: "connector", serverEntry: "./src/register.ts" } };
    const files = { "package.json": JSON.stringify(pkg), "src/register.ts": 'import "./Helper";\nexport function register() {}\n', "src/helper.ts": "export {};\n" };
    const ofCapitals = (findings: Array<{ rule: string }>) => findings.map((f) => f.rule).filter((rule) => rule === "manifest.file-name-case");
    expect(ofCapitals(packageFindings(treeOf(files), pkg) as Array<{ rule: string }>)).toEqual(["manifest.file-name-case"]);
    const dir = mkdtempSync(join(tmpdir(), "one-entry-"));
    try {
      mkdirSync(join(dir, "src"));
      for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
      expect(ofCapitals(await gate.readKindRoleFindingsFromStore(dir, "connector"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // red-first-expect: expected [ 'the entry is missing' ] to deeply equal
  it("gives what checkExtensionFiles gives for the same files", () => {
    const files = { "package.json": JSON.stringify(connector), "src/a.ts": 'fetch("/api/chat");\n' };
    const listed = Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
    const all = check.checkExtensionFiles(listed).findings;
    expect(all.map((f: { rule: string }) => f.rule)).toContain("connector.calls-chat-route");
    expect(packageFindings(treeOf(files), connector)).toEqual(all);
  });

  // red-first-expect: expected [Function] to throw an error
  it("does not run a part whose rules are all left out, so a file only that part reads cannot stop it", () => {
    const tree = treeOf({ "package.json": JSON.stringify(connector), "src/a.ts": 'fetch("/api/chat"' });
    expect(() => packageFindings(tree, connector)).toThrow("src/a.ts does not parse");
    const without = packageFindings(tree, connector, { unusedRules: new Set(RULES_BY_PART.connectorWork) });
    expect(without.map((f) => f.rule)).not.toContain("connector.calls-chat-route");
    expect(without.map((f) => f.rule)).toContain("manifest.connector-missing-access-config");
  });

  // red-first-expect: expected [] to deeply equal [ 'manifest.package-identity'
  it("drops the findings of a single rule that is left out, and keeps the others of its part", () => {
    const pkg = { ...connector, version: undefined, cinatra: { ...connector.cinatra, visibility: "admin" } };
    const values = (unusedRules: Set<string>) => packageFindings(treeOf({ "package.json": JSON.stringify(pkg) }), pkg, { unusedRules }).map((f) => f.rule).filter((rule) => RULES_BY_PART.manifestValues?.includes(rule));
    expect(values(new Set())).toEqual(["manifest.package-identity", "manifest.connector-visibility"]);
    expect(values(new Set(["manifest.package-identity"]))).toEqual(["manifest.connector-visibility"]);
  });
});
