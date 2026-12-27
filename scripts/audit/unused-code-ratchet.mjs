#!/usr/bin/env node
// Compare Knip's report with the baseline and, when available, the base revision.
// A second run in Knip's production mode has a record of its own: what only
// tests use (cinatra#7808). It holds nothing the first run or record holds.
// Of a file that only tests use as a whole, the record also holds each export
// by name, so a new one fails, and an old one stays listed when production
// starts to use the file. A type is recorded as an export. `export * from` and
// CommonJS assignments give no name here.
// It reads files, exports, types and members, with the patterns knip.json marks
// for production; a new program that is started and not imported is an entry
// there. Not read: exports of a package's entry file, extensions, and what is
// tagged @internal (kept for helpers that exist only for tests).
// Failed reads, new unused findings and baseline growth fail the check. A Knip
// version or knip.json change can allow additions for unchanged code.
// Stale entries are printed. They fail only in a pull request that edits the baseline.
// Until struck, they remain accepted even if the same name goes unused again.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import ts from "typescript";
import { parse as parseYaml } from "yaml";

const path = "scripts/audit/unused-code-ratchet.baseline.json";
const testOnlyPath = "scripts/audit/unused-code-ratchet.test-only.baseline.json";
const testOnlyStage = 1;
const testOnlyKinds = ["files", "exports", "types", "enumMembers", "namespaceMembers"];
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

const exportsKeyword = (node) => ts.canHaveModifiers(node) &&
  ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
const isDefault = (node) =>
  ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);
const internal = (node) => ts.getJSDocTags(node).some((tag) => tag.tagName.text === "internal");
const boundNames = (name) => ts.isIdentifier(name)
  ? [name.text]
  : name.elements.flatMap((element) => (ts.isBindingElement(element) ? boundNames(element.name) : []));

/** What a source file exports by name, as [kind, name], without what is tagged @internal. */
export function exportedNames(file, text) {
  const names = [];
  const add = (name, kind = "exports") => names.push([kind, name]);
  for (const node of ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true).statements) {
    if (internal(node)) continue;
    if (ts.isExportAssignment(node)) add("default");
    else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      if (!clause) continue;
      if (ts.isNamespaceExport(clause)) add(clause.name.text);
      else clause.elements.filter((element) => !internal(element)).forEach((element) => add(element.name.text));
    } else if (!exportsKeyword(node)) continue;
    else if (isDefault(node)) add("default");
    else if (ts.isVariableStatement(node)) {
      node.declarationList.declarations.flatMap((declaration) => boundNames(declaration.name)).forEach((name) => add(name));
    } else if (node.name) {
      add(node.name.text);
      const members = ts.isEnumDeclaration(node) ? node.members : [];
      for (const member of members.filter((item) => !internal(item))) {
        add(`${node.name.text}.${member.name.text}`, "enumMembers");
      }
    }
  }
  return names;
}

/** The findings, and each export of a file that is found as a whole. */
export function withFileExports(findings, read = (file) => readFileSync(file, "utf8")) {
  const keys = new Set(findings);
  for (const key of findings) {
    const [kind, file] = JSON.parse(key);
    if (kind !== "files") continue;
    for (const [exportKind, name] of exportedNames(file, read(file))) keys.add(JSON.stringify([exportKind, file, name]));
  }
  return keys;
}

const asExport = (key) => {
  const [kind, file, name] = JSON.parse(key);
  return kind === "types" ? JSON.stringify(["exports", file, name]) : key;
};

/** The production findings that are left after the first run and its record. */
export function testOnly(production, all, doc) {
  const known = new Set([...all, ...baselineKeys(doc)].map(asExport));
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

export function check(doc, current, base, mode, recordChanged = false) {
  const listed = baselineKeys(doc);
  let findings = listed;
  if (mode === "--init") findings = current;
  if (mode === "--write") findings = listed.intersection(current);
  const errors = [];
  const changes = base?.changes ?? [];
  const notices = [];
  if (base !== null) {
    const added = findings.difference(baselineKeys(base));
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
  const doc = JSON.parse(readFileSync(path, "utf8"));
  const second = JSON.parse(readFileSync(testOnlyPath, "utf8"));
  if (second.stage !== testOnlyStage) throw new Error(`${testOnlyPath} needs stage ${testOnlyStage}`);
  const ref = process.env.UNUSED_CODE_RATCHET_BASE;
  const baseOf = (record) => (ref === undefined ? null : readBase(ref, runGit, readLocal, record));
  const changed = (record) => !mode && changesRecord(process.env.GITHUB_EVENT_NAME, runGit, record);
  function judge(record, list, current, base, label, hint) {
    const { errors, findings, notice } = check(list, current, base, mode, changed(record));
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

  const all = scan();
  judge(path, doc, all, baseOf(path), "unused-code-ratchet");
  const left = testOnly(withFileExports(scan(() => runKnip("--production"))), all, doc);
  judge(testOnlyPath, second, left, sameStage(baseOf(testOnlyPath)), "unused-code-ratchet test-only", testOnlyHint);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error("[unused-code-ratchet]", error.message);
    process.exitCode = 2;
  }
}
