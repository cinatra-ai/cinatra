// cinatra#8725: the source rules read the source files that npm publishes, in the check of one
// package and in the reading over all pinned connectors. The list is npm's own.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkConnectorArtifactBorder, runConformanceGate } from "../conformance-gate.mjs";
import { loadLiveRules } from "../lib/conformance-rules.mjs";

const sdkRoot = fileURLToPath(new URL("../../..", import.meta.url));
const folders = [];
afterEach(() => {
  while (folders.length) rmSync(folders.pop(), { recursive: true, force: true });
});

const CLEAN = "export const a = 1;\n";
// One use for each rule: the import, the file system, the environment and the connector border rule.
const USES = 'import core from "@/lib/a";\nimport { readFileSync } from "node:fs";\nexport const key = process.env.A;\nexport const mail = ["@cinatra-ai/host:email-routing", core, readFileSync];\n';
const RULES = ["border.connector-creates-artifact", "env-ban.direct-process-env-access", "fs-ban.direct-filesystem-access", "imports.core-internal"];

/** A made-up connector on disk: `manifest` beside its name and kind, and its files. */
function packageOf(manifest, files) {
  const dir = mkdtempSync(join(tmpdir(), "published-source-files-"));
  folders.push(dir);
  const pkg = { name: "@example-org/made-up-connector", version: "0.0.1", cinatra: { kind: "connector" }, ...manifest };
  for (const [rel, text] of Object.entries({ "package.json": JSON.stringify(pkg), ...files })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return { dir, pkg };
}

/** The files with a finding of all four rules in the check of one package; a file with only some of them fails. */
function refusedAlone({ dir }) {
  const result = runConformanceGate({ packageDir: dir, sdkRoot, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  const byFile = new Map();
  for (const { rule, file } of result.blocking.filter((f) => RULES.includes(f.rule))) byFile.set(file, [...(byFile.get(file) ?? []), rule]);
  for (const [file, rules] of byFile) expect([...new Set(rules)].sort(), file).toEqual(RULES);
  return [...byFile.keys()].sort();
}

/** The files with a finding in the reading over all pinned connectors, which hands on no list. */
const refusedAmongAll = ({ dir, pkg }) => [...new Set(checkConnectorArtifactBorder(dir, pkg, loadLiveRules(sdkRoot)).findings.map((f) => f.file))].sort();

describe("a source file that npm publishes is read in both readings", () => {
  it.each([
    ["a pattern over folders", { files: ["src/**/*.ts"] }, ["src/a.ts", "src/in/b.ts"]],
    ["a pattern at the root", { files: ["*.mjs"] }, ["a.mjs"]],
    ["the files of a folder", { files: ["lib/*"] }, ["lib/a.mjs"]],
    ["a folder with ./ before it", { files: ["./src"] }, ["src/a.ts"]],
    ["the start file beside an empty list", { files: [], main: "lib/index.mjs" }, ["lib/index.mjs"]],
    ["the start file outside the list", { files: ["cinatra"], main: "lib/index.mjs" }, ["lib/index.mjs"]],
    ["a command outside the list", { files: ["cinatra"], bin: "tool.mjs" }, ["tool.mjs"]],
    ["no list", {}, ["tools/a.mjs"]],
    ["a built folder", { files: ["dist"] }, ["dist/a.mjs"]],
    ["a folder with brackets in its name", { files: ["src/(in)"] }, ["src/(in)/a.ts"]],
    ["a plain folder", { files: ["src"] }, ["src/a.ts"]],
  ])("%s", (_, manifest, files) => {
    const made = packageOf(manifest, Object.fromEntries(files.map((rel) => [rel, USES])));
    expect(refusedAlone(made)).toEqual(files);
    expect(refusedAmongAll(made)).toEqual(files);
  });
});

describe("a source file that npm does not publish is not read", () => {
  it.each([
    ["left out by an ignore file", { files: ["src"] }, "src/made/a.ts", { "src/.npmignore": "made\n" }],
    ["left out by a pattern", { files: ["src", "!src/**/*.test.ts"] }, "src/a.test.ts", {}],
    ["left out by a name", { files: ["src", "!src/__tests__/"] }, "src/__tests__/a.ts", {}],
    ["beside an empty list", { files: [] }, "src/a.ts", {}],
    ["outside the list", { files: ["src"] }, "tools/a.mjs", {}],
  ])("%s", (_, manifest, left, more) => {
    const made = packageOf(manifest, { "src/index.ts": CLEAN, [left]: USES, ...more });
    expect(refusedAlone(made)).toEqual([]);
    expect(refusedAmongAll(made)).toEqual([]);
  });
});

it("a package without npm's list passes in neither reading", () => {
  // npm is not run for a package that declares workspaces.
  const made = packageOf({ files: ["src"], workspaces: ["in/*"] }, { "src/index.ts": CLEAN });
  const result = runConformanceGate({ packageDir: made.dir, sdkRoot, baseline: {} });
  expect(result.blocking.map((f) => f.rule)).toContain("packlist.pack-dry-run-failed");
  expect(() => refusedAmongAll(made)).toThrow(/npm gives no list .*workspaces/);
});
