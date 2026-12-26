#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const path = "scripts/audit/unused-code-ratchet.baseline.json";
const kinds = [
  "files", "dependencies", "devDependencies", "optionalPeerDependencies",
  "exports", "types", "enumMembers", "namespaceMembers",
];
const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
const nonempty = (value) => typeof value === "string" && value.length > 0;

function runKnip() {
  return spawnSync("pnpm", ["exec", "knip", "--no-exit-code", "--reporter", "json"], options);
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

export function readBase(ref, git = (args) => execFileSync("git", args, options)) {
  if (!ref.trim()) throw new Error("Missing base ref");
  const commit = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  if (!git(["ls-tree", "--name-only", commit, "--", path]).trim()) return null;
  const doc = JSON.parse(git(["show", `${commit}:${path}`]));
  if (doc === null) throw new Error(`Invalid ${path} at ${ref}`);
  return doc;
}

export function check(doc, current, base, mode) {
  const listed = baselineKeys(doc);
  let findings = listed;
  if (mode === "--init") findings = current;
  if (mode === "--write") findings = listed.intersection(current);
  const errors = [];
  if (base !== null) {
    for (const key of findings.difference(baselineKeys(base))) {
      errors.push(`Baseline grew ${key}. Remove it or use it and strike the entry.`);
    }
  }
  for (const key of current.difference(findings)) {
    errors.push(`New unused ${key}. Remove it or use it.`);
  }
  const stale = findings.difference(current);
  for (const key of stale) errors.push(`Strike stale entry ${key}.`);
  if (stale.size) errors.push("Run node scripts/audit/unused-code-ratchet.mjs --write");
  return { errors, findings: [...findings].sort().map((key) => JSON.parse(key)) };
}

function main() {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || ![undefined, "--write", "--init"].includes(mode)) throw new Error("Unknown arguments");
  const doc = JSON.parse(readFileSync(path, "utf8"));
  const ref = process.env.UNUSED_CODE_RATCHET_BASE;
  const base = ref === undefined ? null : readBase(ref);
  const { errors, findings } = check(doc, scan(), base, mode);
  if (mode === "--write" || (mode === "--init" && !errors.length)) {
    writeFileSync(path, JSON.stringify({ reasons: doc.reasons, findings }, null, 2) + "\n");
  }
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log(`[unused-code-ratchet] OK — ${findings.length} listed findings`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error("[unused-code-ratchet]", error.message);
    process.exitCode = 2;
  }
}
