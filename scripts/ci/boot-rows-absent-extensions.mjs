#!/usr/bin/env node
// Boot-row check: a boot with only the required extensions writes no database
// row named after an extension that is not installed (cinatra#5362, stage 1).
//
// The prod-boot e2e (scripts/ci/prod-boot-e2e.sh, the `image` job) boots the
// image that carries ONLY the required extension set against a FRESH database:
// `cinatra setup prod`, then the app start. Right after the start-log check it
// dumps every row of every ordinary table of that database, one line per row,
// `<schema>.<table><TAB><the row as JSON>`, and pipes the dump here.
//
// WHAT THE CHECK READS: those rows. Every string value (at any depth of a json
// or jsonb column, and inside a text value that itself parses as a JSON object
// or array) and every JSON object key, judged by the border gate's own leaf
// reading (scripts/ci/lib/pack-leaf-reading.mjs: a package's leaf, ending in a
// kind suffix, as a whole part of the value; the leaf of a scoped name is a
// part). A row value naming an ABSENT extension is a finding.
//
// THE ABSENT SET is data, no names in code: every packageName of the two
// committed locks (cinatra-required-extensions.lock.json and
// cinatra-dev-extensions.lock.json) minus those of the required lock (the set
// the image carries). A value naming a REQUIRED extension is fine.
//
// ANTI-VACUITY: a dump with no row, or one in which the same reading finds no
// REQUIRED extension (the boot's lifecycle anchor rows name each), is an error:
// the check then read nothing.
//
// THE LIST (boot-rows-absent-extensions.list.json, next to this file) records
// the findings known today, each with the issue that removes it. It only
// shrinks: a key added against the base branch fails (floor-base-guard.mjs,
// base from BOOT_ROWS_LIST_BASE, else the pull request's base branch), and a
// listed key the boot no longer writes fails until it leaves the list. A new
// finding fails and is printed as the list line to record.
//
// A finding's key: `<schema>.<table> <JSON Pointer of the token in the row>
// [(key)] -> <package(s)>`, array indexes written `*` (row order and array
// order are not identities). No row value is printed.
//
// STAGE 2, THE CATALOG (cinatra#5362). The same step also dumps the fresh
// database's own catalog after the boot, one line per object,
// `catalog<TAB><kind><TAB><schema><TAB><table><TAB><name><TAB><grantees>`
// (CATALOG_KINDS; the schema is empty for a schema or a role, the table is set
// for a column, a constraint and a trigger; grantees, comma-separated, are the
// roles a relation's ACL names). An object's owners (catalogFindings):
//   - the product's record, first: the migration host grants each declared
//     table to its extension's own role and to no other extension role, so a
//     relation granted to the role of a locked package belongs to it;
//   - else its OWN name in the product's extension-owned form: it starts with
//     `extensionTablePrefix(p)` or equals `extensionDatabaseRoleName(p)`
//     (packages/sdk-extensions/src/manifest.ts, called for every package of
//     both locks; never rebuilt here);
//   - and the leaf reading above (a hyphenated leaf as a whole part, for a
//     quoted name).
// An object is a finding when it has owners and none is required. Prefixes
// nest, so a name both a required and an absent package's form match is
// ambiguous and not a finding; a leaf a required package also carries is not
// read (in the rows too).
// A catalog key: `<kind> <schema>.<table>.<name> -> <package(s)>` (empty parts
// left out), and ` (x<n>)` when n objects of one kind share that name (an
// overloaded function): a count that grows, or shrinks, changes the key.
// A catalog that is empty, or that lacks a table the rows came from, is an
// error: nothing is judged from an incomplete dump.
//
// STATED LIMITS: a package in neither lock is not read (as in
// boot-log-extension-imports.mjs); a package whose leaf has no kind suffix is
// not read (as in the border gate); a leaf joined to other characters inside a
// value (prose, `<leaf>.`) is not a part; numbers, booleans and null are not
// read; a row the boot writes after the dump (a later request, a timer) is not
// read; views, sequences and the schemas pg_catalog, information_schema and
// pg_toast* are not read. The catalog: the bare underscore form of a leaf
// (`<a>_<b>_agent` without the `ext_` prefix) is not read; objects of the
// schemas pg_catalog, information_schema, pg_toast* and pg_temp* are not read
// (schemas and roles are); the product's name functions are loaded from the
// checkout's TypeScript source, so the runner needs a Node that strips types
// (22.18 or later; an older one fails closed). A package for which a product
// function refuses a name form (an unscoped name; a role over 63 bytes) has no
// such form; the other packages are still judged. AMBIGUITY: without a grant,
// a name that matches the forms of a required and of an absent package is not
// a finding (required `@x/plane-connector` with a table `extra_connector_items`
// and absent `@x/plane-connector-extra-connector` share the name
// `ext_x_plane_connector_extra_connector_items`); a leaf that a required and
// an absent package share under different scopes is not read.
//
// STAGE 3, PACKAGE NAMES THAT ARE NOT INSTALLED (cinatra#5362). Every string
// value under a key named `package_name` or `packageName` (a row's column, or a
// key inside a row's JSON value, by the same walk) that is a scoped package
// name (the form `extensionTablePrefix` accepts) is a finding when it is
// neither installed (a `package_name` of an `installed_extension` row in the
// same dump) nor a workspace package (a `name` of `packages/*/package.json` in
// the checkout the check runs from; the image job checks the repository out on
// the runner) nor core's reserved assistant identity (the value of
// `BUILT_IN_CINATRA_ASSISTANT_PACKAGE_NAME`, read from
// packages/agents/src/builtin-assistant-template.ts, where core defines it).
// A key: `<schema>.<table> <JSON Pointer> -> <package> (not installed)`. A dump
// with no installed package, an empty workspace or no reserved identity is an
// error. STATED LIMITS: a package name under another key is not read by this
// reading; the reserved identity is matched only as that one exact value.
//
// CLI: node scripts/ci/boot-rows-absent-extensions.mjs --repo-root <dir> < rows-and-catalog
//   exit 0: no unlisted finding, no stale entry, the list does not grow;
//   exit 1: findings or list defects, printed; exit 2: unreadable input or lock.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareFloorWithBase, isNotOnBase, newKeys, readFileAtBase } from "../audit/lib/floor-base-guard.mjs";
import { DEV_LOCK, REQUIRED_LOCK, readLockPackages } from "./boot-log-extension-imports.mjs";
import { jsonLeafOccurrences, jsonPointer, leafParts, packLeafNames } from "./lib/pack-leaf-reading.mjs";

export const TAG = "[boot-rows-absent-extensions]";
export const LIST_REL = "scripts/ci/boot-rows-absent-extensions.list.json";
export const SCRIPT_REL = "scripts/ci/boot-rows-absent-extensions.mjs";
export const BASE_VAR = "BOOT_ROWS_LIST_BASE";
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/i;

/** `{ required, absent }` package-name sets from the two locks; throws when a lock is missing or empty. */
export function lockSets(repoRoot) {
  const required = readLockPackages(repoRoot, REQUIRED_LOCK);
  const absent = new Set([...readLockPackages(repoRoot, DEV_LOCK)].filter((p) => !required.has(p)));
  return { required, absent };
}

/** The dump as `[{ table, row }]`; throws on a line that is not `<schema>.<table><TAB><JSON object>`. */
export function parseRows(text) {
  const rows = [];
  for (const [i, line] of String(text).split("\n").entries()) {
    if (!line.trim()) continue;
    const tab = line.indexOf("\t");
    const table = tab > 0 ? line.slice(0, tab) : "";
    if (!/^[^.\s]+\.[^\s]+$/.test(table)) throw new Error(`line ${i + 1} does not start with <schema>.<table> and a tab`);
    let row;
    try {
      row = JSON.parse(line.slice(tab + 1));
    } catch (e) {
      throw new Error(`line ${i + 1} (${table}) is not a JSON row: ${e.message}`);
    }
    if (row === null || typeof row !== "object" || Array.isArray(row)) throw new Error(`line ${i + 1} (${table}) is not a JSON object`);
    rows.push({ table, row });
  }
  return rows;
}

/** The object kinds of the catalog dump. */
export const CATALOG_KINDS = new Set(["schema", "role", "table", "index", "sequence", "view", "type", "relation", "column", "constraint", "trigger", "function"]);

/** The dump split in its row lines and its catalog objects `{ kind, schema, table, name[, grantees] }`; throws on a malformed catalog line. */
export function splitDump(text) {
  const rowLines = [];
  const catalog = [];
  for (const [i, line] of String(text).split("\n").entries()) {
    if (!line.startsWith("catalog\t")) {
      rowLines.push(line);
      continue;
    }
    const f = line.split("\t");
    if ((f.length !== 5 && f.length !== 6) || !CATALOG_KINDS.has(f[1]) || !f[4]) {
      throw new Error(`line ${i + 1} is not a catalog object (catalog, kind, schema, table, name[, grantees])`);
    }
    const o = { kind: f[1], schema: f[2], table: f[3], name: f[4] };
    if (f.length === 6) o.grantees = f[5] ? f[5].split(",") : [];
    catalog.push(o);
  }
  return { rowsText: rowLines.join("\n"), catalog };
}

/** The product's name functions (packages/sdk-extensions/src/manifest.ts), loaded from the checkout. */
export async function loadNameFunctions(repoRoot) {
  const m = await import(pathToFileURL(join(repoRoot, "packages", "sdk-extensions", "src", "manifest.ts")).href);
  if (typeof m.extensionTablePrefix !== "function" || typeof m.extensionDatabaseRoleName !== "function") {
    throw new Error("packages/sdk-extensions/src/manifest.ts exports no extensionTablePrefix or extensionDatabaseRoleName");
  }
  return { tablePrefix: m.extensionTablePrefix, roleName: m.extensionDatabaseRoleName };
}

/** The leaves of `packs` that no package of `other` shares: a leaf two packages carry is ambiguous. */
export function unsharedLeaves(packs, other = new Set()) {
  const leaves = packLeafNames(packs);
  for (const leaf of packLeafNames(other).keys()) leaves.delete(leaf);
  return leaves;
}

/**
 * The finding keys (sorted) of the catalog objects that belong to a package of `absent`.
 * `packs` is every package of both locks; `tablePrefix` and `roleName` are the product's functions.
 *
 * WHO OWNS AN OBJECT, in this order:
 *   1. the product's record: the migration host grants an extension's declared tables to that
 *      extension's own role, and only to it (src/lib/extension-migration-host.ts,
 *      buildExtensionRoleQueries revokes every table grant first, buildDeclaredTableGrantQueries grants
 *      each declared table). A relation whose grantees include the role of a locked package belongs
 *      to those packages;
 *   2. else the name: the packages whose table prefix starts the name, or whose role is the name.
 *      Prefixes nest (`plane-connector` and `plane-connector-extra-connector`), so a name that a
 *      required package's form also matches is AMBIGUOUS and is not a finding;
 *   3. the leaf reading, with a leaf that a required package also carries left out (ambiguous).
 * An object is a finding when it has owners and none of them is required.
 */
export function catalogFindings(catalog, { packs, absent, tablePrefix, roleName }) {
  // Each name form is derived per package inside its own guard: a function that refuses a package
  // (an unscoped name owns no prefix; a role over PostgreSQL's 63-byte limit cannot exist) leaves that
  // package without that form, and every other package is still judged.
  const derive = (fn, p) => {
    try {
      return fn(p);
    } catch {
      return null;
    }
  };
  const forms = [...packs].map((p) => ({ p, prefix: derive(tablePrefix, p), role: derive(roleName, p) }));
  const byRoleName = new Map(forms.filter((x) => x.role !== null).map((x) => [x.role, x.p]));
  const required = new Set([...packs].filter((p) => !absent.has(p)));
  const leaves = unsharedLeaves(absent, required);
  const counts = new Map();
  for (const o of catalog) {
    let owners = new Set((o.grantees ?? []).filter((g) => byRoleName.has(g)).map((g) => byRoleName.get(g)));
    if (!owners.size) {
      owners = new Set(
        forms
          .filter((x) => (x.prefix !== null && o.name.startsWith(x.prefix)) || (x.role !== null && o.name === x.role))
          .map((x) => x.p),
      );
    }
    for (const leaf of leafParts(o.name, leaves)) for (const p of leaves.get(leaf)) owners.add(p);
    if (!owners.size || [...owners].some((p) => required.has(p))) continue;
    const place = [o.schema, o.table, o.name].filter(Boolean).join(".");
    const key = `${o.kind} ${place} -> ${[...owners].sort().join(", ")}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => (n > 1 ? `${k} (x${n})` : k)).sort();
}

/** A text value that is itself a JSON object or array is read as that document (recursively). */
export function expandJsonText(v) {
  if (typeof v === "string") {
    const t = v.trim();
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
      try {
        const doc = JSON.parse(t);
        if (doc !== null && typeof doc === "object") return expandJsonText(doc);
      } catch {
        /* not JSON: read as text */
      }
    }
    return v;
  }
  if (Array.isArray(v)) return v.map(expandJsonText);
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandJsonText(x)]));
  return v;
}

/** The finding keys (sorted, distinct) of the rows that name a package of `packs`; a leaf that a
 *  package of `other` also carries is ambiguous and not read. */
export function rowFindings(rows, packs, other) {
  const leaves = unsharedLeaves(packs, other);
  const keys = new Set();
  for (const { table, row } of rows) {
    for (const { leaf, path, isKey } of jsonLeafOccurrences(expandJsonText(row), leaves)) {
      const pointer = jsonPointer(path.map((p) => (typeof p === "number" ? "*" : p))) || "/";
      keys.add(`${table} ${pointer}${isKey ? " (key)" : ""} -> ${leaves.get(leaf).join(", ")}`);
    }
  }
  return [...keys].sort();
}

/** The ending of every key of the not-installed reading. */
export const NOT_INSTALLED_MARK = " (not installed)";

/** The keys a row names a package under. */
export const PACKAGE_NAME_KEYS = new Set(["package_name", "packageName"]);

/** The `name` of every workspace package (the package.json of each folder under packages/); throws when there is none. */
export function workspacePackageNames(repoRoot) {
  const dir = join(repoRoot, "packages");
  const names = new Set();
  for (const d of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
    const manifest = join(dir, d.name, "package.json");
    if (!d.isDirectory() || !existsSync(manifest)) continue;
    const name = JSON.parse(readFileSync(manifest, "utf8")).name;
    if (typeof name === "string" && name) names.add(name);
  }
  if (names.size === 0) throw new Error(`no workspace package under ${dir}`);
  return names;
}

/** Where core defines its reserved assistant identity, and the declaration read there. */
export const RESERVED_ASSISTANT_SOURCE = "packages/agents/src/builtin-assistant-template.ts";
const RESERVED_ASSISTANT_DECLARATION = /^export const BUILT_IN_CINATRA_ASSISTANT_PACKAGE_NAME = "([^"]+)";$/m;

/** Core's reserved assistant identity, read from its definition; throws when it is not found. */
export function reservedAssistantPackageName(repoRoot) {
  const m = RESERVED_ASSISTANT_DECLARATION.exec(readFileSync(join(repoRoot, RESERVED_ASSISTANT_SOURCE), "utf8"));
  if (!m) throw new Error(`${RESERVED_ASSISTANT_SOURCE} declares no BUILT_IN_CINATRA_ASSISTANT_PACKAGE_NAME`);
  return m[1];
}

/**
 * The finding keys (sorted, distinct) of the rows that name, under PACKAGE_NAME_KEYS, a scoped package
 * that is neither installed (an `installed_extension` row of the same dump), nor in `workspace`, nor
 * `reserved`. `isScopedName` is the product's scoped-name form. Throws when no package is installed.
 */
export function notInstalledFindings(rows, { workspace, reserved, isScopedName }) {
  const installed = new Set(
    rows.filter((r) => r.table.endsWith(".installed_extension")).map((r) => r.row.package_name).filter((v) => typeof v === "string"),
  );
  if (installed.size === 0) throw new Error("no installed_extension row names a package; the dump is incomplete");
  const keys = new Set();
  const visit = (v, path, table) => {
    if (Array.isArray(v)) v.forEach((x, i) => visit(x, [...path, i], table));
    else if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (PACKAGE_NAME_KEYS.has(k) && typeof x === "string" && isScopedName(x) && !installed.has(x) && !workspace.has(x) && x !== reserved) {
          const pointer = jsonPointer([...path, k].map((p) => (typeof p === "number" ? "*" : p)));
          keys.add(`${table} ${pointer} -> ${x}${NOT_INSTALLED_MARK}`);
        }
        visit(x, [...path, k], table);
      }
    }
  };
  for (const { table, row } of rows) visit(expandJsonText(row), [], table);
  return [...keys].sort();
}

/** The list as `{ key: issue }`; throws on a list that is not one. */
export function parseList(text) {
  const doc = JSON.parse(text);
  if (!doc?.findings || typeof doc.findings !== "object" || Array.isArray(doc.findings)) throw new Error("the list has no `findings` object");
  for (const [key, issue] of Object.entries(doc.findings)) {
    if (typeof issue !== "string" || !ISSUE_RE.test(issue)) throw new Error(`the issue of "${key}" is not of the form repo#N`);
  }
  return doc.findings;
}

/** The list compared with its copy on the base; a base that holds neither the list nor a script naming it is the introducing change. */
export function checkBase({ repoRoot, env, listed }) {
  const result = compareFloorWithBase({
    gate: "boot-rows-absent-extensions",
    envVar: BASE_VAR,
    floorPath: LIST_REL,
    headFloor: listed,
    // A key of a reading the base copy of this script does not have is that reading's seed, not
    // growth (the rule a new point of the made-up proof follows): today the `(not installed)` reading.
    parse: (text, at) => {
      const script = readFileAtBase(at.repoRoot, at.ref, SCRIPT_REL);
      if (!script.ok && !isNotOnBase(script)) throw new Error(script.reason);
      return { listed: parseList(text), seedsNotInstalled: !(script.ok && script.text.includes(NOT_INSTALLED_MARK)) };
    },
    grown: (base, head) =>
      newKeys(Object.keys(base.listed), Object.keys(head)).filter((k) => !(base.seedsNotInstalled && k.endsWith(NOT_INSTALLED_MARK))),
    repoRoot,
    env,
  });
  if (result.status === "unreadable" && result.ref && !readFileAtBase(repoRoot, result.ref, LIST_REL).ok) {
    const scriptAtBase = readFileAtBase(repoRoot, result.ref, SCRIPT_REL);
    const introducing = scriptAtBase.ok ? !scriptAtBase.text.includes(LIST_REL) : /is not on the base/.test(scriptAtBase.reason);
    if (introducing) {
      return { ok: true, lines: [`${TAG} the base "${result.ref}" holds neither ${LIST_REL} nor a script that names it: the introducing change; nothing to compare.`] };
    }
  }
  return result;
}

/**
 * The verdict on one dump against the list: `{ ok, lines, findings, unlisted, stale }`.
 * Throws (exit 2) when the dump reads nothing.
 */
export function judge({ rows, required, absent, listed, catalog, names, packageNames }) {
  if (rows.length === 0) throw new Error("the dump holds no row; the check read nothing");
  const named = rowFindings(rows, required);
  if (named.length === 0) throw new Error(`no row of the ${rows.length} read names a required extension; the reading reads nothing`);
  const findings = rowFindings(rows, absent, required);
  if (catalog !== undefined) {
    if (catalog.length === 0) throw new Error("the catalog dump holds no object; the check read nothing");
    const tables = new Set(catalog.filter((o) => o.kind === "table").map((o) => `${o.schema}.${o.name}`));
    const missing = [...new Set(rows.map((r) => r.table))].filter((t) => !tables.has(t)).sort();
    if (missing.length) throw new Error(`the catalog dump lacks ${missing.length} table(s) the rows came from (${missing.slice(0, 3).join(", ")}); it is incomplete`);
    findings.push(...catalogFindings(catalog, { packs: new Set([...required, ...absent]), absent, ...names }));
    findings.sort();
  }
  if (packageNames !== undefined) {
    findings.push(...notInstalledFindings(rows, packageNames));
    findings.sort();
  }
  const unlisted = findings.filter((k) => !Object.hasOwn(listed, k));
  const stale = Object.keys(listed).filter((k) => !findings.includes(k)).sort();
  const lines = [];
  if (unlisted.length) {
    lines.push(
      `${TAG} FAIL — ${unlisted.length} place(s) the required-only boot wrote name an extension that is not installed.`,
      `${TAG} Remove the write, or record each in ${LIST_REL} under "findings" with the issue that removes it:`,
      ...unlisted.map((k) => `    ${JSON.stringify(k)}: "<repo#N>",`),
    );
  }
  if (stale.length) lines.push(`${TAG} FAIL — ${stale.length} listed place(s) the boot no longer writes; REMOVE them from ${LIST_REL}:`, ...stale.map((k) => `  - ${k}`));
  const tables = new Set(rows.map((r) => r.table)).size;
  if (!unlisted.length && !stale.length) {
    lines.push(`${TAG} OK — ${rows.length} rows of ${tables} tables read${catalog ? ` and ${catalog.length} catalog objects` : ""}; ${findings.length} place(s) name an absent extension, all listed; ${named.length} place(s) name a required one.`);
  }
  return { ok: unlisted.length === 0 && stale.length === 0, lines, findings, unlisted, stale };
}

async function main(argv) {
  const at = argv.indexOf("--repo-root");
  const repoRoot = at >= 0 && argv[at + 1] ? argv[at + 1] : process.cwd();
  let sets;
  let listed;
  let rows;
  let catalog;
  let names;
  let packageNames;
  try {
    sets = lockSets(repoRoot);
    const p = join(repoRoot, LIST_REL);
    if (!existsSync(p)) throw new Error(`${LIST_REL} is missing; an absent list is not an empty one`);
    listed = parseList(readFileSync(p, "utf8"));
    const dump = splitDump(readFileSync(0, "utf8"));
    rows = parseRows(dump.rowsText);
    catalog = dump.catalog;
    names = await loadNameFunctions(repoRoot);
    const { tablePrefix } = names;
    packageNames = {
      workspace: workspacePackageNames(repoRoot),
      reserved: reservedAssistantPackageName(repoRoot),
      isScopedName: (v) => {
        try {
          tablePrefix(v);
          return true;
        } catch {
          return false;
        }
      },
    };
  } catch (err) {
    console.error(`${TAG} cannot read its input: ${err.message}`);
    return 2;
  }
  const guard = checkBase({ repoRoot, env: process.env, listed });
  for (const line of guard.lines) (guard.ok ? console.log : console.error)(line);
  let verdict;
  try {
    verdict = judge({ rows, ...sets, listed, catalog, names, packageNames });
  } catch (err) {
    console.error(`${TAG} ${err.message}`);
    return 2;
  }
  for (const line of verdict.lines) (verdict.ok ? console.log : console.error)(line);
  return guard.ok && verdict.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
