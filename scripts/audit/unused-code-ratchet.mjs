#!/usr/bin/env node
// Compare Knip's report with the baseline and, when available, the base revision.
// A second run in Knip's production mode has a record of its own: what only
// tests use (cinatra#7808). It holds nothing the first run or record holds.
// It reads files, exports and types, with the patterns knip.json marks
// for production; a new program that is started and not imported is an entry
// there. An export may stand in either record when its name stood on the base:
// one of the two records held it, or held its file as a whole and the change
// leaves that file as it is. --write moves it there, and adds nothing without a
// base. A type and an export of one name are one entry.
// An entry is the file and the name of the declaration, the same whoever imports
// it and under whatever name. A re-export that stands in another file can be
// removed by itself, so it is an entry of that file.
// Not read: members of enums and namespaces (a next stage), exports of a
// package's entry file, extensions, and what knip leaves out as tagged
// @internal (kept for helpers that exist only for tests).
// Of a file that only tests use as a whole, the record also holds each export
// as knip names it, so a new one fails, and an old one stays listed when
// production starts to use the file. A type is recorded as an export. In such a
// file a tag exempts nothing.
// Failed reads, new unused findings and baseline growth fail the check. A Knip
// version or knip.json change can allow additions for unchanged code.
// Stale entries are printed. They fail only in a pull request that edits the baseline.
// Until struck, they remain accepted even if the same name goes unused again.
// A stale entry for a whole file fails in every run: it would let the names of
// that file be written.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { parse as parseYaml } from "yaml";

const path = "scripts/audit/unused-code-ratchet.baseline.json";
const testOnlyPath = "scripts/audit/unused-code-ratchet.test-only.baseline.json";
const testOnlyStage = 1;
const testOnlyKinds = ["files", "exports", "types"];
const testOnlyHint = "Only tests use what follows. Remove it, or use it in production code. " +
  "A helper that exists only for tests is tagged @internal.";
const kinds = [
  "files", "dependencies", "devDependencies", "optionalPeerDependencies",
  "exports", "types", "enumMembers", "namespaceMembers",
];
const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
const nonempty = (value) => typeof value === "string" && value.length > 0;

function runKnip(...extra) {
  return spawnSync("pnpm", ["exec", "knip", ...extra, "--no-exit-code", "--reporter", "json"], options);
}

export function scan(source = runKnip) {
  const { status, signal, error, stdout, stderr } = source();
  if (error) throw error;
  const diagnostic = stripVTControlCharacters(`${stderr}\n${stdout}`)
    .match(/Error loading [^\r\n]+/i)?.[0];
  if (diagnostic) throw new Error(diagnostic);
  if (status !== 0 || signal) throw new Error(`Knip failed (${signal ?? status}) ${stderr}`);

  const report = JSON.parse(stdout);
  if (!Array.isArray(report?.issues)) throw new Error("Missing Knip issues array");
  const keys = new Set();
  function addFile(file) {
    if (!nonempty(file)) throw new Error("Invalid unused file");
    keys.add(JSON.stringify(["files", file, basename(file)]));
  }
  if (Object.hasOwn(report, "files")) {
    if (!Array.isArray(report.files)) throw new Error("Invalid Knip files array");
    report.files.forEach(addFile);
  }
  for (const row of report.issues) {
    if (!nonempty(row?.file)) throw new Error("Missing Knip issue file");
    for (const kind of kinds) {
      if (!Object.hasOwn(row, kind)) continue;
      if (!Array.isArray(row[kind])) throw new Error(`Invalid ${kind} in ${row.file}`);
      for (const item of row[kind]) {
        if (kind === "files") {
          addFile(row.file);
          continue;
        }
        if (!nonempty(item?.name)) throw new Error(`Missing ${kind} name in ${row.file}`);
        // Of a member, knip's namespace is the declared enum or namespace. Of an export or a type it is
        // the name that some importer gave to the whole module, which says nothing about the declaration.
        const parent = kind.endsWith("Members") ? item.namespace : undefined;
        const name = parent ? `${parent}.${item.name}` : item.name;
        keys.add(JSON.stringify([kind, row.file, name]));
      }
    }
  }
  return keys;
}

/** The names knip itself gives for the exports of a file, from a session of its default run. */
async function knipExports(cwd = process.cwd()) {
  const { createOptions, createSession } = await import("knip/session");
  const session = await createSession(await createOptions({ cwd, isSession: true, args: {} }));
  return (file) => {
    const described = session.describeFile(file);
    if (!described) throw new Error(`Knip describes no file ${file}`);
    return described.exports.map((item) => item.identifier);
  };
}

/** The findings, and each export of a file that is found as a whole. */
function withFileExports(findings, names) {
  const keys = new Set(findings);
  for (const key of findings) {
    const [kind, file] = JSON.parse(key);
    if (kind === "files") for (const name of names(file)) keys.add(JSON.stringify(["exports", file, name]));
  }
  return keys;
}

const asExport = (key) => {
  const [kind, file, name] = JSON.parse(key);
  return kind === "types" ? JSON.stringify(["exports", file, name]) : key;
};

/** The production findings that the first run does not report. A stale entry of the first record hides nothing. */
export function testOnly(production, all) {
  const known = new Set([...all].map(asExport));
  return new Set([...production].map(asExport).filter((key) => {
    const [kind, file] = JSON.parse(key);
    return testOnlyKinds.includes(kind) && !known.has(key) && !known.has(JSON.stringify(["files", file, basename(file)]));
  }));
}

/** A base record of another reading is not compared. */
export function sameStage(base) {
  if (base === null) return null;
  if (!(Number.isInteger(base.stage) && base.stage <= testOnlyStage)) {
    throw new Error(`${testOnlyPath} at the base has stage ${base.stage}`);
  }
  return base.stage === testOnlyStage ? base : null;
}

function baselineKeys(doc) {
  if (!Array.isArray(doc?.findings) || !kinds.every((kind) => nonempty(doc.reasons?.[kind]))) {
    throw new Error(`Invalid findings or reasons in ${path}`);
  }
  const keys = new Set();
  for (const entry of doc.findings) {
    if (!Array.isArray(entry) || entry.length !== 3 || !kinds.includes(entry[0]) || !entry.every(nonempty)) {
      throw new Error(`Invalid baseline entry ${JSON.stringify(entry)}`);
    }
    keys.add(JSON.stringify(entry));
  }
  if (keys.size !== doc.findings.length) throw new Error("Duplicate baseline entry");
  return keys;
}

function knipVersion(read) {
  const root = parseYaml(read("pnpm-lock.yaml")).importers["."];
  const resolved = root.devDependencies?.knip ?? root.dependencies?.knip;
  const version = resolved?.version.split("(")[0];
  if (!version) throw new Error("Missing resolved knip version in pnpm-lock.yaml");
  return version;
}

function readLocal(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (file === "knip.json" && error.code === "ENOENT") return null;
    throw error;
  }
}

const runGit = (args) => execFileSync("git", args, options);

export function changesRecord(event, git = runGit) {
  if (event !== "pull_request") return false;
  // The merge commit's first parent can be newer than the event's base.
  return git(["diff", "--name-only", "HEAD^1", "--", path]) !== "";
}

export function readBase(ref, git = runGit, read = readLocal, record = path) {
  if (!ref.trim()) throw new Error("Missing base ref");
  const commit = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  const exists = (file) => git(["ls-tree", "--name-only", commit, "--", file]).trim() !== "";
  const show = (file) => git(["show", `${commit}:${file}`]);
  if (!exists(record)) return null;
  const doc = JSON.parse(show(record));
  if (doc === null) throw new Error(`Invalid ${record} at ${ref}`);
  const changes = [];
  if (knipVersion(show) !== knipVersion(read)) changes.push("knip version");
  const config = exists("knip.json") ? JSON.parse(show("knip.json")) : null;
  if (!isDeepStrictEqual(JSON.parse(read("knip.json")), config)) changes.push("knip.json");
  const touched = new Set(git(["diff", "--name-only", "--no-renames", "-z", commit, "--"]).split("\0"));
  const manifests = new Map();
  function canAdd(key) {
    const [kind, file, name] = JSON.parse(key);
    if (touched.has(file)) return false;
    if (!["dependencies", "devDependencies", "optionalPeerDependencies"].includes(kind)) return true;
    if (!manifests.has(file)) manifests.set(file, exists(file) ? JSON.parse(show(file)) : {});
    const manifest = manifests.get(file);
    return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
      .some((section) => Object.hasOwn(manifest[section] ?? {}, name));
  }
  return { ...doc, changes, canAdd };
}

const asNames = (keys) => new Set([...keys].map(asExport));
const wholeFile = (file) => JSON.stringify(["files", file, basename(file)]);

/** `otherBase` is the other record in the base revision. */
export function check(doc, current, base, mode, recordChanged = false, otherBase = null) {
  const listed = baselineKeys(doc);
  // What stood in one of the two records on the base. Without a base nothing did.
  const stood = base === null ? new Set()
    : asNames([...baselineKeys(base), ...(otherBase === null ? [] : baselineKeys(otherBase))]);
  const stoodOnBase = (key) => {
    const [kind, file] = JSON.parse(key);
    if (stood.has(asExport(key))) return true;
    return (kind === "exports" || kind === "types") && stood.has(wholeFile(file)) && base.canAdd(key);
  };
  const reported = asNames(current);
  let findings = listed;
  if (mode === "--init") findings = current;
  if (mode === "--write") {
    const have = asNames(listed);
    findings = new Set([
      ...[...listed].filter((key) => reported.has(asExport(key))),
      ...[...current].filter((key) => !have.has(asExport(key)) && stoodOnBase(key)),
    ]);
  }
  const errors = [];
  const changes = base?.changes ?? [];
  const notices = [];
  if (base !== null) {
    const added = [...findings].filter((key) => !stoodOnBase(key));
    for (const key of added) {
      if (!changes.length) {
        errors.push(`Baseline grew ${key}. Only a change to the knip version or knip.json may add entries.`);
      } else if (!base.canAdd(key)) {
        errors.push(`Baseline grew with changed code or a new dependency ${key}. Remove it or use it.`);
      }
    }
    if (added.length && !errors.length) {
      notices.push(`Allowed ${added.length} baseline addition${added.length === 1 ? "" : "s"} because ${changes.join(" and ")} changed.`);
    }
  }
  const held = asNames(findings);
  const unlisted = [...current].filter((key) => !held.has(asExport(key)));
  if (unlisted.some(stoodOnBase)) {
    errors.push("An entry that stood in a record on the base is written with --write and UNUSED_CODE_RATCHET_BASE set");
  }
  for (const key of unlisted) {
    errors.push(`New unused ${key}. Remove it or use it.`);
  }
  if (unlisted.length && changes.length && unlisted.every(base.canAdd)) {
    errors.push("Run node scripts/audit/unused-code-ratchet.mjs --init to regenerate the list.");
  }
  const stale = [...findings].filter((key) => !reported.has(asExport(key)));
  for (const key of stale) if (!recordChanged && JSON.parse(key)[0] === "files") errors.push(`Strike stale entry ${key} with --write.`);
  if (recordChanged) {
    for (const key of stale) errors.push(`Strike stale entry ${key}.`);
    if (stale.length) errors.push("Run node scripts/audit/unused-code-ratchet.mjs --write");
  } else if (stale.length) {
    for (const key of stale) notices.push(`Stale entry ${key}.`);
    notices.push("Stale entries can be struck with --write when the baseline is next edited.");
  }
  const notice = notices.join("\n") || undefined;
  return { errors, notice, findings: [...findings].sort().map((key) => JSON.parse(key)) };
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || ![undefined, "--write", "--init"].includes(mode)) throw new Error("Unknown arguments");
  const doc = JSON.parse(readFileSync(path, "utf8"));
  const second = JSON.parse(readFileSync(testOnlyPath, "utf8"));
  if (second.stage !== testOnlyStage) throw new Error(`${testOnlyPath} needs stage ${testOnlyStage}`);
  const ref = process.env.UNUSED_CODE_RATCHET_BASE;
  const baseOf = (record) => (ref === undefined ? null : readBase(ref, runGit, readLocal, record));
  // Only the first record is watched in a pull request. A stale single name of the second one is printed.
  const changed = (record) => record === path && !mode && changesRecord(process.env.GITHUB_EVENT_NAME, runGit);
  const all = scan();
  const production = testOnly(scan(() => runKnip("--production")), all);
  const names = [...production].some((key) => JSON.parse(key)[0] === "files") ? await knipExports() : null;
  const first = { record: path, list: doc, current: all, base: baseOf(path), label: "unused-code-ratchet" };
  const last = {
    record: testOnlyPath, list: second, current: testOnly(withFileExports(production, names), all),
    base: sameStage(baseOf(testOnlyPath)), label: "unused-code-ratchet test-only", hint: testOnlyHint,
  };

  function judge({ record, list, current, base, label, hint }, pair) {
    const { errors, findings, notice } = check(list, current, base, mode, changed(record), pair.base);
    if (notice) console.log(`[${label}] ${notice}`);
    if (mode === "--write" || (mode === "--init" && !errors.length)) {
      writeFileSync(record, JSON.stringify({ stage: list.stage, reasons: list.reasons, findings }, null, 2) + "\n");
    }
    if (errors.length) {
      console.error([...(hint ? [`[${label}] ${hint}`] : []), ...errors].join("\n"));
      process.exitCode = 1;
      return;
    }
    console.log(`[${label}] OK — ${findings.length} listed findings`);
  }

  judge(first, last);
  judge(last, first);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error("[unused-code-ratchet]", error.message);
    process.exitCode = 2;
  }
}
