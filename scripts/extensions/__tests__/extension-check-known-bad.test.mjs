// The list step of the check service: the package and the libraries it brings, compared with a
// list of known-bad packages. Every name and record here is made up.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Header } from "tar";

// Loaded so that, where the step is not there, each test fails by its own assertion.
const { installedPackages, knownBadFindings, knownList } = await import("../../../docker/extension-check/known-bad.mjs").catch(() => ({}));
const { KNOWN_BAD_FIXES } = await import("../../../packages/extensions/check/src/known-bad-findings.mjs").catch(() => ({}));
const { createCheckServer } = await import("../../../docker/extension-check/server.mjs");
beforeEach(() => expect(knownBadFindings, "the service has its list step").toBeTypeOf("function"));

const HARMFUL = "packages.known-harmful";
const CRITICAL = "packages.known-critical-hole";
const harmfulMessage = (name, version) => `The package contains code that is known to be harmful. Package: ${name} ${version}`;
const criticalMessage = (name, version) => `A library has a known critical security hole. Library: ${name} ${version}`;

const scratch = [];
const servers = [];
const folder = () => {
  const made = mkdtempSync(join(tmpdir(), "known-bad-test-"));
  scratch.push(made);
  return made;
};
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  for (const made of scratch.splice(0)) rmSync(made, { recursive: true, force: true });
});

const harmful = (more = { versions: ["1.0.0"] }) => ({ id: "MAL-0000-1", kind: "harmful", ...more });
const critical = (more = { versions: ["1.0.0"] }) => ({ id: "GHSA-made-up", kind: "critical", ...more });
const listOf = (packages) => ({ day: "2027-01-01", packages: new Map(Object.entries(packages)) });
const one = (name, version) => ({ installed: [{ name, version, file: "package.json" }], unread: 0, omitted: 0 });

/** What one installed version is, against entries of its name: the rules found and the count of the rest. */
async function judged(version, ...entries) {
  const { findings, notCompared } = await knownBadFindings(one("made-up", version), listOf({ "made-up": entries }));
  return [findings.map((finding) => finding.rule), notCompared];
}
const ranges = (...list) => critical({ ranges: list });
const HIT = [[CRITICAL], 0];
const PASS = [[], 0];

// A version with its letter in front, put together here.
const LED_BY_V = ["v", "1.2.3"].join("");

describe("a version against an entry", () => {
  it.each([
    ["the first version of a range", "1.0.0", ranges({ introduced: "1.0.0", fixed: "2.0.0" }), HIT],
    ["the fixed version", "2.0.0", ranges({ introduced: "1.0.0", fixed: "2.0.0" }), PASS],
    ["before a range", "0.9.9", ranges({ introduced: "1.0.0" }), PASS],
    ["a range without a fixed version", "99.0.0", ranges({ introduced: "1.0.0" }), HIT],
    ["the last affected version", "2.0.0", ranges({ introduced: "1.0.0", last_affected: "2.0.0" }), HIT],
    ["after the last affected version", "2.0.1", ranges({ introduced: "1.0.0", last_affected: "2.0.0" }), PASS],
    ["a pre-release before the fixed version", "2.0.0-rc.1", ranges({ introduced: "1.0.0", fixed: "2.0.0" }), HIT],
    ["a pre-release before the introduced version", "1.0.0-alpha", ranges({ introduced: "1.0.0" }), PASS],
    ["pre-releases in their order", "1.0.0-alpha.10", ranges({ introduced: "1.0.0-alpha.9", fixed: "1.0.0-beta" }), HIT],
    ["a second range of one entry", "3.1.0", ranges({ introduced: "1.0.0", fixed: "2.0.0" }, { introduced: "3.0.0", fixed: "4.0.0" }), HIT],
    ["between two ranges", "2.5.0", ranges({ introduced: "1.0.0", fixed: "2.0.0" }, { introduced: "3.0.0", fixed: "4.0.0" }), PASS],
    ["from the first version on: a pre-release of 0.0.0", "0.0.0-alpha", ranges({ introduced: "0" }), HIT],
    ["from the first version, before the fixed one", "0.0.1", ranges({ introduced: "0", fixed: "0.0.2" }), HIT],
    ["another listed version", "1.0.1", critical(), PASS],
  ])("%s", async (_label, version, entry, expected) => expect(await judged(version, entry)).toEqual(expected));

  it("names each kind once, with its own sentence and fix", async () => {
    const { findings, notCompared } = await knownBadFindings(one("made-up", "1.0.0"), listOf({ "made-up": [critical(), critical(), harmful()] }));
    expect(findings.map(({ rule, severity, file, detail }) => [rule, severity, file, detail])).toEqual([
      [CRITICAL, "error", "package.json", criticalMessage("made-up", "1.0.0")],
      [HARMFUL, "error", "package.json", harmfulMessage("made-up", "1.0.0")],
    ]);
    expect(notCompared).toBe(0);
    expect(Object.keys(KNOWN_BAD_FIXES)).toEqual([HARMFUL, CRITICAL, "packages.too-many-to-compare"]);
    for (const fix of Object.values(KNOWN_BAD_FIXES)) expect(fix).toMatch(/submit the package again\.$|within its limit\.$/);
  });

  it("has nothing for a name that the list lacks", async () => {
    expect(await knownBadFindings(one("other", "1.0.0"), listOf({ "made-up": [critical()] }))).toEqual({ findings: [], notCompared: 0 });
  });
});

const json = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
const installed = (files) => {
  const result = installedPackages(new Map(Object.entries(files).map(([path, value]) => [path, json(value)])));
  return { ...result, installed: result.installed.map(({ name, version, file }) => [name, version, file]) };
};

describe("what a package installs", () => {
  const names = (result) => result.installed.map(([name, version]) => `${name}@${version}`);
  const manifest = (more = {}) => ({ name: "made-up-package", version: "1.0.0", ...more });
  const lockOf = (packages, version = 3) => ({ lockfileVersion: version, packages });

  it("is read from its manifest, the libraries it ships and its npm locks", () => {
    expect(installed({
      "package.json": manifest({ dependencies: { exact: "2.0.0" }, devDependencies: { development: "6.0.0" }, peerDependencies: { peer: "7.0.0" } }),
      "node_modules/shipped/package.json": { name: "shipped", version: "1.1.0", dependencies: { "not-shipped": "1.0.0" } },
      "node_modules/@scope/shipped/package.json": "\uFEFF" + JSON.stringify({ version: "1.2.0" }),
      "node_modules/shipped/node_modules/deeper/package.json": { name: "deeper", version: "1.3.0" },
      "node_modules/shipped/sub/package.json": { name: "not-a-library", version: "1.0.0" },
      "node_modules/shipped/package-lock.json": lockOf({ "node_modules/locked": { version: "9.0.0" } }),
      "pnpm-lock.yaml": "packages: { pnpm-only: {} }",
      "yarn.lock": "yarn-only@1.0.0:",
    })).toEqual({
      unread: 0,
      omitted: 0,
      installed: [
        ["made-up-package", "1.0.0", "package.json"],
        ["shipped", "1.1.0", "node_modules/shipped/package.json"],
        ["@scope/shipped", "1.2.0", "node_modules/@scope/shipped/package.json"],
        ["deeper", "1.3.0", "node_modules/shipped/node_modules/deeper/package.json"],
        ["locked", "9.0.0", "node_modules/shipped/package-lock.json"],
        ["exact", "2.0.0", "package.json"],
      ],
    });
  });

  it("reads of a lock only its `packages`, by folder, with the name npm recorded", () => {
    const lock = {
      ...lockOf({ "": { name: "made-up-package" }, "node_modules/plain": { version: "1.0.0" }, "node_modules/alias": { name: "real", version: "2.0.0" },
        "node_modules/a/node_modules/@scope/nested": { version: "3.0.0" }, "node_modules/@made-node_modules/widget": { version: "4.0.0" },
        "node_modules/dev": { version: "5.0.0", dev: true }, "made_node_modules/other": { version: "6.0.0" }, "vendor/workspace": { version: "7.0.0" } }, 2),
      dependencies: { "tree-only": { version: "8.0.0" } },
    };
    expect(names(installed({ "npm-shrinkwrap.json": lock }))).toEqual(["plain@1.0.0", "real@2.0.0", "@scope/nested@3.0.0", "@made-node_modules/widget@4.0.0", "dev@5.0.0"]);
  });

  it.each([
    ["an address", "https://example.com/b.tgz"],
    ["a git source", `org/demo#${LED_BY_V}`],
    ["a file", "file:vendor/demo.tgz"],
    ["an alias", "npm:other@1.2.3"],
    ["a range", "^1.2.3"],
    ["a version that is not plain", LED_BY_V],
    ["a version with build data", "1.2.3+build"],
    ["a pre-release number too large to compare", "1.0.0-9007199254740992"],
    ["no version", undefined],
  ])("counts %s and never interprets it", async (_label, version) => {
    const read = installedPackages(new Map([["npm-shrinkwrap.json", json(lockOf({ "node_modules/demo": { version } }))]]));
    expect([read.installed, read.unread]).toEqual([[], 1]);
    // Also where every version of the name is listed: no finding follows, and no sentence has the text.
    expect(await knownBadFindings(read, listOf({ demo: [harmful({ ranges: [{ introduced: "0" }] })] }))).toEqual({ findings: [], notCompared: 1 });
  });

  it("takes no archive name as a version, and passes over a spec that is no text", () => {
    const lock = installed({ "npm-shrinkwrap.json": lockOf({ "node_modules/demo": { version: "1.2.3-beta.tgz" } }) });
    expect([names(lock), lock.unread]).toEqual([[], 1]);
    const dependencies = installed({ "package.json": manifest({ dependencies: { demo: { toString: 0 }, other: "2.0.0" } }) });
    expect([names(dependencies), dependencies.unread]).toEqual([["made-up-package@1.0.0", "other@2.0.0"], 1]);
  });

  it("does not read a lock without `packages`", () => {
    const old = { lockfileVersion: 1, dependencies: { "tree-only": { version: "8.0.0" } } };
    const read = installed({ "package.json": manifest({ dependencies: { demo: "1.0.0" } }), "package-lock.json": old });
    expect([names(read), read.unread]).toEqual([["made-up-package@1.0.0", "demo@1.0.0"], 1]);
  });

  it("compares the pinned dependencies of the manifest and the libraries of the lock, each once", () => {
    const package_ = manifest({ dependencies: { demo: "1.0.0", ranged: "^2.0.0", archive: "1.2.3+local.tgz", beta: "1.2.3-beta.TAR.GZ" } });
    for (const file of ["npm-shrinkwrap.json", "package-lock.json"]) {
      const withLock = installed({ "package.json": package_, [file]: lockOf({ "node_modules/demo": { version: "1.0.0" }, "node_modules/other": { version: "3.0.0" } }) });
      expect([names(withLock), withLock.unread]).toEqual([["made-up-package@1.0.0", "demo@1.0.0", "other@3.0.0"], 3]);
    }
  });

  it.each([
    ["an empty `packages`", { lockfileVersion: 3, packages: {} }],
    ["an odd version of its own", { lockfileVersion: 1, packages: {} }],
  ])("finds the listed pin of the manifest beside a lock with %s", async (_label, lock) => {
    const read = installedPackages(new Map([["package.json", json(manifest({ dependencies: { demo: "1.0.0" } }))], ["package-lock.json", json(lock)]]));
    const { findings } = await knownBadFindings(read, listOf({ demo: [harmful()] }));
    expect(findings.map((finding) => [finding.rule, finding.file])).toEqual([[HARMFUL, "package.json"]]);
  });

  it("takes an optional dependency in the place of a dependency of the same name, as npm does", () => {
    const read = installed({ "package.json": manifest({ dependencies: { pinned: "1.0.0", broken: 5 }, optionalDependencies: { pinned: "2.0.0", broken: "3.0.0" } }) });
    expect([names(read), read.unread]).toEqual([["made-up-package@1.0.0", "pinned@2.0.0", "broken@3.0.0"], 0]);
  });

  it("takes the folder name for a library that records none, and counts a package without one", () => {
    expect(names(installed({
      "node_modules/unnamed/package.json": { version: "1.0.0" },
      "node_modules/other/package.json": { name: "recorded", version: "2.0.0" },
      "npm-shrinkwrap.json": lockOf({ "node_modules/@made-up/locked": { version: "3.0.0" } }),
    }))).toEqual(["unnamed@1.0.0", "recorded@2.0.0", "@made-up/locked@3.0.0"]);
    expect(installed({ "package.json": { version: "1.0.0" } })).toEqual({ unread: 1, omitted: 0, installed: [] });
  });

  it.each(["Made-Up", "-made-up", "@Made-Up/x.y_z~", "http"])("compares a name that only an older package could have, as written: %s", (name) => {
    expect(names(installed({ "node_modules/other/package.json": { name, version: "1.0.0" } }))).toEqual([`${name}@1.0.0`]);
  });

  it.each([
    ["blanks around it", " demo "],
    ["a blank in its scope", "@scope /demo"],
    ["an empty text", ""],
    ["no text", 5],
    ["a null", null],
    ["a sign no name has", "de mo"],
    ["a leading period", ".demo"],
    ["a path", "a/b"],
    ["half a character pair", "\ud800"],
  ])("counts and does not compare a library that records a name with %s", (_label, name) => {
    for (const files of [{ "node_modules/demo/package.json": { name, version: "1.0.0" } }, { "package-lock.json": lockOf({ "node_modules/demo": { name, version: "1.0.0" } }) }]) {
      const read = installed(files);
      expect([names(read).filter((each) => each !== "made-up-package@1.0.0"), read.unread]).toEqual([[], 1]);
    }
  });

  it.each([" demo ", " @scope/demo ", "@scope/ demo", ".demo", "@scope"])("counts and does not compare a library in the folder %j, whatever it records", (folder) => {
    for (const files of [{ [`node_modules/${folder}/package.json`]: { name: "demo", version: "1.0.0" } }, { "package-lock.json": lockOf({ [`node_modules/${folder}`]: { version: "1.0.0" } }) }]) {
      const read = installed(files);
      expect([names(read).filter((each) => each !== "made-up-package@1.0.0"), read.unread]).toEqual([[], 1]);
    }
  });

  it.each([
    ["a file that is no JSON", { "node_modules/broken/package.json": "{" }, 1],
    ["a file that holds no object", { "node_modules/list/package.json": "[]" }, 1],
    ["dependencies that are no object", { "package.json": manifest({ dependencies: "made-up", optionalDependencies: [] }) }, 2],
    ["a lock entry that is no object", { "npm-shrinkwrap.json": lockOf({ "node_modules/made-up": null }) }, 1],
    ["lock packages that are a list", { "npm-shrinkwrap.json": lockOf([]) }, 1],
    ["a link entry of a lock", { "npm-shrinkwrap.json": lockOf({ "node_modules/made-up": { link: true, resolved: "vendor/made-up" } }) }, 1],
    ["a library folder without a name", { "npm-shrinkwrap.json": lockOf({ "node_modules/": { version: "1.0.0" } }) }, 1],
    ["a lock of version 3 without its packages", { "npm-shrinkwrap.json": { lockfileVersion: 3, dependencies: {} } }, 1],
    ["a lock of version 1", { "npm-shrinkwrap.json": { lockfileVersion: 1 } }, 1],
  ])("counts %s", (_label, files, unread) => expect(installed(files).unread).toBe(unread));

  it("stops at its limit and says so, also in the findings", async () => {
    const entries = (count) => lockOf(Object.fromEntries(Array.from({ length: count }, (_, at) => [`${at}/node_modules/made-up`, { version: `1.0.${at}` }])));
    const files = (count) => new Map([["npm-shrinkwrap.json", json(entries(count))]]);
    const within = installedPackages(files(50_000));
    expect([within.installed.length, within.omitted]).toEqual([50_000, 0]);
    expect(await knownBadFindings(within, listOf({}))).toEqual({ findings: [], notCompared: 0 });
    const twice = installedPackages(new Map([...files(50_002), ["package-lock.json", json(entries(50_002))]]));
    expect([twice.installed.length, twice.omitted]).toEqual([50_000, 2]);
    const { findings, notCompared } = await knownBadFindings(twice, listOf({}));
    expect(notCompared).toBe(2);
    expect(findings.map(({ rule, severity, detail }) => [rule, severity, detail])).toEqual([
      ["packages.too-many-to-compare", "error", "The check could not finish: the libraries of the package need more than 50000 comparisons."],
    ]);
  });

  it("builds no more findings than the answer carries and searches only those for a token", async () => {
    const installed = Array.from({ length: 1200 }, (_, at) => ({ name: "made-up", version: `1.0.${at}`, file: "package.json" }));
    const searched = [];
    const holds = async (text) => searched.push(text) < 0;
    const known = await knownBadFindings({ installed, unread: 0, omitted: 0 }, listOf({ "made-up": [harmful({ ranges: [{ introduced: "0" }] })] }), { holds });
    expect([known.findings.length, known.leftOut, known.notCompared]).toEqual([499, 701, 0]);
    // The path and the name once, and each version of a finding that is built.
    expect(searched.length).toBe(501);
  });

  it("counts comparisons, not libraries: each listed version and bound of a name costs", async () => {
    // One record of 997 bounds and 1 version: a library of this name costs 1000.
    const dear = critical({ versions: ["9.0.0"], ranges: [...Array.from({ length: 498 }, () => ({ introduced: "5.0.0", fixed: "6.0.0" })), { introduced: "7.0.0" }] });
    const read = (count) => ({ installed: Array.from({ length: count }, (_, at) => ({ name: "dear", version: `1.0.${at}`, file: "package.json" })), unread: 0, omitted: 0 });
    expect(await knownBadFindings(read(50), listOf({ dear: [dear] }))).toEqual({ findings: [], notCompared: 0 });
    const over = await knownBadFindings(read(53), listOf({ dear: [dear] }));
    expect([over.findings.map((finding) => finding.rule), over.notCompared]).toEqual([["packages.too-many-to-compare"], 3]);
  });

  it("reads no name from bytes of a package that are no UTF-8", () => {
    const bytes = Buffer.from(JSON.stringify(lockOf({ "node_modules/deXmo": { version: "1.0.0" } })));
    bytes[bytes.indexOf("X")] = 0xff;
    const read = installedPackages(new Map([["package-lock.json", bytes]]));
    expect([read.installed, read.unread]).toEqual([[], 1]);
  });

  it("counts the cost of the entries of a name once, for every library and request", async () => {
    let read = 0;
    const record = { kind: "critical", get versions() { read += 1; return ["9.0.0"]; } };
    const list = listOf({ demo: [record] });
    const libraries = { installed: ["1.0.0", "1.0.1", "1.0.2"].map((version) => ({ name: "demo", version, file: "package.json" })), unread: 0, omitted: 0 };
    await knownBadFindings(libraries, list);
    await knownBadFindings(libraries, list);
    // Once for the cost and once for the listed versions.
    expect(read).toBe(2);
  });

  const held = `${["xoxb", "123456789012", "123456789012"].join("-")}-abcdefghijklmnopqrstuvwx`;
  const npmLine = `${["_auth", "Token"].join("")}=q7Rk2mVw9TzL4pXn`;

  it.each([
    ["file", { file: `node_modules/${npmLine}/package.json`, name: "demo", version: "1.0.0" }, "(a file whose path holds a token)", ["demo", "1.0.0"]],
    ["name", { file: "package.json", name: held, version: "1.0.0" }, "package.json", ["(a name that holds a token)", "1.0.0"]],
    ["version", { file: "package.json", name: "demo", version: `1.0.0-${held}` }, "package.json", ["demo", "(a version that holds a token)"]],
  ])("does not repeat a %s of the package that holds a token", async (_part, library, file, told) => {
    const read = { installed: [library], unread: 0, omitted: 0 };
    const { findings } = await knownBadFindings(read, listOf({ [library.name]: [critical({ versions: [], ranges: [{ introduced: "0" }] })] }));
    expect(findings.map((finding) => [finding.file, finding.detail])).toEqual([[file, criticalMessage(...told)]]);
  });

  it("names a version once, with the first place that has it", () => {
    const shipped = { name: "made-up", version: "1.0.0" };
    expect(installed({ "node_modules/made-up/package.json": shipped, "node_modules/a/node_modules/made-up/package.json": shipped }).installed)
      .toEqual([["made-up", "1.0.0", "node_modules/made-up/package.json"]]);
  });
});

function listFile(packages, more = {}) {
  const path = join(folder(), "list.json");
  writeFileSync(path, JSON.stringify({ format: 1, day: "2027-01-01", packages, ...more }));
  return path;
}

describe("the list file", () => {
  it("is read again only when the file changes", () => {
    const path = listFile({ "made-up": [harmful()], constructor: [harmful()] });
    const first = knownList(path);
    expect([first.day, [...first.packages.keys()]]).toEqual(["2027-01-01", ["made-up", "constructor"]]);
    expect(knownList(path)).toBe(first);
    renameSync(listFile({ constructor: [harmful()] }, { day: "2027-01-02" }), path);
    expect([knownList(path).day, [...knownList(path).packages.keys()]]).toEqual(["2027-01-02", ["constructor"]]);
  });

  it("is read again where it is written over and keeps its modification time", async () => {
    const path = listFile({ "made-up": [harmful()] });
    const time = new Date("2027-01-01T00:00:00Z");
    utimesSync(path, time, time);
    expect([...knownList(path).packages.keys()]).toEqual(["made-up"]);
    await new Promise((done) => setTimeout(done, 20));
    writeFileSync(path, readFileSync(path, "utf8").replace("made-up", "made-up".toUpperCase()));
    utimesSync(path, time, time);
    expect([...knownList(path).packages.keys()]).toEqual(["MADE-UP"]);
  });

  const list = (packages, more = {}) => JSON.stringify({ format: 1, day: "2027-01-01", packages, ...more });
  const entry = (more) => list({ demo: [{ kind: "critical", versions: ["1.0.0"], ...more }] });
  const range = (of) => entry({ ranges: [of] });

  it("takes a list in the form", () => {
    const path = join(folder(), "list.json");
    writeFileSync(path, list({ demo: [{ id: "x", kind: "harmful", ranges: [{ introduced: "0" }] }], other: [{ kind: "critical", versions: ["1.0.0-rc.1"] }, { kind: "critical", ranges: [{ introduced: "1.0.0", fixed: "2.0.0" }, { introduced: "3.0.0", last_affected: "3.0.0" }] }] }));
    expect(knownList(path).packages.size).toBe(2);
  });

  it.each([
    ["no file", undefined, "ENOENT"],
    ["no JSON", "{", "JSON"],
    ["bytes that are no UTF-8", Buffer.from([0x22, 0xff, 0x22]), "valid"],
    ["another format", list({ demo: [harmful()] }, { format: 2 }), "it has format 1"],
    ["a JSON null", "null", "it has format 1"],
    ["a day that is none", list({ demo: [harmful()] }, { day: "2027-13-01" }), "it has a day"],
    ["a day in another form", list({ demo: [harmful()] }, { day: "2027" }), "it has a day"],
    ["a day that is no text", list({ demo: [harmful()] }, { day: ["2027-01-01"] }), "it has a day"],
    ["packages that are a list", list([[harmful()]]), "its packages are an object"],
    ["no package at all", list({}), "it names a package"],
    ["an empty name", list({ "": [harmful()] }), "package 1: a name is a valid npm package name"],
    ["a name with a blank in its scope", list({ "@scope /lib": [harmful()] }), "package 1: a name is a valid npm package name"],
    ["a name without a list", list({ demo: {} }), "package 1: a name has a list of entries"],
    ["a name without an entry", list({ demo: [] }), "package 1: a name has a list of entries"],
    ["an entry that is no object", list({ demo: [harmful(), null] }), "package 1, entry 2: an entry is an object"],
    ["another key", entry({ severity: "high" }), "an entry has no other keys"],
    ["no kind that is known", entry({ kind: "high" }), "an entry has a kind that is known"],
    ["a kind that is no text", entry({ kind: ["critical"] }), "an entry has a kind that is known"],
    ["versions that are no list", entry({ versions: "1.0.0" }), "versions and ranges are lists"],
    ["ranges that are no list", entry({ ranges: null }), "versions and ranges are lists"],
    ["neither versions nor ranges", entry({ versions: [] }), "an entry names a version or a range"],
    ["a listed version that is not plain", entry({ versions: ["^1.0.0"] }), "a listed version is a plain version"],
    ["a listed version with build data", entry({ versions: ["1.0.0+local.tgz"] }), "a listed version is a plain version"],
    ["a listed version with the ending of an archive", entry({ versions: ["1.0.0-x.tgz"] }), "a listed version is a plain version"],
    ["a listed version that is no text", entry({ versions: [null] }), "a listed version is a plain version"],
    ["a pre-release number too large to compare", entry({ versions: ["1.0.0-9007199254740993"] }), "a listed version is a plain version"],
    ["a range that is no object", range(null), "a range is an object"],
    ["a range with another key", range({ introduced: "0", limit: "2.0.0" }), "a range has introduced and at most one end"],
    ["a range with two ends", range({ introduced: "0", fixed: "2.0.0", last_affected: "2.0.0" }), "a range has introduced and at most one end"],
    ["a range without introduced", range({}), "introduced is 0 or a plain version"],
    ["a first bound that is not plain", range({ introduced: LED_BY_V }), "introduced is 0 or a plain version"],
    ["an end that is not plain", range({ introduced: "0", fixed: "two" }), "the end of a range is a plain version"],
  ])("is refused as a whole: %s", (_label, text, reason) => {
    const path = join(folder(), "list.json");
    if (text !== undefined) writeFileSync(path, text);
    expect(() => knownList(path)).toThrow(reason);
  });
});

function entry(path, bytes) {
  const header = new Header({ path: `package/${path}`, type: "File", size: bytes.length });
  header.encode();
  return Buffer.concat([header.block, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
}

/** The package of the service's tests that has no finding, with the files of `more` beside it. */
function skill(more = {}) {
  const base = new URL("../../../packages/extensions/check/test-packages/skill-good/", import.meta.url);
  const files = ["README.md", "package.json", "skills/short-report/SKILL.md"].map((path) => [path, readFileSync(new URL(path, base))]);
  files.push(...Object.entries(more).map(([path, value]) => [path, json(value)]));
  return gzipSync(Buffer.concat([...files.map(([path, bytes]) => entry(path, bytes)), Buffer.alloc(1024)]));
}
const LIBRARY = { "node_modules/made-up-library/package.json": { name: "made-up-library", version: "1.0.0" } };

// The packages below name no support address, so the answer hints at that.
const NO_ADDRESS = [{ code: "no_support_address" }];
// Where the check could not run, or could not read the package.
const NO_HINTS_FIELD = "no hints field";

async function answerOf(listPath, bytes, expectedHints = NO_ADDRESS) {
  const logged = [];
  const server = createCheckServer({ listPath, log: (line) => logged.push(line) });
  servers.push(server);
  await new Promise((done) => server.listen(0, "localhost", done));
  const body = await new Promise((done, failed) => {
    const sent = request({ host: "localhost", port: server.address().port, method: "POST", path: "/check", agent: false }, (response) => {
      expect(response.statusCode).toBe(200);
      const parts = [];
      response.on("data", (part) => parts.push(part));
      response.on("end", () => done(JSON.parse(Buffer.concat(parts).toString("utf8"))));
    });
    sent.on("error", failed);
    sent.end(bytes);
  });
  const { version, findings, hints, ...rest } = body;
  expect("hints" in body ? hints : NO_HINTS_FIELD).toEqual(expectedHints);
  expect(version.digest).toMatch(/^[0-9a-f]{64}$/);
  return { ...rest, ...(findings ? { findings: findings.map(({ rule, severity, file, message, fix }) => [rule, severity, file, message, fix]) } : {}), logged };
}

describe("the answer of the service about its list", () => {
  const found = [CRITICAL, "error", "node_modules/made-up-library/package.json", criticalMessage("made-up-library", "1.0.0"),
    "Move to a version of the named library that has no listed critical hole, or remove the library, then submit the package again."];

  it("says that the list was not run, where no list is given", async () => {
    for (const none of [undefined, ""]) {
      expect(await answerOf(none, skill(LIBRARY))).toEqual({ state: "checked", lists: { state: "not-run" }, findings: [], logged: [] });
    }
  });

  it("says that the list cannot be read, and gives no findings", async () => {
    expect(await answerOf(join(folder(), "none.json"), skill(LIBRARY), NO_HINTS_FIELD)).toEqual({ state: "could-not-run", lists: { state: "unreadable" }, logged: ["The list cannot be read: Error ENOENT"] });
    const path = join(folder(), "list.json");
    writeFileSync(path, "{");
    expect(await answerOf(path, skill(LIBRARY), NO_HINTS_FIELD)).toEqual({ state: "could-not-run", lists: { state: "unreadable" }, logged: ["The list cannot be read: SyntaxError"] });
  });

  it("names a library that the list holds, with the day of the list", async () => {
    const path = listFile({ "made-up-library": [critical()] });
    expect(await answerOf(path, skill(LIBRARY))).toEqual({ state: "checked", lists: { state: "checked", day: "2027-01-01", notCompared: 0 }, findings: [found], logged: [] });
  });

  it("has no finding where the list holds nothing of the package", async () => {
    const path = listFile({ "another-library": [critical()], "made-up-library": [harmful({ versions: ["2.0.0"] })] });
    expect(await answerOf(path, skill(LIBRARY))).toEqual({ state: "checked", lists: { state: "checked", day: "2027-01-01", notCompared: 0 }, findings: [], logged: [] });
  });

  it("counts and logs what could not be compared", async () => {
    const path = listFile({ "made-up-library": [critical({ versions: ["2.0.0"] })] });
    expect(await answerOf(path, skill({ ...LIBRARY, "npm-shrinkwrap.json": "no JSON", "package-lock.json": "no JSON" }))).toEqual({
      state: "checked", lists: { state: "checked", day: "2027-01-01", notCompared: 2 }, findings: [], logged: ["The list could not be compared with 2 files or packages."],
    });
  });

  it("does not run with a list that is not in the form, and logs the place and the rule only", async () => {
    const path = listFile({ "made-up-library": [critical()], "secret-name": [critical({ versions: ["secret text"] })] });
    expect(await answerOf(path, skill(LIBRARY), NO_HINTS_FIELD)).toEqual({
      state: "could-not-run", lists: { state: "unreadable" }, logged: ["The list cannot be read: package 2, entry 1: a listed version is a plain version"],
    });
  });

  it("does not repeat a path that holds a token", async () => {
    const path = listFile({ "made-up-library": [critical()] });
    const line = `${["_auth", "Token"].join("")}=q7Rk2mVw9TzL4pXn`;
    const answer = await answerOf(path, skill({ [`docs/${line}/npm-shrinkwrap.json`]: { lockfileVersion: 3, packages: { "node_modules/made-up-library": { version: "1.0.0" } } } }));
    const listFindings = answer.findings.filter(([rule]) => rule === CRITICAL);
    expect(listFindings.map(([, , file]) => file)).toEqual(["(a file whose path holds a token)"]);
    expect(JSON.stringify(listFindings)).not.toContain("q7Rk2mVw9TzL4pXn");
  });

  it("keeps the places that were not read beside the list and its finding", async () => {
    const path = listFile({ "made-up-library": [critical()] });
    const files = {
      "package.json": json({ name: "@example-org/sample", version: "0.1.0", cinatra: { kind: "connector", serverEntry: "./register.mjs" } }),
      "register.mjs": Buffer.from("export const register = () => import(globalThis.made);\n"),
      "node_modules/made-up-library/package.json": json(LIBRARY["node_modules/made-up-library/package.json"]),
    };
    // The same line is also a hint: code that is loaded later.
    const hinted = [...NO_ADDRESS, { code: "loaded_later", file: "register.mjs", line: 1 }];
    const answer = await answerOf(path, gzipSync(Buffer.concat([...Object.entries(files).map(([file, bytes]) => entry(file, bytes)), Buffer.alloc(1024)])), hinted);
    expect([answer.lists, answer.notRead]).toEqual([{ state: "checked", day: "2027-01-01", notCompared: 0 }, [{ file: "register.mjs", line: 1 }]]);
    expect(answer.findings.filter(([rule]) => rule === CRITICAL)).toEqual([found]);
  });

  it("refuses a package with more listed libraries than the answer carries, and says how many are left out", async () => {
    const path = listFile({ "made-up-library": [critical({ versions: [], ranges: [{ introduced: "0" }] })] });
    const packages = Object.fromEntries(Array.from({ length: 600 }, (_, at) => [`node_modules/a${at}/node_modules/made-up-library`, { version: `1.0.${at}` }]));
    const answer = await answerOf(path, skill({ "npm-shrinkwrap.json": { lockfileVersion: 3, packages } }));
    expect(answer.findings.length).toBe(500);
    expect(answer.findings.filter(([rule]) => rule === CRITICAL).length).toBe(499);
    expect(answer.findings.at(-1).slice(0, 4)).toEqual(["check.findings-left-out", "error", "", "Findings left out of this answer: 101."]);
  });

  it("says in its answer how many libraries were not compared, so that a person sees it", async () => {
    const path = listFile({ demo: [harmful({ ranges: [{ introduced: "0" }] })] });
    const lock = { lockfileVersion: 3, packages: { "node_modules/demo": { resolved: "git+https://example.com/demo.git" }, "node_modules/made-up-library": { version: "^1.0.0" } } };
    expect(await answerOf(path, skill({ "npm-shrinkwrap.json": lock }))).toEqual({
      state: "checked", lists: { state: "checked", day: "2027-01-01", notCompared: 2 }, findings: [], logged: ["The list could not be compared with 2 files or packages."],
    });
  });

  it("says that the list was not run, where the package cannot be read", async () => {
    const answer = await answerOf(listFile({ "made-up-library": [critical()] }), Buffer.from("no archive"), NO_HINTS_FIELD);
    expect([answer.state, answer.lists, answer.findings.map(([rule]) => rule)]).toEqual(["checked", { state: "not-run" }, ["archive.invalid-archive"]]);
  });
});
