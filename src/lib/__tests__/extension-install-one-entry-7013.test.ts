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

/** Every name that a file imports from the shared rules, by any form of import. */
function takenFromTheRules(path: string): string[] {
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    const from = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
    if (from && ts.isStringLiteral(from) && /(^|\/)(packages\/extensions\/check|scripts\/extensions)\//.test(from.text)) {
      const named = ts.isImportDeclaration(node) && !node.importClause?.name ? node.importClause?.namedBindings : undefined;
      if (named && ts.isNamedImports(named)) names.push(...named.elements.map((e) => (e.propertyName ?? e.name).text));
      else names.push(`all of ${from.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return names.sort();
}

describe("the one entry", () => {
  // red-first-expect: to deeply equal [ 'FILE_LIST_RULES'
  it("is the only rule that the install gate takes from the check package", () => {
    expect(takenFromTheRules(join(process.cwd(), "src/lib/extension-kind-role-install-gate.ts"))).toEqual(Object.keys(TAKEN_FROM_THE_CHECK).sort());
  });

  // red-first-pin: logs a file limit also when a later rule cannot read a file
  it("logs a file limit also when a later rule cannot read a file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "one-entry-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mkdirSync(join(dir, "src"));
      for (const [path, text] of [["package.json", JSON.stringify(connector)], ["a\\b.txt", ""], ["src/a.ts", `import { Panel } from "${check.SHARING_PANELS_SPECIFIERS[0]}";\nimport {`]]) writeFileSync(join(dir, path), text);
      await expect(gate.readKindRoleFindingsFromStore(dir, "connector")).rejects.toThrow("src/a.ts does not parse");
      expect(warn.mock.calls.map(([line]) => /\[(files\.[a-z-]+)\]/.exec(String(line))?.[1])).toEqual(["files.unsafe-path"]);
    } finally {
      warn.mockRestore();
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
