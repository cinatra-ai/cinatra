// The five gates below read more than one kind of file on the base, or read it
// in their own way. Each ends red when a file is on the base and cannot be read
// (cinatra#7543). Each gate's main program runs as it is, in this checkout,
// against a made-up base commit: the tree of HEAD with one entry changed. The
// commit lives in an object folder of its own, so nothing is written to the
// repository.
//
// red-first-pin: application-border-gate passes when its file is not on the base
// red-first-pin: connector-artifact-road-gate passes when its file is not on the base
// red-first-pin: host-display-floor-gate passes when its file is not on the base
// red-first-pin: extension-readme-gate passes when its file is not on the base
// red-first-pin: check-conformance-ratchet passes when its file is not on the base
// red-first-pin: application-border-gate passes when the base holds the same files
// red-first-pin: connector-artifact-road-gate passes when the base holds the same files
// red-first-pin: host-display-floor-gate passes when the base holds the same files
// red-first-pin: extension-readme-gate passes when the base holds the same files
// red-first-pin: check-conformance-ratchet passes when the base holds the same files
// red-first-pin: check-conformance-ratchet ends red when its list on the base is an empty file
// red-first-pin: application-border-gate takes a new key of an unchanged file, and the base holds the same packages
// red-first-pin: application-border-gate refuses a new key when a package was deleted

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";
import { KIND_TABLE_MODULE } from "../host-display-floor-gate.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HOST_GATE = "scripts/audit/host-display-floor-gate.mjs";
const README_GATE = "scripts/audit/extension-readme-gate.mjs";
const RATCHET = "scripts/design/check-conformance-ratchet.mjs";
/** `file` is what the gate reads on the base; `variable` names the base, else the first argument does. */
const GATES = [
  { name: "application-border-gate", script: "scripts/audit/application-border-gate.mjs", variable: "APPLICATION_BORDER_BASE", file: "scripts/audit/application-border-gate.baseline.json" },
  { name: "connector-artifact-road-gate", script: "scripts/audit/connector-artifact-road-gate.mjs", variable: "CONNECTOR_ARTIFACT_ROAD_BASE", file: "scripts/audit/connector-artifact-road-gate.baseline.json" },
  { name: "host-display-floor-gate", script: HOST_GATE, variable: "HOST_DISPLAY_FLOOR_BASE", file: "scripts/audit/host-display-floor-gate.baseline.json" },
  { name: "extension-readme-gate", script: README_GATE, variable: "CINATRA_README_GATE_BASE_REF", file: README_GATE },
  { name: "check-conformance-ratchet", script: RATCHET, file: "tests/e2e/design/conformance/allowlist.json" },
];
// These gates stop when an extension is missing, so they never reach the read of
// the base. Their cases skip only in the suite that has just the required
// extensions; every other run keeps them (cinatra#7543).
const NEEDS_EVERY_EXTENSION = new Set(["connector-artifact-road-gate", "host-display-floor-gate", "extension-readme-gate"]);
const REQUIRED_ONLY = requiredOnlyTree();
const itWhereItRuns = (gate) => it.skipIf(REQUIRED_ONLY && NEEDS_EVERY_EXTENSION.has(gate.name));
// The id of an object, a file or a folder, that no object folder holds.
const NOWHERE = "7543".repeat(10);

let objects;
let env;
const git = (args, input = "") =>
  execFileSync("git", args, { cwd: REPO_ROOT, env, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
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

/** The tree `tree` with `entry` (the start of a line of mktree, or null for none) at the path `names`. */
function treeWith(tree, [name, ...rest], entry) {
  const lines = git(["ls-tree", tree]).split("\n");
  const at = lines.findIndex((line) => line.endsWith(`\t${name}`));
  expect(at, name).toBeGreaterThan(-1);
  const now = rest.length ? `040000 tree ${treeWith(lines[at].split(/\s/)[2], rest, entry)}` : entry;
  lines.splice(at, 1, ...(now === null ? [] : [`${now}\t${name}`]));
  return git(["mktree", "--missing"], `${lines.join("\n")}\n`);
}

/**
 * A base: HEAD with `entry` at `path`. It has no parent, so a gate compares
 * with this commit and not with a merge base; the README gate asks git for the
 * files added since the merge base, so its base has HEAD as its parent.
 */
const baseWith = (gate, path, entry) =>
  git(["commit-tree", treeWith("HEAD^{tree}", path.split("/"), entry), ...(gate.script === README_GATE ? ["-p", "HEAD"] : []), "-m", "a made-up base"]);
const NO_FILE = `100644 blob ${NOWHERE}`;
const NO_FOLDER = `040000 tree ${NOWHERE}`;

function run({ script, variable }, base) {
  const r = spawnSync(process.execPath, [script, ...(variable ? [] : [base])], {
    cwd: REPO_ROOT,
    env: { ...env, ...(variable ? { [variable]: base } : {}) },
    encoding: "utf8",
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe.each(GATES)("$name", (gate) => {
  const inThisTree = itWhereItRuns(gate);
  inThisTree.each([
    ["the file", () => baseWith(gate, gate.file, NO_FILE)],
    ["its folder", () => baseWith(gate, dirname(gate.file), NO_FOLDER)],
  ])("ends red and names the file when %s is on the base and cannot be read", (_what, makeBase) => {
    const base = makeBase();
    const r = run(gate, base);
    expect(r.out).toContain(`${gate.file} cannot be read on the base "${base}"`);
    expect(r.status).toBe(1);
  }, 180_000);

  inThisTree(`${gate.name} passes when its file is not on the base`, () => {
    const r = run(gate, baseWith(gate, gate.file, null));
    expect(r.status, r.out).toBe(0);
  }, 180_000);

  inThisTree(`${gate.name} passes when the base holds the same files`, () => {
    const r = run(gate, git(["commit-tree", "HEAD^{tree}", ...(gate.script === README_GATE ? ["-p", "HEAD"] : []), "-m", "a made-up base"]));
    expect(r.status, r.out).toBe(0);
  }, 180_000);

  // The README gate reads its own script on the base, not a list.
  if (gate.script === README_GATE) return;
  inThisTree(`${gate.name} ends red when its list on the base is an empty file`, () => {
    const r = run(gate, baseWith(gate, gate.file, `100644 blob ${git(["hash-object", "-w", "--stdin"])}`));
    expect(r.out).toContain("Unexpected end of JSON input");
    expect(r.status).toBe(1);
  }, 180_000);
});

describe("the other files that host-display-floor-gate reads on the base", () => {
  const gate = GATES.find((g) => g.script === HOST_GATE);
  itWhereItRuns(gate).each([
    ["its own script", HOST_GATE, 1],
    ["the table of the step kinds", KIND_TABLE_MODULE, 2],
  ])("ends red and names %s when it cannot be read", (_what, path, status) => {
    const base = baseWith(gate, path, NO_FILE);
    const r = run(gate, base);
    expect(r.out).toContain(`${path} cannot be read on the base "${base}"`);
    expect(r.status).toBe(status);
  }, 180_000);
});

describe("the packages and files that application-border-gate reads on the base", () => {
  const gate = GATES[0];
  const PACKAGE = "packages/llm/package.json";
  const LIST = JSON.parse(readFileSync(join(REPO_ROOT, gate.file), "utf8"));
  const NEW_KEY = Object.keys(LIST.setup)[0];
  const FILE = NEW_KEY.split(" :: ")[0];
  const blob = (text) => `100644 blob ${git(["hash-object", "-w", "--stdin"], text)}`;
  /** A base whose list does not have NEW_KEY yet: the gate then compares the file of the key with the base. */
  const beforeTheKey = () => {
    const setup = Object.fromEntries(Object.entries(LIST.setup).filter(([key]) => key !== NEW_KEY));
    return treeWith("HEAD^{tree}", gate.file.split("/"), blob(JSON.stringify({ ...LIST, setup })));
  };
  const commit = (tree) => git(["commit-tree", tree, "-m", "a made-up base"]);
  /** A base with one more package, whose manifest is `manifest`. The change then deleted that package. */
  const withPackage = (manifest) => {
    const root = git(["ls-tree", "HEAD^{tree}"]).split("\n");
    const at = root.findIndex((line) => line.endsWith("\tpackages"));
    const extra = git(["mktree", "--missing"], `${manifest}\tpackage.json\n`);
    const packages = git(["mktree"], `${git(["ls-tree", root[at].split(/\s/)[2]])}\n040000 tree ${extra}\tdeleted-later\n`);
    root[at] = `040000 tree ${packages}\tpackages`;
    return commit(git(["mktree"], `${root.join("\n")}\n`));
  };

  it.each([
    ["a package", PACKAGE, () => baseWith(gate, PACKAGE, NO_FILE)],
    ["a package that the change deleted", "packages/deleted-later/package.json", () => withPackage(NO_FILE)],
    ["the folder of the packages", "packages/", () => baseWith(gate, "packages", NO_FOLDER)],
    ["the file of a new key", FILE, () => commit(treeWith(beforeTheKey(), FILE.split("/"), NO_FILE))],
  ])("ends red and names %s that is on the base and cannot be read", (_what, path, makeBase) => {
    const base = makeBase();
    const r = run(gate, base);
    expect(r.out).toContain(`${path} cannot be read on the base "${base}"`);
    expect(r.status).toBe(1);
  }, 180_000);

  it("application-border-gate takes a new key of an unchanged file, and the base holds the same packages", () => {
    const r = run(gate, commit(beforeTheKey()));
    expect(r.status, r.out).toBe(0);
  }, 180_000);

  it("application-border-gate refuses a new key when a package was deleted", () => {
    const root = withPackage(blob('{"name":"@example-org/deleted-later"}'));
    const setup = beforeTheKey();
    const list = git(["ls-tree", setup, "--", gate.file]).split("\t")[0];
    const r = run(gate, commit(treeWith(`${root}^{tree}`, gate.file.split("/"), list)));
    expect(r.out).toContain("the workspace packages changed against the base");
    expect(r.status).toBe(1);
  }, 180_000);
});
