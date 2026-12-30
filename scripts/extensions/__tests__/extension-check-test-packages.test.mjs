// The made-up packages beside the shared rules (cinatra#7011): for each kind one
// good package with no finding and one bad package with one named finding.

import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkExtensionFiles, KNOWN_KINDS, RETIRED_KINDS } from "../../../packages/extensions/check/src/index.mjs";
import { checkSubmissionFiles } from "../../../packages/extensions/check/src/submission-rules.mjs";

const PACKAGES = join(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), "packages/extensions/check/test-packages");

/** What the bad package of each kind is refused for: the rule and the file. */
const BAD = {
  agent: ["roles.program-file-in-agent", "tools/made-up.py"],
  artifact: ["manifest.artifact-extraneous-keys", "package.json"],
  connector: ["manifest.connector-missing-access-config", "cinatra/config.json"],
  skill: ["roles.hitl-declaration-outside-agent", "package.json"],
};

/**
 * Every file under `folder` as the file list of a package. Nothing is skipped: a
 * folder that cannot be read, an empty one and an entry that is neither a file
 * nor a folder are thrown.
 */
function readPackage(folder, inside = "") {
  const entries = readdirSync(join(folder, inside), { withFileTypes: true });
  if (entries.length === 0) throw new Error(`empty folder: ${join(folder, inside)}`);
  return entries.flatMap((entry) => {
    const path = inside ? `${inside}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return readPackage(folder, path);
    if (!entry.isFile()) throw new Error(`neither a file nor a folder: ${join(folder, path)}`);
    return [{ path, bytes: readFileSync(join(folder, path)) }];
  });
}

/** Every finding over one folder, warnings included, the rules for a submission too. */
async function findingsOf(name, kind) {
  const files = readPackage(join(PACKAGES, name));
  return [...checkExtensionFiles(files, { expectedKind: kind }).findings, ...(await checkSubmissionFiles(files)).findings];
}

/** The kind the manifest of a folder names itself. */
const namedKind = (name) => JSON.parse(readFileSync(join(PACKAGES, name, "package.json"), "utf8")).cinatra.kind;

describe("the test packages beside the rules", () => {
  // red-first-expect: ENOENT: no such file or directory
  it("are one good and one bad folder for each kind the check knows, and nothing else", () => {
    const entries = readdirSync(PACKAGES, { withFileTypes: true });
    expect(entries.filter((entry) => !entry.isDirectory())).toEqual([]);
    expect(entries.map((entry) => entry.name).sort()).toEqual(KNOWN_KINDS.flatMap((kind) => [`${kind}-bad`, `${kind}-good`]).sort());
    expect(Object.keys(BAD).sort()).toEqual([...KNOWN_KINDS].sort());
  });

  it.each(KNOWN_KINDS)("the good %s package has no finding, not even a warning", async (kind) => {
    expect(namedKind(`${kind}-good`)).toBe(kind);
    expect(await findingsOf(`${kind}-good`, kind)).toEqual([]);
  });

  it.each(KNOWN_KINDS)("the bad %s package has its one named finding and no other", async (kind) => {
    expect(namedKind(`${kind}-bad`)).toBe(kind);
    expect((await findingsOf(`${kind}-bad`, kind)).map((finding) => [finding.rule, finding.file])).toEqual([BAD[kind]]);
  });

  // A retired kind has no pair: a package that names it is never without a finding.
  it.each(RETIRED_KINDS)("a package of the retired kind %s is warned, so none of it is clean", (kind) => {
    const files = readPackage(join(PACKAGES, "skill-good")).map((file) =>
      file.path === "package.json" ? { path: file.path, bytes: Buffer.from(file.bytes.toString("utf8").replace('"kind": "skill"', `"kind": "${kind}"`)) } : file,
    );
    expect(checkExtensionFiles(files).findings.map((finding) => [finding.rule, finding.severity])).toEqual([["manifest.kind-retired", "advisory"]]);
  });
});

describe("the reader of the test packages", () => {
  const roots = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const folder = () => {
    roots.push(mkdtempSync(join(tmpdir(), "extension-check-packages-")));
    return roots.at(-1);
  };

  it("reads hidden files and files in folders", () => {
    const root = folder();
    mkdirSync(join(root, "a"));
    writeFileSync(join(root, ".hidden"), "1");
    writeFileSync(join(root, "a", "b"), "2");
    expect(readPackage(root).map((file) => file.path).sort()).toEqual([".hidden", "a/b"]);
  });

  it.each([
    ["a folder that is not there", (root) => join(root, "missing"), /ENOENT/],
    ["an empty folder", (root) => root, /empty folder/],
    ["an empty folder inside", (root) => (writeFileSync(join(root, "a"), "1"), mkdirSync(join(root, "b")), root), /empty folder/],
    ["a link", (root) => (symlinkSync("nowhere", join(root, "a")), root), /neither a file nor a folder/],
  ])("fails on %s", (_label, make, message) => {
    expect(() => readPackage(make(folder()))).toThrow(message);
  });
});
