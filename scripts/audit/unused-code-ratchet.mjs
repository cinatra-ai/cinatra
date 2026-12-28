#!/usr/bin/env node
// Compare Knip's report with the baseline and, when available, the base revision.
// Failed reads, new unused findings and baseline growth fail the check. A Knip
// version or knip.json change can allow additions for unchanged code.
// Stale entries are printed. They fail only in a pull request that edits the baseline.
// Until struck, they remain accepted even if the same name goes unused again.
//
// A second run in Knip's production mode has a record of its own: exports and
// types that only tests use (cinatra#7808). It holds what Knip itself reports
// one by one and the first run does not report. An entry is the file and the
// name of the declaration, whoever imports it. knip.json marks the production
// entries; a new program that is started and not imported is an entry there.
// A name that stood in one record on the base may stand in the other one: when
// its test is added or taken away, --write moves it, with the base set.
// Old code can fail as new, and it is a true finding: when production starts to
// use one export of a file that only tests used, Knip names the other exports of
// that file for the first time. In the first run it is the same for a file that
// was unused as a whole and gets its first test.
// Three ways out: remove the export, use it in production code, or tag it
// @internal if it exists only for tests.
// Not read (next stage): a new file that only tests use, a new export in such a
// file, a re-export of everything, members of enums and namespaces. Exports of
// a package's entry file and extensions are outside both runs.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { parse as parseYaml } from "yaml";

const path = "scripts/audit/unused-code-ratchet.baseline.json";
const testOnlyPath = "scripts/audit/unused-code-ratchet.test-only.baseline.json";
const testOnlyKinds = ["exports", "types"];
const testOnlyHint = "Only tests use what follows. Remove it, use it in production code, or tag it @internal if it " +
  "exists only for tests. It can be old code: production just started to use another export of a file that only " +
  "tests used.";
const kinds = [
  "files", "dependencies", "devDependencies", "optionalPeerDependencies",
  "exports", "types", "enumMembers", "namespaceMembers",
];
const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
const nonempty = (value) => typeof value === "string" && value.length > 0;

function runKnip(...extra) {
  return spawnSync("pnpm", ["exec", "knip", ...extra, "--no-exit-code", "--reporter", "json"], options);
}

export function scan(source = () => runKnip()) {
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

/** The exports and types of the production run that the first run does not report. */
export function testOnly(production, all) {
  return new Set([...production.difference(all)].filter((key) => testOnlyKinds.includes(JSON.parse(key)[0])));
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
  if (!changes.length) return { ...doc, changes };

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

/** `otherBase` is the other record at the base. */
export function check(doc, current, base, mode, recordChanged = false, otherBase = null) {
  const listed = baselineKeys(doc);
  // A name that one of the two records held at the base is not new; it may have moved.
  const held = new Set([base, otherBase].flatMap((record) => (record === null ? [] : [...baselineKeys(record)])));
  let findings = listed;
  if (mode === "--init") findings = current;
  if (mode === "--write") findings = listed.union(held).intersection(current);
  const errors = [];
  const changes = base?.changes ?? [];
  const notices = [];
  if (base !== null) {
    const added = findings.difference(held);
    for (const key of added) {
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
  if (unlisted.intersection(held).size) {
    errors.push("A record at the base held one of these names. Set UNUSED_CODE_RATCHET_BASE to the base and run " +
      "node scripts/audit/unused-code-ratchet.mjs --write to move it.");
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

function main() {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || ![undefined, "--write", "--init"].includes(mode)) throw new Error("Unknown arguments");
  const ref = process.env.UNUSED_CODE_RATCHET_BASE;
  const all = scan();
  const runs = [
    { record: path, label: "unused-code-ratchet", current: all },
    {
      record: testOnlyPath, label: "unused-code-ratchet test-only", hint: testOnlyHint,
      current: testOnly(scan(() => runKnip("--production")), all),
    },
  ].map((run) => ({
    ...run,
    doc: JSON.parse(readFileSync(run.record, "utf8")),
    base: ref === undefined ? null : readBase(ref, runGit, readLocal, run.record),
  }));
  runs.forEach(({ record, label, hint, current, doc, base }, index) => {
    const recordChanged = !mode && changesRecord(process.env.GITHUB_EVENT_NAME, runGit, record);
    const { errors, findings, notice } = check(doc, current, base, mode, recordChanged, runs[1 - index].base);
    if (notice) console.log(`[${label}] ${notice}`);
    if (mode === "--write" || (mode === "--init" && !errors.length)) {
      writeFileSync(record, JSON.stringify({ reasons: doc.reasons, findings }, null, 2) + "\n");
    }
    if (errors.length) {
      // A stale entry is no new finding, so the ways out of one do not fit it.
      const finding = hint && errors.some((error) => /^(New unused|Baseline grew) /.test(error));
      console.error([...(finding ? [`[${label}] ${hint}`] : []), ...errors].join("\n"));
      process.exitCode = 1;
      return;
    }
    console.log(`[${label}] OK — ${findings.length} listed findings`);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error("[unused-code-ratchet]", error.message);
    process.exitCode = 2;
  }
}
