// The five gates below run their base comparison in their own `main` and end red
// when their list is on the base and cannot be read (cinatra#7543). Each gate
// runs as it is, in this checkout, against a made-up base commit. The commit
// lives in an object folder of its own, so nothing is written to the repository.
//
// red-first-pin: passes when the list of core-extension-import-ban is not on the base
// red-first-pin: passes when the list of core-extension-instance-coupling-ban is not on the base
// red-first-pin: passes when the list of discovery-dispatcher-bypass-ban is not on the base
// red-first-pin: passes when the list of extension-import-ban is not on the base
// red-first-pin: passes when the list of file-size-ratchet is not on the base
// red-first-pin: passes when the base holds the same list of core-extension-import-ban
// red-first-pin: passes when the base holds the same list of core-extension-instance-coupling-ban
// red-first-pin: passes when the base holds the same list of discovery-dispatcher-bypass-ban
// red-first-pin: passes when the base holds the same list of extension-import-ban
// red-first-pin: passes when the base holds the same list of file-size-ratchet
// red-first-pin: file-size-ratchet ends red when a ceiling is above the one on the base
// red-first-pin: core-extension-instance-coupling-ban ends red when the scanner number on the base differs by -1
// red-first-pin: core-extension-instance-coupling-ban ends red when the scanner number on the base differs by 1

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const GATES = [
  ["core-extension-import-ban", "CORE_EXT_BAN_BASE"],
  ["core-extension-instance-coupling-ban", "CORE_EXT_INSTANCE_BAN_BASE"],
  ["discovery-dispatcher-bypass-ban", "DISCOVERY_BYPASS_BASE"],
  ["extension-import-ban", "IMPORT_BAN_BASE"],
  ["file-size-ratchet", "WORKSPACE_FILE_SIZE_RATCHET_BASE"],
];
// These gates count the extensions first and stop when one is missing, so they
// never reach the read of the base. Their cases skip only in the suite that has
// just the required extensions; every other run keeps them (cinatra#7543).
const NEEDS_EVERY_EXTENSION = new Set(["core-extension-import-ban", "core-extension-instance-coupling-ban", "extension-import-ban"]);
const REQUIRED_ONLY = requiredOnlyTree();
const listOf = (gate) => `scripts/audit/${gate}.baseline.json`;
// The id of an object, a file or a folder, that no object folder holds.
const NOWHERE = "7543".repeat(10);

let objects;
let env;
const git = (args, input = "") => execFileSync("git", args, { cwd: REPO_ROOT, env, input, encoding: "utf8" }).trim();
beforeAll(() => {
  objects = mkdtempSync(join(tmpdir(), "base-read-objects-"));
  const own = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "objects"], { cwd: REPO_ROOT, encoding: "utf8" });
  const person = { NAME: "fixture", EMAIL: "fixture@example.invalid" };
  env = {
    ...process.env,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: own.trim(),
    GIT_NO_LAZY_FETCH: "1",
    ...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => Object.entries(person).map(([k, v]) => [`GIT_${who}_${k}`, v]))),
  };
});
afterAll(() => rmSync(objects, { recursive: true, force: true }));

/** A commit whose folder scripts/audit is `folder`. */
function baseOf(folder) {
  let tree = folder;
  for (const name of ["audit", "scripts"]) tree = git(["mktree", "--missing"], `040000 tree ${tree}\t${name}\n`);
  return git(["commit-tree", tree, "-m", "a made-up base"]);
}

/** A commit that has `files` (name to the id of the content) in scripts/audit. */
const baseThatLists = (files) =>
  baseOf(git(["mktree", "--missing"], Object.entries(files).map(([name, id]) => `100644 blob ${id}\t${name}\n`).join("")));

/** The id of a file with `text`. */
const fileOf = (text) => git(["hash-object", "-w", "--stdin"], text);

/** The list of `gate` in this checkout. */
const listNow = (gate) => JSON.parse(readFileSync(join(REPO_ROOT, listOf(gate)), "utf8"));

/** A commit that holds `list` as the list of `gate`. */
const baseWith = (gate, list) => baseThatLists({ [`${gate}.baseline.json`]: fileOf(JSON.stringify(list)) });

function run(gate, variable, base) {
  const r = spawnSync(process.execPath, [`scripts/audit/${gate}.mjs`], { cwd: REPO_ROOT, env: { ...env, [variable]: base }, encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const itWhereItRuns = (gate) => it.skipIf(REQUIRED_ONLY && NEEDS_EVERY_EXTENSION.has(gate));

describe.each(GATES)("%s", (gate, variable) => {
  const inThisTree = itWhereItRuns(gate);
  inThisTree.each([
    ["the list", () => baseThatLists({ [`${gate}.baseline.json`]: NOWHERE })],
    ["the folder of the list", () => baseOf(NOWHERE)],
  ])("ends red and names the list when %s is on the base and cannot be read", (_what, makeBase) => {
    const base = makeBase();
    const r = run(gate, variable, base);
    expect(r.out).toContain(`FAIL — ${listOf(gate)} cannot be read on the base "${base}"`);
    expect(r.status).toBe(1);
  }, 120_000);

  inThisTree("ends red when the list on the base is an empty file", () => {
    const r = run(gate, variable, baseThatLists({ [`${gate}.baseline.json`]: fileOf("") }));
    expect(r.out).toContain("Unexpected end of JSON input");
    expect(r.status).toBe(1);
  }, 120_000);

  inThisTree(`passes when the list of ${gate} is not on the base`, () => {
    const r = run(gate, variable, baseThatLists({ "another.baseline.json": fileOf("{}") }));
    expect(r.status, r.out).toBe(0);
  }, 120_000);

  inThisTree(`passes when the base holds the same list of ${gate}`, () => {
    const r = run(gate, variable, baseWith(gate, listNow(gate)));
    expect(r.status, r.out).toBe(0);
  }, 120_000);
});

// What a readable list is compared for. Only the list of file-size-ratchet has
// entries in this checkout. The other four are empty, and nothing in an empty
// list can grow; core-extension-instance-coupling-ban also compares the number
// of its scanner.
describe("the comparison with a list that can be read", () => {
  it("file-size-ratchet ends red when a ceiling is above the one on the base", () => {
    const gate = "file-size-ratchet";
    const list = listNow(gate);
    for (const [path, ceiling] of Object.entries(list.files)) {
      const r = run(gate, "WORKSPACE_FILE_SIZE_RATCHET_BASE", baseWith(gate, { ...list, files: { ...list.files, [path]: ceiling - 1 } }));
      expect(r.out).toContain(`  + ${path}: ${ceiling - 1} -> ${ceiling}\n`);
      expect(r.status).toBe(1);
    }
    expect(Object.keys(list.files)).not.toEqual([]);
  }, 120_000);

  itWhereItRuns("core-extension-instance-coupling-ban").each([-1, 1])(
    "core-extension-instance-coupling-ban ends red when the scanner number on the base differs by %i",
    (by) => {
      const gate = "core-extension-instance-coupling-ban";
      const list = listNow(gate);
      const r = run(gate, "CORE_EXT_INSTANCE_BAN_BASE", baseWith(gate, { ...list, scannerEpoch: list.scannerEpoch + by }));
      expect(r.out).toContain(`FAIL — committed baseline scannerEpoch=${list.scannerEpoch} vs base scannerEpoch=${list.scannerEpoch + by} `);
      expect(r.status).toBe(1);
    },
    120_000,
  );
});
