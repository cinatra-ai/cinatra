// A gate that runs its base comparison in its own `main` ends red when its list
// is on the base and cannot be read (cinatra#7543). Each gate runs as it is, in
// this checkout, against a made-up base commit. The commit lives in an object
// folder of its own, so nothing is written to the repository.
//
// red-first-pin: passes when the list of core-extension-import-ban is not on the base
// red-first-pin: passes when the list of core-extension-instance-coupling-ban is not on the base
// red-first-pin: passes when the list of discovery-dispatcher-bypass-ban is not on the base
// red-first-pin: passes when the list of extension-import-ban is not on the base
// red-first-pin: passes when the list of file-size-ratchet is not on the base

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
// The id of a content that no object folder holds.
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

/** A commit that lists `files` in scripts/audit, none of which can be read. */
function baseThatLists(files) {
  let tree = git(["mktree", "--missing"], files.map((name) => `100644 blob ${NOWHERE}\t${name}\n`).join(""));
  for (const folder of ["audit", "scripts"]) tree = git(["mktree"], `040000 tree ${tree}\t${folder}\n`);
  return git(["commit-tree", tree, "-m", "a made-up base"]);
}

function run(gate, variable, base) {
  const r = spawnSync(process.execPath, [`scripts/audit/${gate}.mjs`], { cwd: REPO_ROOT, env: { ...env, [variable]: base }, encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe.each(GATES)("%s", (gate, variable) => {
  const inThisTree = it.skipIf(REQUIRED_ONLY && NEEDS_EVERY_EXTENSION.has(gate));
  inThisTree("ends red and names the file when the list is on the base and cannot be read", () => {
    const base = baseThatLists([`${gate}.baseline.json`]);
    const r = run(gate, variable, base);
    expect(r.out).toContain(`FAIL — ${listOf(gate)} cannot be read on the base "${base}"`);
    expect(r.status).toBe(1);
  }, 120_000);

  inThisTree(`passes when the list of ${gate} is not on the base`, () => {
    const r = run(gate, variable, baseThatLists([]));
    expect(r.status, r.out).toBe(0);
  }, 120_000);
});
