// cinatra#7013: the install road calls the rules through one entry of the check
// package, and what does not refuse there stands in one list. That each refusal is
// the same as before is held by the tests beside this one.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const known = [...Object.values(check.RULE_DAYS).flat(), ...(RULES_BY_PART.importedNames ?? []), ...(RULES_BY_PART.license ?? []), "files.too-many-entries", "files.file-too-large", "files.total-too-large", "files.unsafe-path"];

const connector = { name: "@made-up/probe-connector", version: "1.0.0", cinatra: { kind: "connector", uiSurface: "bundled-react" } };
/** What a submission leaves out. */
const leftOut = (check as unknown as { RULES_LEFT_OUT_AT_A_SUBMISSION?: Array<{ rules: readonly string[]; reason: string }> }).RULES_LEFT_OUT_AT_A_SUBMISSION ?? [];
const atASubmission = new Set(leftOut.flatMap(({ rules }) => rules));
const stripComments = (text: string) => text;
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

/** All that the install gate, with the reading it starts in a thread, may take from the check package. Of the rules it is `packageFindings` alone. */
const TAKEN_FROM_THE_CHECK: Record<string, string> = {
  HEAP_LIMIT_MB: "the limit for the memory of the thread",
  OUT_OF_MEMORY: "the words by which the answer of the thread says that its memory was used up",
  RUN_TIME_LIMIT_MS: "the time after which the thread is ended",
  FILE_LIST_RULES: "names of rules, for the list of settings",
  MORE_ROLE_RULES: "names of rules, for the list of settings",
  OAS_RUNTIME_014_EXEMPTIONS: "the hidden inputs that known callers fill: an input of the entry",
  RULES_BY_PART: "names of rules, for the list of settings",
  ScannerError: "the class of a failure to read a file; the thread hands its name over",
  agentFilesShippedFromTree: "which files of a repository the agent ships: an input of the entry",
  connectorConnectionProblems: "only asks whether the list of sign-in methods is well formed, before the application compares it with its own library; the entry reports what it finds, and nothing of it is reported here",
  builtInRules: "values that the rules compare with: an input of the entry",
  forEachNestedObject: "the walk over a flow that the compiler makes: an input of the entry",
  formatFindings: "gives the findings of the entry one form and runs no rule",
  isAgentManifest: "which kind the manifest has: an input of the entry",
  isOwnFile: "which files are of the package and not of a library that it brings: an input of the entry",
  isAgentPack: "which kind the package has: an input of the entry",
  loadTypeScriptParser: "hands the application's parser to the rules",
  packageFindings: "the one entry",
  packageTree: "the files of the package: an input of the entry",
  superviseThread: "ends the thread and gives its one answer; it runs no rule",
};

/**
 * Every name, once, that a source takes from the shared rules by a named import. A string that names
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
  return [...new Set(names)].sort();
}

describe("the one entry", () => {
  // The gate and the two files of its thread. Without the file of the reading, `formatFindings` is not found below.
  const gateSource = ["extension-kind-role-install-gate.ts", "extension-install-check-worker.mjs", "extension-install-check-reading.mjs"]
    .map((file) => new URL(`../${file}`, import.meta.url))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");

  // red-first-expect: to deeply equal [ 'FILE_LIST_RULES'
  it("is the only one of the names that the install gate imports from the check package that runs its rules", () => {
    expect(takenFromTheRules(gateSource)).toEqual(Object.keys(TAKEN_FROM_THE_CHECK).sort());
  });

  const RULES_FILE = "../../packages/extensions/check/src/conformance-rules.mjs";
  // red-first-expect: to deeply equal [ 'FILE_LIST_RULES'
  it.each([
    ["a named import", `import { readmeFindings as other } from "${RULES_FILE}";`, "readmeFindings"],
    ["a named import of the other path", 'import { readmeFindings } from "../../scripts/extensions/lib/conformance-rules.mjs";', "readmeFindings"],
    ["a namespace import", `import * as rules from "${RULES_FILE}";`, `all of ${RULES_FILE}`],
    ["require", `const { readmeFindings } = require("${RULES_FILE}");`, `all of ${RULES_FILE}`],
    ["a dynamic import", `const rules = await import("${RULES_FILE}");`, `all of ${RULES_FILE}`],
    ["a re-export", `export { readmeFindings } from "${RULES_FILE}";`, `all of ${RULES_FILE}`],
  ])("is no longer the only one when the gate takes another rule by %s", (_form, line, name) => {
    expect(takenFromTheRules(line)).toEqual([name]);
    expect(takenFromTheRules(`${gateSource}\n${line}\n`)).toEqual([...Object.keys(TAKEN_FROM_THE_CHECK), name].sort());
  });

  // Which rule cannot read the file is not the point: the warning is logged before any of them, and before
  // the look for the files that the repository of an agent ships, which parses the file too.
  // red-first-pin: logs an unsafe path also when a source file of a connector does not parse
  // red-first-pin: logs an unsafe path also when a source file of a whole repository of an agent does not parse
  it.each([
    ["a connector", connector, false, `import { Panel } from "${check.SHARING_PANELS_SPECIFIERS[0]}";\nimport {`],
    ["a whole repository of an agent", { name: "@made-up/probe-agent", version: "1.0.0", files: ["src"], cinatra: { kind: "agent" } }, true, "import {"],
  ])("logs an unsafe path also when a source file of %s does not parse", async (_what, pkg, wholeTree, broken) => {
    const dir = mkdtempSync(join(tmpdir(), "one-entry-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mkdirSync(join(dir, "src"));
      for (const [path, text] of [["package.json", JSON.stringify(pkg)], ["a\u0085b.txt", ""], ["src/a.ts", broken]]) writeFileSync(join(dir, path), text);
      await expect(gate.readKindRoleFindingsFromStore(dir, pkg.cinatra.kind, wholeTree)).rejects.toThrow("src/a.ts does not parse");
      expect(warn.mock.calls.map(([line]) => /\[(files\.[a-z-]+)\]/.exec(String(line))?.[1])).toEqual(["files.unsafe-path"]);
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // red-first-expect: expected [ undefined ] to deeply equal
  it("reads the capitals of the names in imports for a list of files, and not at install", async () => {
    const pkg = { ...connector, cinatra: { kind: "connector", serverEntry: "./src/register.ts" } };
    const files = { "package.json": JSON.stringify(pkg), "src/register.ts": 'import "./Helper";\nexport function register() {}\n', "src/helper.ts": "export {};\n", "cinatra/Config.json": "{}" };
    // The rule reports the misnamed cinatra/config.json on both roads, so it runs on both.
    const ofCapitals = (findings: unknown) => (findings as Array<{ rule?: string; file?: string }>).filter((f) => f.rule === undefined || f.rule === "manifest.file-name-case").map((f) => f.file).sort();
    expect(ofCapitals(packageFindings(treeOf(files), pkg, { stripComments }))).toEqual(["cinatra/Config.json", "src/helper.ts"]);
    const dir = mkdtempSync(join(tmpdir(), "one-entry-"));
    try {
      for (const folder of ["src", "cinatra"]) mkdirSync(join(dir, folder));
      for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
      expect(ofCapitals(await gate.readKindRoleFindingsFromStore(dir, "connector"))).toEqual(["cinatra/Config.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // red-first-expect: expected [ 'the entry is missing' ] to deeply equal
  it("gives what checkExtensionFiles gives for a connector that calls the chat route", () => {
    const files = { "package.json": JSON.stringify(connector), "src/a.ts": 'fetch("/api/chat");\n' };
    const listed = Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
    const all = check.checkExtensionFiles(listed).findings;
    expect(all.map((f: { rule: string }) => f.rule)).toContain("connector.calls-chat-route");
    expect(packageFindings(treeOf(files), connector, { unusedRules: atASubmission })).toEqual(all);
  });

  // red-first-pin: reports a path that starts with ./ and does not throw, through checkExtensionFiles
  // red-first-expect: to deeply equal [ 'files.unsafe-path' ]
  it.each([
    ["packageFindings", (files: Record<string, string>) => packageFindings(treeOf(files), connector, { stripComments })],
    ["checkExtensionFiles", (files: Record<string, string>) => check.checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings],
  ])("reports a path that starts with ./ and does not throw, through %s", (_entrance, findingsOf) => {
    const files = { "package.json": JSON.stringify(connector), "./notes.txt": "A note.\n" };
    const found = findingsOf(files) as Array<{ rule: string; file: string }>;
    expect(found.filter((f) => f.file === "./notes.txt" || typeof f === "string").map((f) => f.rule)).toEqual(["files.unsafe-path"]);
  });

  // red-first-expect: expected [Function] to throw an error
  it("does not run a part whose rules are all left out, so a file only that part reads cannot stop it", () => {
    // Outside what `files` publishes, so that the connector model rule, of another part, does not read it.
    const manifest = { ...connector, files: ["src"] };
    const tree = treeOf({ "package.json": JSON.stringify(manifest), "tools/a.ts": 'fetch("/api/chat"' });
    expect(() => packageFindings(tree, manifest, { stripComments })).toThrow("tools/a.ts does not parse");
    const without = packageFindings(tree, manifest, { stripComments, unusedRules: new Set(RULES_BY_PART.connectorWork) });
    expect(without.map((f) => f.rule)).toContain("manifest.connector-missing-access-config");
    // Published code is read by the model rule too, so there the broken file still stops the run.
    const published = treeOf({ "package.json": JSON.stringify(manifest), "src/a.ts": 'fetch("/api/chat"' });
    expect(() => packageFindings(published, manifest, { stripComments, unusedRules: new Set(RULES_BY_PART.connectorWork) })).toThrow("src/a.ts does not parse");
  });

  // red-first-expect: expected [] to deeply equal [ 'manifest.package-identity'
  it("drops the findings of a single rule that is left out, and keeps the others of its part", () => {
    const pkg = { ...connector, version: undefined, cinatra: { ...connector.cinatra, visibility: "admin" } };
    const values = (unusedRules: Set<string>) => packageFindings(treeOf({ "package.json": JSON.stringify(pkg) }), pkg, { stripComments, unusedRules }).map((f) => f.rule).filter((rule) => RULES_BY_PART.manifestValues?.includes(rule));
    expect(values(new Set())).toEqual(["manifest.package-identity", "manifest.connector-visibility"]);
    expect(values(new Set(["manifest.package-identity"]))).toEqual(["manifest.connector-visibility"]);
  });

  // red-first-expect: expected [] to deeply equal ArrayContaining
  it("says what a submission leaves out in one list, each with a reason, and reports the rest", () => {
    const parts = ["source", "connectorSource", "publishedFiles", "publishedText", "flowSteps"] as const;
    expect(leftOut.flatMap(({ rules }) => rules)).toEqual(expect.arrayContaining(parts.flatMap((part) => RULES_BY_PART[part])));
    for (const { rules, reason } of leftOut) expect(reason.trim(), rules.join()).not.toBe("");
    const files = { "package.json": JSON.stringify(connector), "src/a.ts": 'fetch("/api/chat", process.env.MADE_UP);\n', "a.log": "" };
    const rulesOf = (found: unknown) => (found as Array<{ rule: string }>).map((f) => f.rule);
    const submitted = rulesOf(check.checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings);
    const every = rulesOf(packageFindings(treeOf(files), connector, { stripComments }));
    expect(every.filter((rule) => !submitted.includes(rule)).sort()).toEqual(["env-ban.direct-process-env-access", "packlist.forbidden-file", "packlist.no-files-allowlist"]);
    expect(every.filter((rule) => submitted.includes(rule))).toEqual(submitted);
  });

  // red-first-expect: to deeply equal
  it("asks of a finished package no list in `files`, and judges no library that a package brings as its own file", () => {
    const tree = treeOf({ "package.json": JSON.stringify(connector), "a.log": "", "node_modules/made-up/b.log": "" });
    const found = (finished: boolean) => (packageFindings(tree, connector, { stripComments, finished }) as Array<{ rule: string; file: string }>).filter(({ rule }) => rule.startsWith("packlist.")).map(({ rule, file }) => [rule, file]);
    expect(found(true)).toEqual([["packlist.forbidden-file", "a.log"]]);
    expect(found(false).map(([rule]) => rule).sort()).toEqual(["packlist.forbidden-file", "packlist.no-files-allowlist"]);
  });

  // red-first-expect: expected [Function] to throw
  it("does not read a source text without the function that takes the comments out", () => {
    expect(() => packageFindings(treeOf({ "package.json": JSON.stringify(connector) }), connector)).toThrow("need `stripComments`");
  });
});
