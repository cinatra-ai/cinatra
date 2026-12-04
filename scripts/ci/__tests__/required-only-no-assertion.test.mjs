// A core test that asserts nothing in the required-only tree fails there
// (cinatra#5525). These tests drive the script's real entry points (runSuite,
// runCheck) on a made-up repository whose test files run under vitest itself:
// a test that returns early because an extension folder is absent asserts
// nothing, and pass 3 (--expect.requireAssertions on the files that hold the
// words `existsSync` and `extensions`) names it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const mod = () => import("../required-only-root-suite.mjs");
const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const write = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const git = (root, ...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });

// A test that returns early when a made-up extension's folder is absent.
const EARLY = [
  'import { existsSync } from "node:fs";',
  'import { expect, it } from "vitest";',
  'it("reads the example-org extension where it is on disk", () => {',
  '  if (!existsSync("extensions/example-org/absent-agent/package.json")) return;',
  "  expect(true).toBe(true);",
  "});",
  'it("asserts", () => expect(1).toBe(1));',
  "",
].join("\n");
// The same file, made to assert before it reads the folder.
const ASSERTS = EARLY.replace("  if (!existsSync", "  expect(typeof existsSync).toBe(\"function\");\n  if (!existsSync");
// A test that asserts nothing, in a file without the two words.
const PLAIN = ['import { it } from "vitest";', 'it("asserts nothing and is no subject", () => {});', ""].join("\n");
// A subject file whose every test is skipped: no test ran, so it is no no-assertion finding.
const SKIPPED = ['import { existsSync } from "node:fs";', 'import { expect, it } from "vitest";', 'it.skip("reads the example-org extensions folder", () => expect(existsSync("extensions")).toBe(false));', ""].join("\n");
// A subject file whose every test asserts.
const OK = ['import { existsSync } from "node:fs";', 'import { expect, it } from "vitest";', 'it("names the extensions folder", () => expect(existsSync("extensions")).toBe(false));', ""].join("\n");

// A subject-worded file that asserts through Node's assert module: it passes, and
// --expect.requireAssertions (which counts `expect` only) would call it assertionless.
const NODE_ASSERT = [
  'import assert from "node:assert/strict";',
  'import { existsSync } from "node:fs";',
  'import { it } from "vitest";',
  'it("finds no example-org folder under extensions", () => assert.equal(existsSync("extensions/example-org/absent-agent"), false));',
  "",
].join("\n");
// The same file without the assert module, its test returning early: it asserts nothing.
const NODE_ASSERT_GONE = [
  'import { existsSync } from "node:fs";',
  'import { expect, it } from "vitest";',
  'it("finds no example-org folder under extensions", () => {',
  '  if (!existsSync("extensions/example-org/absent-agent/package.json")) return;',
  "  expect(true).toBe(true);",
  "});",
  "",
].join("\n");

/** A made-up repository with a root suite (`vitest run`) and its list; vitest comes from this repository. */
async function suiteRepo({ files = {}, noAssertions, fullySkipped, early = EARLY, extra = {} } = {}) {
  const { LIST_REL, REPO_ROOT } = await mod();
  const root = mkdtempSync(join(tmpdir(), "required-only-none-"));
  dirs.push(root);
  write(root, "package.json", JSON.stringify({ name: "example-org-core", private: true, type: "module", scripts: { "test:root": "vitest run" } }));
  // The repository's own setting (pnpm-workspace.yaml): pnpm 11 runs no implicit install before the nested `pnpm exec`.
  write(root, "pnpm-workspace.yaml", "verifyDepsBeforeRun: false\n");
  write(root, ".gitignore", "node_modules\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  write(root, "src/early.test.mjs", early);
  write(root, "src/plain.test.mjs", PLAIN);
  write(root, "src/ok.test.mjs", OK);
  for (const [rel, body] of Object.entries(extra)) write(root, rel, body);
  write(root, LIST_REL, JSON.stringify({ note: "test", ...(noAssertions ? { noAssertions } : {}), ...(fullySkipped ? { fullySkipped } : {}), files }));
  write(root, "scripts/ci/required-only-signal-readers.list.json", JSON.stringify({ note: "test", signalReaders: {} }));
  return root;
}
const text = (r) => r.lines.join("\n");
const RUN = 120_000;

describe("a test that asserts nothing in the required-only tree (cinatra#5525)", () => {
  it("pass 3 names a subject file whose test returns early; a file without the two words is not run there", async () => {
    const { runSuite, REQUIRE_ASSERTIONS } = await mod();
    expect(REQUIRE_ASSERTIONS).toBe("--expect.requireAssertions");
    const root = await suiteRepo();
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/pass 1 OK/);
    expect(text(r)).toMatch(/pass 3: 1 file\(s\) have a test that RAN and asserted nothing[\s\S]*ADD them[\s\S]*"src\/early\.test\.mjs": "cinatra#4853"/);
    expect(text(r)).not.toMatch(/plain\.test\.mjs/);
    expect(text(r)).not.toMatch(/"src\/ok\.test\.mjs"/);
  }, RUN);

  it("a listed file named in `noAssertions` is accepted by pass 2 and proven by pass 3", async () => {
    const { runSuite } = await mod();
    const root = await suiteRepo({ files: { "src/early.test.mjs": "cinatra#4853" }, noAssertions: ["src/early.test.mjs"] });
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toMatch(/pass 2 OK[\s\S]*proven by pass 3/);
    expect(text(r)).toMatch(/pass 3 OK — 2 file\(s\)/);
  }, RUN);

  it("a file named in `noAssertions` that asserts in pass 3 fails the run", async () => {
    const { runSuite } = await mod();
    const root = await suiteRepo({ files: { "src/early.test.mjs": "cinatra#4853" }, noAssertions: ["src/early.test.mjs"], early: ASSERTS });
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/named in the list's `noAssertions` do not fail in pass 3 with the no-assertion error alone[\s\S]*- src\/early\.test\.mjs \(passed\)/);
  }, RUN);

  it("a file named in `noAssertions` without the two words is not run in pass 3 and fails the run", async () => {
    const { runSuite } = await mod();
    const root = await suiteRepo({ files: { "src/early.test.mjs": "cinatra#4853", "src/plain.test.mjs": "cinatra#4853" }, noAssertions: ["src/early.test.mjs", "src/plain.test.mjs"] });
    const r = runSuite({ root, env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/do not hold both words `existsSync` and `extensions`[\s\S]*- src\/plain\.test\.mjs/);
  }, RUN);

  it("a subject file whose tests are all skipped is not a finding; named in `noAssertions`, it is told it belongs in `fullySkipped`", async () => {
    const { runSuite } = await mod();
    const named = await suiteRepo({ files: { "src/early.test.mjs": "cinatra#4853", "src/skipped.test.mjs": "cinatra#4853" }, noAssertions: ["src/early.test.mjs", "src/skipped.test.mjs"], extra: { "src/skipped.test.mjs": SKIPPED } });
    const r = runSuite({ root: named, env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/do not fail in pass 3 with the no-assertion error alone[\s\S]*belongs in `fullySkipped`[\s\S]*- src\/skipped\.test\.mjs \(skipped\)/);
    expect(text(r)).not.toMatch(/- src\/early\.test\.mjs/);
    // Unlisted, pass 1 reports it as fully skipped and pass 3 does not name it.
    const bare = runSuite({ root: await suiteRepo({ files: { "src/early.test.mjs": "cinatra#4853" }, noAssertions: ["src/early.test.mjs"], extra: { "src/skipped.test.mjs": SKIPPED } }), env: {} });
    expect(bare.ok, text(bare)).toBe(false);
    expect(text(bare)).toMatch(/1 file\(s\) ran no test[\s\S]*"src\/skipped\.test\.mjs"/);
    expect(text(bare)).toMatch(/pass 3 OK — 3 file\(s\)/);
  }, RUN);

  it("a subject-worded file that asserts through node:assert is no pass 3 subject and no finding; the same file asserting nothing through `expect` is a finding", async () => {
    const { runSuite } = await mod();
    const listed = { files: { "src/early.test.mjs": "cinatra#4853" }, noAssertions: ["src/early.test.mjs"] };
    const left = runSuite({ root: await suiteRepo({ ...listed, extra: { "src/assert.test.mjs": NODE_ASSERT } }), env: {} });
    expect(left.ok, text(left)).toBe(true);
    expect(text(left)).toMatch(/pass 1 OK/);
    expect(text(left)).toMatch(/pass 3 OK — 2 file\(s\)/);
    expect(text(left)).not.toMatch(/"src\/assert\.test\.mjs"/);
    const gone = runSuite({ root: await suiteRepo({ ...listed, extra: { "src/assert.test.mjs": NODE_ASSERT_GONE } }), env: {} });
    expect(gone.ok, text(gone)).toBe(false);
    expect(text(gone)).toMatch(/pass 3: 1 file\(s\) have a test that RAN and asserted nothing[\s\S]*"src\/assert\.test\.mjs": "cinatra#4853"/);
  }, RUN);

  it("an assert import is read by the parser: a multiline import counts; one inside a template fixture or a block comment, or one that brings only a type, does not", async () => {
    const { runSuite } = await mod();
    const multi = NODE_ASSERT.replace('import assert from "node:assert/strict";', 'import {\n  strict as assert,\n} from "node:assert";');
    const fixture = `${NODE_ASSERT_GONE}const SOURCE = \`\nimport assert from "node:assert/strict";\n\`;\nvoid SOURCE;\n`;
    const comment = `/*\nimport assert from "node:assert";\n*/\n${NODE_ASSERT_GONE}`;
    const typed = `import { type AssertionError } from "node:assert";\nexport type Seen = AssertionError;\n${NODE_ASSERT_GONE}`;
    const listed = { files: { "src/early.test.mjs": "cinatra#4853" }, noAssertions: ["src/early.test.mjs"] };
    const r = runSuite({ root: await suiteRepo({ ...listed, extra: { "src/multi.test.mjs": multi, "src/fixture.test.mjs": fixture, "src/comment.test.mjs": comment, "src/typed.test.ts": typed } }), env: {} });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toMatch(/pass 1 OK/);
    expect(text(r)).toMatch(/pass 3: 3 file\(s\) have a test that RAN and asserted nothing[\s\S]*"src\/comment\.test\.mjs": "cinatra#4853"[\s\S]*"src\/fixture\.test\.mjs": "cinatra#4853"[\s\S]*"src\/typed\.test\.ts": "cinatra#4853"/);
    expect(text(r)).not.toMatch(/"src\/multi\.test\.mjs"/);
  }, RUN);

  it("assertsUncounted reads each way a file loads the assert module, and nothing else; the two words stay a plain text test", async () => {
    const { assertsUncounted, isSubject, subjectText, ASSERT_MODULES } = await mod();
    expect(typeof assertsUncounted).toBe("function");
    expect(ASSERT_MODULES).toEqual(["node:assert", "node:assert/strict", "assert", "assert/strict"]);
    const words = 'existsSync(join("extensions", x));\n';
    for (const code of [
      'import assert from "node:assert";',
      "import assert from 'node:assert/strict';",
      'import {\n  strict as assert,\n} from "node:assert";',
      'import * as assert from "assert/strict";',
      'const assert = require("node:assert/strict");',
      'const assert = await import("assert");',
      "const assert = await import(`node:assert`);",
    ]) {
      expect(assertsUncounted("src/a.test.mjs", `${words}${code}\n`), code).toBe(true);
      expect(isSubject("src/a.test.mjs", `${words}${code}\n`), code).toBe(false);
    }
    expect(assertsUncounted("src/a.test.ts", 'import assert = require("node:assert");\n')).toBe(true);
    expect(assertsUncounted("src/a.test.ts", 'import type { AssertionError } from "node:assert";\n')).toBe(false);
    // A declaration counts only when it brings a value binding.
    expect(assertsUncounted("src/a.test.ts", 'import { type AssertionError, strict as assert } from "node:assert";\n')).toBe(true);
    for (const code of [
      'import { type AssertionError } from "node:assert";',
      'import type assert = require("node:assert");',
      'type T = typeof import("node:assert");',
      'import "node:assert";',
      'export { strict } from "node:assert";',
    ]) {
      expect(assertsUncounted("src/a.test.ts", `${words}${code}\n`), code).toBe(false);
      expect(isSubject("src/a.test.ts", `${words}${code}\n`), code).toBe(true);
    }
    for (const code of [
      'import { expect } from "vitest";',
      'import assertions from "node:assertions";',
      'const SOURCE = `\nimport assert from "node:assert/strict";\n`;',
      '/*\nimport assert from "node:assert";\n*/',
      '// const assert = require("node:assert");',
      'expect(text).toMatch(/from "node:assert"/);',
      'const name = "assert"; const assert = await import(`node:${name}`);',
    ]) {
      expect(assertsUncounted("src/a.test.mjs", `${words}${code}\n`), code).toBe(false);
      expect(isSubject("src/a.test.mjs", `${words}${code}\n`), code).toBe(true);
    }
    expect(subjectText('import assert from "node:assert";\nexistsSync("extensions")')).toBe(true);
  });

  it("a subject-worded file whose test asserts through vitest's expectTypeOf is no pass 3 subject; the whole run passes", async () => {
    const { runSuite, assertsUncounted } = await mod();
    expect(typeof assertsUncounted).toBe("function");
    const typeOnly = [
      'import { existsSync } from "node:fs";',
      'import { expectTypeOf, it } from "vitest";',
      'it("types the example-org extensions folder check", () => expectTypeOf(existsSync).returns.toEqualTypeOf<boolean>());',
      "",
    ].join("\n");
    const listed = { files: { "src/early.test.mjs": "cinatra#4853" }, noAssertions: ["src/early.test.mjs"] };
    const r = runSuite({ root: await suiteRepo({ ...listed, extra: { "src/types.test.ts": typeOnly } }), env: {} });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toMatch(/pass 3 OK — 2 file\(s\)/);
    expect(text(r)).not.toMatch(/"src\/types\.test\.ts"/);
  }, RUN);

  it("vitest's type assertions count only as a value import or a call through a namespace import of vitest", async () => {
    const { assertsUncounted, isSubject, TYPE_ASSERTIONS } = await mod();
    expect(typeof assertsUncounted).toBe("function");
    expect(TYPE_ASSERTIONS).toEqual(["expectTypeOf", "assertType"]);
    const words = 'existsSync(join("extensions", x));\n';
    for (const code of [
      'import { expectTypeOf, it } from "vitest";',
      'import { assertType } from "vitest";',
      'import { expectTypeOf as typeOf } from "vitest";',
      'import * as v from "vitest";\nv.expectTypeOf(1).toBeNumber();',
    ]) {
      expect(assertsUncounted("src/a.test.ts", `${words}${code}\n`), code).toBe(true);
      expect(isSubject("src/a.test.ts", `${words}${code}\n`), code).toBe(false);
    }
    for (const code of [
      'import { type ExpectTypeOf, it } from "vitest";',
      'import type { expectTypeOf } from "vitest";',
      'import { it, expect } from "vitest";',
      'import * as v from "vitest";\nv.it("x", () => v.expect(1).toBe(1));',
      'import { expectTypeOf } from "expect-type-elsewhere";',
      'const SOURCE = `\nimport { expectTypeOf } from "vitest";\n`;',
    ]) {
      expect(assertsUncounted("src/a.test.ts", `${words}${code}\n`), code).toBe(false);
      expect(isSubject("src/a.test.ts", `${words}${code}\n`), code).toBe(true);
    }
  });

  it("the three records stay apart: `noAssertions` holds only files of `files`, never one in `fullySkipped`", async () => {
    const { runCheck, LIST_REL } = await mod();
    const root = await suiteRepo();
    write(root, LIST_REL, JSON.stringify({ note: "t", fullySkipped: ["src/early.test.mjs"], noAssertions: ["src/early.test.mjs"], files: { "src/early.test.mjs": "cinatra#4853" } }));
    const both = runCheck({ root, env: {} });
    expect(both.ok, text(both)).toBe(false);
    expect(text(both)).toMatch(/both `fullySkipped` \(no test ran\) and `noAssertions`/);
    write(root, LIST_REL, JSON.stringify({ note: "t", skippedInBothTrees: { "src/early.test.mjs": "a manual proof" }, noAssertions: ["src/early.test.mjs"], files: {} }));
    const everywhere = runCheck({ root, env: {} });
    expect(everywhere.ok, text(everywhere)).toBe(false);
    expect(text(everywhere)).toMatch(/`noAssertions` names file\(s\) its `files` does not hold: src\/early\.test\.mjs/);
  });

  it("reads the no-assertion error from a report row exactly; `noAssertions` holds only listed files", async () => {
    const { noAssertionStatus, parseNoAssertions, NO_ASSERTION_ERROR, subjectText } = await mod();
    expect(NO_ASSERTION_ERROR).toBe("Error: expected any number of assertion, but got none");
    const t = (status, ...failureMessages) => ({ status, failureMessages });
    const none = `${NO_ASSERTION_ERROR}\n    at x (y.ts:1:1)`;
    expect(noAssertionStatus({ status: "failed", assertionResults: [t("failed", none), t("passed")] })).toBe("asserts nothing");
    expect(noAssertionStatus({ status: "failed", assertionResults: [t("failed", none), t("failed", "AssertionError: expected 1 to be 2")] })).toBe("mixed");
    expect(noAssertionStatus({ status: "failed", assertionResults: [t("failed", `x ${NO_ASSERTION_ERROR}`)] })).toBe("failed");
    expect(noAssertionStatus({ status: "passed", assertionResults: [t("passed")] })).toBe("passed");
    expect(noAssertionStatus({ status: "passed", assertionResults: [t("skipped"), t("todo")] })).toBe("skipped");
    expect(() => parseNoAssertions(JSON.stringify({ files: {}, noAssertions: ["src/x.test.ts"] }), [])).toThrow(/does not hold/);
    expect(subjectText('existsSync(join("extensions", x))')).toBe(true);
    expect(subjectText('existsSync(x); readdirSync("extensionsFolder")')).toBe(false);
    expect(subjectText('statSync("extensions/example-org/a")')).toBe(false);
  });

  it("against a base without the rule's word, a new row is accepted only when `noAssertions` names it; after that the list only shrinks", async () => {
    const { runCheck, LIST_REL, SCRIPT_REL, SKIP_RULE, NO_ASSERTION_RULE } = await mod();
    expect(NO_ASSERTION_RULE).toBe("A_TEST_THAT_ASSERTS_NOTHING_DID_NOT_PASS");
    const root = await suiteRepo();
    write(root, SCRIPT_REL, `// reads ${LIST_REL}; ${SKIP_RULE}, before the no-assertion rule\n`);
    git(root, "init", "-q");
    git(root, "config", "user.email", "t@example.invalid");
    git(root, "config", "user.name", "t");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    const env = { REQUIRED_ONLY_LIST_BASE: "HEAD" };
    const grown = { "src/early.test.mjs": "cinatra#4853" };
    write(root, LIST_REL, JSON.stringify({ note: "t", files: grown }));
    const bare = runCheck({ root, env });
    expect(bare.ok, text(bare)).toBe(false);
    expect(text(bare)).toMatch(/accepted only when the list's `noAssertions` names it[\s\S]*\+ src\/early\.test\.mjs/);
    write(root, LIST_REL, JSON.stringify({ note: "t", noAssertions: ["src/early.test.mjs"], files: grown }));
    const named = runCheck({ root, env });
    expect(named.ok, text(named)).toBe(true);
    expect(text(named)).toMatch(/brings in the rule[\s\S]*\+ src\/early\.test\.mjs/);
    write(root, SCRIPT_REL, `// reads ${LIST_REL}; ${SKIP_RULE}; ${NO_ASSERTION_RULE}\n`);
    write(root, LIST_REL, JSON.stringify({ note: "t", files: {} }));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 2");
    write(root, LIST_REL, JSON.stringify({ note: "t", noAssertions: ["src/early.test.mjs"], files: grown }));
    const later = runCheck({ root, env });
    expect(later.ok).toBe(false);
    expect(text(later)).toMatch(/GREW/);
  });

  it("the record table holds `noAssertions` as a row: passed in pass 2, asserts nothing in pass 3, passed (asserts) in the full tree", async () => {
    const { RECORDS, recordOf } = await mod();
    expect(RECORDS?.noAssertions).toEqual({ requiredOnly: "passed", pass3: "asserts nothing", fullTree: "passed" });
    expect(RECORDS.unlisted.pass3).toBe("asserts");
    for (const r of ["files", "fullySkipped", "skippedInBothTrees"]) expect(RECORDS[r].pass3, r).toBe(null);
    expect(recordOf("src/a.test.mjs", { noAssertions: new Set(["src/a.test.mjs"]) })).toBe("noAssertions");
  });

  it("the full-tree proof runs a `noAssertions` row with --expect.requireAssertions and requires that it asserts there", async () => {
    const { proveSkippedInFullTree, ASSERTS_NOTHING_WITH_EXTENSIONS } = await mod();
    expect(typeof ASSERTS_NOTHING_WITH_EXTENSIONS).toBe("string");
    const named = { files: { "src/early.test.mjs": "cinatra#4853" }, noAssertions: ["src/early.test.mjs"] };
    // The made-up extension folder is absent here, so the row asserts nothing in "the full tree" too.
    const absent = proveSkippedInFullTree({ root: await suiteRepo(named), env: process.env });
    expect(absent.rows).toEqual(["src/early.test.mjs"]);
    expect(absent.failures).toEqual([expect.objectContaining({ file: "src/early.test.mjs", record: "noAssertions", status: "asserts nothing", message: ASSERTS_NOTHING_WITH_EXTENSIONS })]);
    const root = await suiteRepo(named);
    write(root, "extensions/example-org/absent-agent/package.json", "{}\n");
    const present = proveSkippedInFullTree({ root, env: process.env });
    expect(present.failures).toEqual([]);
  }, RUN);

  it("`noAssertions` is a field of the unit lists only: the packages list takes it flat; the integration lists refuse it", async () => {
    const { parseNoAssertions } = await mod();
    expect(typeof parseNoAssertions).toBe("function");
    const text = JSON.stringify({ noAssertions: ["packages/x/src/a.test.ts"] });
    expect(parseNoAssertions(text, ["packages/x/src/a.test.ts"], new Set(), "packages")).toEqual(new Set(["packages/x/src/a.test.ts"]));
    for (const suite of ["agents-integration", "root-integration"]) expect(() => parseNoAssertions(text, ["packages/x/src/a.test.ts"], new Set(), suite), suite).toThrow(/not taken by the .* list/);
  });

  it("against a base with neither rule's word, every new row needs `fullySkipped` or `noAssertions`", async () => {
    const { runCheck, LIST_REL, SCRIPT_REL, NO_ASSERTION_RULE } = await mod();
    expect(NO_ASSERTION_RULE).toBe("A_TEST_THAT_ASSERTS_NOTHING_DID_NOT_PASS");
    const root = await suiteRepo();
    write(root, SCRIPT_REL, `// reads ${LIST_REL}, before both rules\n`);
    git(root, "init", "-q");
    git(root, "config", "user.email", "t@example.invalid");
    git(root, "config", "user.name", "t");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    const env = { REQUIRED_ONLY_LIST_BASE: "HEAD" };
    const grown = { "src/early.test.mjs": "cinatra#4853", "src/ok.test.mjs": "cinatra#4853" };
    write(root, LIST_REL, JSON.stringify({ note: "t", noAssertions: ["src/early.test.mjs"], files: grown }));
    const one = runCheck({ root, env });
    expect(one.ok, text(one)).toBe(false);
    expect(text(one)).toMatch(/`fullySkipped` names it \(or its `noAssertions`\); these are not:\n {2}\+ src\/ok\.test\.mjs$/);
    write(root, LIST_REL, JSON.stringify({ note: "t", noAssertions: ["src/early.test.mjs"], fullySkipped: ["src/ok.test.mjs"], files: grown }));
    const both = runCheck({ root, env });
    expect(both.ok, text(both)).toBe(true);
    expect(text(both)).toMatch(/brings in the rule[\s\S]*\+ src\/early\.test\.mjs[\s\S]*\+ src\/ok\.test\.mjs/);
  });
});
