#!/usr/bin/env node
// Compare Knip's report with the baseline and, when available, the base revision.
// Failed reads, new unused findings and baseline growth fail the check. A Knip
// version or knip.json change can allow additions for unchanged code.
// Stale entries are printed. They fail only in a pull request that edits the baseline.
// Until struck, they remain accepted even if the same name goes unused again.
// A second run reads production imports of card registration points, including entry exports.
// An import that is never called and a typeof import(...) both count as use.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import ts from "typescript";
import { parse as parseYaml } from "yaml";

const path = "scripts/audit/unused-code-ratchet.baseline.json";
const kinds = [
  "files", "dependencies", "devDependencies", "optionalPeerDependencies",
  "exports", "types", "enumMembers", "namespaceMembers",
];
const baselineKinds = [...kinds, "registrations"];
const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
const nonempty = (value) => typeof value === "string" && value.length > 0;

function runKnip(args) {
  return spawnSync("pnpm", ["exec", "knip", ...args], options);
}

const inScope = (file) => /^(src\/lib\/(lifecycle|artifacts)|packages\/agents\/src)\//.test(file);
const isTestFile = (file) => /(^|\/)__tests__\/|\.(test|spec)\./.test(file);

// Knip reports a module that no product code reaches as an unused file, not as unused
// exports. These are the names such a file declares and exports itself.
function declaredExports(path) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  return source.statements.flatMap((node) => {
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier || node.isTypeOnly || !node.exportClause || !ts.isNamedExports(node.exportClause)) return [];
      return node.exportClause.elements.filter((e) => !e.isTypeOnly).map((e) => e.name.text);
    }
    if (!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return [];
    if (ts.isVariableStatement(node)) return node.declarationList.declarations.map((d) => d.name.getText(source));
    return ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ? [node.name?.text ?? ""] : [];
  });
}

export function scan(source = runKnip, root = ".") {
  const json = ["--no-exit-code", "--reporter", "json"];
  const keys = new Set();
  collect(source(json), keys, false, root);
  collect(source(["--production", "--include-entry-exports", "--include", "files,exports,nsExports", ...json]), keys, true, root);
  return keys;
}

function collect({ status, signal, error, stdout, stderr }, keys, production, root) {
  if (error) throw error;
  const diagnostic = stripVTControlCharacters(`${stderr}\n${stdout}`)
    .match(/Error loading [^\r\n]+/i)?.[0];
  if (diagnostic) throw new Error(diagnostic);
  if (status !== 0 || signal) throw new Error(`Knip failed (${signal ?? status}) ${stderr}`);

  const report = JSON.parse(stdout);
  if (!Array.isArray(report?.issues)) throw new Error("Missing Knip issues array");
  function addFile(file) {
    if (!nonempty(file)) throw new Error("Invalid unused file");
    if (!production) {
      keys.add(JSON.stringify(["files", file, basename(file)]));
    } else if (inScope(file) && !isTestFile(file)) {
      for (const name of declaredExports(join(root, file))) addRegistration(file, name);
    }
  }
  function addRegistration(file, name) {
    if (/^register[A-Z]/.test(name)) keys.add(JSON.stringify(["registrations", file, name]));
  }
  if (Object.hasOwn(report, "files")) {
    if (!Array.isArray(report.files)) throw new Error("Invalid Knip files array");
    report.files.forEach(addFile);
  }
  for (const row of report.issues) {
    if (!nonempty(row?.file)) throw new Error("Missing Knip issue file");
    if (production && !inScope(row.file)) continue;
    for (const kind of production ? ["files", "exports", "nsExports"] : kinds) {
      if (!Object.hasOwn(row, kind)) continue;
      if (!Array.isArray(row[kind])) throw new Error(`Invalid ${kind} in ${row.file}`);
      for (const item of row[kind]) {
        if (kind === "files") {
          addFile(row.file);
          continue;
        }
        if (!nonempty(item?.name)) throw new Error(`Missing ${kind} name in ${row.file}`);
        if (production) {
          addRegistration(row.file, item.name);
          continue;
        }
        const name = item.namespace ? `${item.namespace}.${item.name}` : item.name;
        keys.add(JSON.stringify([kind, row.file, name]));
      }
    }
  }
}

function baselineKeys(doc) {
  if (!Array.isArray(doc?.findings) || !kinds.every((kind) => nonempty(doc.reasons?.[kind]))) {
    throw new Error(`Invalid findings or reasons in ${path}`);
  }
  const keys = new Set();
  for (const entry of doc.findings) {
    if (!Array.isArray(entry) || entry.length !== 3 || !baselineKinds.includes(entry[0]) || !entry.every(nonempty)) {
      throw new Error(`Invalid baseline entry ${JSON.stringify(entry)}`);
    }
    if (!nonempty(doc.reasons[entry[0]])) throw new Error(`Missing reason for ${entry[0]}`);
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

export function readBase(ref, git = runGit, read = readLocal) {
  if (!ref.trim()) throw new Error("Missing base ref");
  const commit = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  const exists = (file) => git(["ls-tree", "--name-only", commit, "--", file]).trim() !== "";
  const show = (file) => git(["show", `${commit}:${file}`]);
  if (!exists(path)) return null;
  const doc = JSON.parse(show(path));
  if (doc === null) throw new Error(`Invalid ${path} at ${ref}`);
  const changes = [];
  if (knipVersion(show) !== knipVersion(read)) changes.push("knip version");
  const config = exists("knip.json") ? JSON.parse(show("knip.json")) : null;
  if (!isDeepStrictEqual(JSON.parse(read("knip.json")), config)) changes.push("knip.json");
  if (!changes.length) return { ...doc, changes };

  // Only the first list of registration points may be added by such a change.
  const listedBefore = Boolean(doc.reasons?.registrations);
  const touched = new Set(git(["diff", "--name-only", "--no-renames", "-z", commit, "--"]).split("\0"));
  const manifests = new Map();
  function canAdd(key) {
    const [kind, file, name] = JSON.parse(key);
    if (touched.has(file) || (kind === "registrations" && listedBefore)) return false;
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
  const ref = process.env.UNUSED_CODE_RATCHET_BASE;
  const base = ref === undefined ? null : readBase(ref);
  const recordChanged = !mode && changesRecord(process.env.GITHUB_EVENT_NAME);
  const { errors, findings, notice } = check(doc, scan(), base, mode, recordChanged);
  if (notice) console.log(`[unused-code-ratchet] ${notice}`);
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
