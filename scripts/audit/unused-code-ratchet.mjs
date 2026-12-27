#!/usr/bin/env node
// Compare Knip's report with the baseline and, when available, the base revision.
// A second run in Knip's production mode has a record of its own: what only
// tests use (cinatra#7808). It holds nothing the first run or record holds.
// It reads files, exports and types, with the patterns knip.json marks
// for production; a new program that is started and not imported is an entry
// there. An entry may move from one record to the other, when a test is added or
// taken away (--write moves it); the two together do not grow. Not read: members of enums and namespaces (a next stage), exports of a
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
        const name = item.namespace ? `${item.namespace}.${item.name}` : item.name;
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

const wholeFile = (file) => JSON.stringify(["files", file, basename(file)]);

/** Whether `key` comes from the other record: `from` holds that record's entries, named as exports. */
function comesFrom(from, key) {
  const [kind, file] = JSON.parse(key);
  return from.has(asExport(key)) || (kind === "exports" && from.has(wholeFile(file)));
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

export function changesRecord(event, git = runGit, record = path) {
  if (event !== "pull_request") return false;
  // The merge commit's first parent can be newer than the event's base.
  return git(["diff", "--name-only", "HEAD^1", "--", record]) !== "";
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

/** What a record lists after this run. */
function recorded(listed, current, mode, other = new Set()) {
  if (mode === "--init") return current;
  if (mode !== "--write") return listed;
  const from = new Set([...other].map(asExport));
  return listed.intersection(current).union(new Set([...current].filter((key) => comesFrom(from, key))));
}

/** `other` is the other record: its entries in the base revision, as listed now, and what its run reports. */
export function check(doc, current, base, mode, recordChanged = false, other = null) {
  const listed = baselineKeys(doc);
  const findings = recorded(listed, current, mode, other?.listed);
  const errors = [];
  const changes = base?.changes ?? [];
  const notices = [];
  if (base !== null) {
    // An entry that leaves the other record may come here. The names of a file that moves as a whole
    // come with it, unless the change touches the file.
    const gone = other ? new Set([...other.base].map(asExport))
      .difference(new Set([...recorded(other.listed, other.current, mode, listed)].map(asExport))) : new Set();
    const moves = (key) => gone.has(asExport(key)) || (comesFrom(gone, key) && base.canAdd(key));
    const added = findings.difference(baselineKeys(base));
    for (const key of added) {
      if (moves(key)) continue;
      if (!changes.length) {
        errors.push(`Baseline grew ${key}. Only a change to the knip version or knip.json may add entries.`);
      } else if (!base.canAdd(key)) {
        errors.push(`Baseline grew with changed code or a new dependency ${key}. Remove it or use it.`);
      }
    }
    if (added.size && !errors.length) {
      notices.push(`Allowed ${added.size} baseline addition${added.size === 1 ? "" : "s"} because ${changes.join(" and ")} changed.`);
    }
  }
  const unlisted = current.difference(findings);
  const known = new Set([...other?.listed ?? []].map(asExport));
  if ([...unlisted].some((key) => comesFrom(known, key))) {
    errors.push("An entry of the other record moves with node scripts/audit/unused-code-ratchet.mjs --write");
  }
  for (const key of unlisted) {
    errors.push(`New unused ${key}. Remove it or use it.`);
  }
  if (unlisted.size && changes.length && [...unlisted].every(base.canAdd)) {
    errors.push("Run node scripts/audit/unused-code-ratchet.mjs --init to regenerate the list.");
  }
  const stale = findings.difference(current);
  if (recordChanged) {
    for (const key of stale) errors.push(`Strike stale entry ${key}.`);
    if (stale.size) errors.push("Run node scripts/audit/unused-code-ratchet.mjs --write");
  } else if (stale.size) {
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
  const changed = (record) => !mode && changesRecord(process.env.GITHUB_EVENT_NAME, runGit, record);
  const all = scan();
  const production = testOnly(scan(() => runKnip("--production")), all);
  const names = [...production].some((key) => JSON.parse(key)[0] === "files") ? await knipExports() : null;
  const first = { record: path, list: doc, current: all, base: baseOf(path), label: "unused-code-ratchet" };
  const last = {
    record: testOnlyPath, list: second, current: testOnly(withFileExports(production, names), all),
    base: sameStage(baseOf(testOnlyPath)), label: "unused-code-ratchet test-only", hint: testOnlyHint,
  };

  function judge({ record, list, current, base, label, hint }, pair) {
    const other = {
      base: pair.base === null ? new Set() : baselineKeys(pair.base),
      listed: baselineKeys(pair.list),
      current: pair.current,
    };
    const { errors, findings, notice } = check(list, current, base, mode, changed(record), other);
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
