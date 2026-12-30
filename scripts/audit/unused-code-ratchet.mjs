#!/usr/bin/env node
// Compare Knip's report with the baseline and, when available, the base revision.
// Failed reads, new unused findings and baseline growth fail the check. A Knip
// version or knip.json change can allow additions for unchanged code.
// Stale entries are printed. They fail only in a pull request that edits the baseline.
// Until struck, they remain accepted even if the same name goes unused again.
//
// A second run in Knip's production mode has a record of its own: files, exports
// and types that only tests use (cinatra#7808). It holds what Knip itself reports
// and the first run does not report. An entry is the file and the name of the
// declaration, whoever imports it. knip.json marks the production entries; a new
// program that is started and not imported is an entry there.
// A file that only tests use stands in the record as a whole, and Knip names none
// of its exports. Against the base, such a file may rename or drop exports, but it
// may not export more names than its copy on the base; the same holds for a file
// that was unused as a whole and becomes one that only tests use. Read for that: export
// const, let, var, function, class, type, interface and enum, export default, and
// export { a, b as c }. A name tagged @internal or @public at its export or at its
// declaration is not counted; of an overloaded function the signatures decide.
// A name that stood in one record on the base may stand in the other one: when
// its test is added or taken away, --write moves it, with the base set. It moves
// the entries of a renamed file too, when git pairs the old and the new file.
// Old code can fail as new, and it is a true finding: when production starts to
// use one export of a file that only tests used, Knip names the other exports of
// that file for the first time. In the first run it is the same for a file that
// was unused as a whole and gets its first test.
// Ways out: remove it, use it in production code, or tag an export @internal if
// it exists only for tests. A whole file that only helps tests belongs in a
// __tests__, tests or test-support folder.
// Stated limits (cinatra#7808; the counts are of main when the last stages were measured). Not read:
// - members of enums and namespaces: none on main was unused or used only by tests;
// - in a file that only tests use, export * and export * as (1 of 71 such files has one, a one-line pass-on), and export
//   namespace, export import, export =, a destructuring export and module.exports (none);
// - a tag on a declaration that stands in another file: tag such a name where it is exported (of 21 relative pass-ons
//   in those files, none led to a tagged declaration);
// - an export that its own file uses inside, because knip.json sets ignoreExportsUsedInFile. Of 3,891 such names, 6 had
//   no other user than their own declaration, 40 were used only as a type, 277 only by names that are reported already,
//   and 3,568 by live code;
// - export default of an imported name in an entry file of a core package (none);
// - a name bound with import x = require(...) and exported apart from it (no such binding in core's packages);
// - what such an entry file imports and then exports in a statement of its own, without from, as far as the base has it:
//   38 names on main that production imports from nowhere pass unused. A new one is refused (newApartExports), also one
//   that moves to another file, so the number can fall and cannot grow. A file that newly becomes an entry keeps its own.
// An export of a core package counts as used only when code imports it. A package's entry file that passes it on,
// with export { a } from or export * from, is no use of it: knip.json sets includeEntryExports for core's packages. Knip
// reads no name that such an entry file exports apart from its import, used or not: an entry file may not export one
// that its copy on the base did not. Read as entry files: what package.json names (exports, main, bin) and what
// knip.json lists, without tests and declaration files. A page, route, layout or other file that Next.js loads by its
// name (isLoadedByNext) is one when it passes the export on with export { a } from: the check follows it to its
// declaration, also through other files. Any other file under src that passes it on is none. An export * in such a page
// or route is not followed (none on main has one).
// Not read: what a test exports that knip.json lists as an entry, and declaration files (withoutOtherEntries); and, as
// before, what a file exports that knip starts by itself, from a script of package.json or for a test runner.
// Outside both runs: what the entry files of mcp-client, design, sdk-dashboard, sdk-extensions and sdk-ui pass on, because
// extensions import it and are not read; the entry files of the extension check, of src and of scripts.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, globSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, matchesGlob, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import ts from "typescript";
import { parse as parseYaml } from "yaml";

const path = "scripts/audit/unused-code-ratchet.baseline.json";
const testOnlyPath = "scripts/audit/unused-code-ratchet.test-only.baseline.json";
const testOnlyKinds = ["files", "exports", "types"];
const testOnlyHint = "Only tests use what follows. Remove it, use it in production code, or tag it @internal if it " +
  "exists only for tests. It can be old code: production just started to use another export of a file that only " +
  "tests used. A whole file cannot be tagged: a helper of tests belongs in a __tests__, tests or test-support " +
  "folder, and a file that is started and not imported is an entry in knip.json.";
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

/** The files, exports and types of the production run that the first run does not report. */
export function testOnly(production, all) {
  return new Set([...production.difference(all)].filter((key) => testOnlyKinds.includes(JSON.parse(key)[0])));
}

/** A test by its path: the folders and names that the project patterns of knip.json leave out of production. */
const testPath = /(^|\/)(__tests__|tests|test-support)\/|\.(test|spec)\.|(^|\/)vitest[^/]*(config|setup)\./;

/**
 * The findings without two kinds of entry that includeEntryExports would read as well, because it holds for a whole
 * package: a test that knip.json lists as an entry, and a declaration file (.d.ts, .d.mts, .d.cts), which knip starts
 * from the package's tsconfig and which no import reaches. An unused export of a helper of tests stays a finding.
 */
export function withoutOtherEntries(found) {
  const { workspaces = {} } = existsSync("knip.json") ? JSON.parse(readFileSync("knip.json", "utf8")) : {};
  const entries = Object.entries(workspaces).filter(([, { includeEntryExports }]) => includeEntryExports)
    .flatMap(([folder, { entry = [] }]) => [entry].flat().map((pattern) => join(folder, pattern.replace(/!$/, ""))));
  return new Set([...found].filter((key) => {
    const [kind, file] = JSON.parse(key);
    if (!["exports", "types", "enumMembers", "namespaceMembers"].includes(kind)) return true;
    if (file.startsWith("packages/") && /\.d\.[cm]?ts$/.test(file)) return false;
    return !(testPath.test(file) && entries.some((pattern) => matchesGlob(file, pattern)));
  }));
}

/**
 * Is this a file that Next.js loads by its name? Pages, routes and their neighbours count in every folder of src/app, a
 * few names only at its top, and three files stand beside it. A folder that starts with _ is private: nothing in it is
 * loaded. Every other file is an ordinary module.
 */
export function isLoadedByNext(file) {
  // `join` writes a backslash on Windows.
  const path = file.replaceAll("\\", "/");
  return !path.includes("/_") && [
    /^src\/app\/(.*\/)?(page|route|layout|template|default|loading|error|not-found|forbidden|unauthorized|sitemap)\.tsx?$/,
    /^src\/app\/(.*\/)?((apple-)?icon|opengraph-image|twitter-image)\d?\.tsx?$/,
    /^src\/app\/(global-error|global-not-found|robots|manifest)\.tsx?$/,
    /^src\/(proxy|middleware|instrumentation|instrumentation-client)\.ts$/,
  ].some((pattern) => pattern.test(path));
}

/**
 * The names a file exports itself, in every form of declaration and with every tag. Such a name hides the one that
 * `export *` would bring. An `export default` declaration exports no name of its own.
 */
function ownNames(statements) {
  const names = new Set();
  for (const node of statements) {
    if (ts.isExportDeclaration(node)) {
      if (node.exportClause && ts.isNamespaceExport(node.exportClause)) names.add(node.exportClause.name.text);
      continue;
    }
    const kinds = ((ts.canHaveModifiers(node) && ts.getModifiers(node)) || []).map((modifier) => modifier.kind);
    if (!kinds.includes(ts.SyntaxKind.ExportKeyword) || kinds.includes(ts.SyntaxKind.DefaultKeyword)) continue;
    if (ts.isVariableStatement(node)) {
      for (const { name } of node.declarationList.declarations) for (const bound of boundNames(name)) names.add(bound);
    } else if (node.name) {
      names.add(node.name.text);
    }
  }
  return names;
}

/** Follows the export `name` of a file to its declaration, and adds each file and name on the way to `reached`. */
function follow(file, name, reached, resolve) {
  const step = JSON.stringify([file, name]);
  if (reached.has(step)) return;
  reached.add(step);
  const { statements } = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  const go = (specifier, next) => {
    const target = resolve(specifier.text, file);
    if (target) follow(target, next, reached, resolve);
  };
  const passedOn = statements.filter(ts.isExportDeclaration);
  for (const { moduleSpecifier, exportClause } of passedOn) {
    if (!exportClause || !ts.isNamedExports(exportClause)) continue;
    const item = exportClause.elements.find((element) => element.name.text === name);
    if (!item) continue;
    const local = (item.propertyName ?? item.name).text;
    if (moduleSpecifier) return go(moduleSpecifier, local);
    return;
  }
  // A name that the file declares itself hides the one that export * would bring; export * never brings a default.
  if (name === "default" || ownNames(statements).has(name)) return;
  for (const { moduleSpecifier, exportClause } of passedOn) if (!exportClause) go(moduleSpecifier, name);
}

/**
 * The findings without the declarations of a package that a page or another file that Next.js loads passes on:
 * export { X as default } from "@cinatra-ai/dashboards/screens". Knip takes that for a re-export like the one of a
 * package's entry file.
 */
export function withoutPageExports(found) {
  const config = existsSync("tsconfig.json") ? ts.readConfigFile("tsconfig.json", ts.sys.readFile).config : {};
  const { options: compiler } = ts.convertCompilerOptionsFromJson(
    { module: "esnext", moduleResolution: "bundler", ...config.compilerOptions }, process.cwd(),
  );
  const resolve = (specifier, from) => {
    const target = ts.resolveModuleName(specifier, join(process.cwd(), from), compiler, ts.sys).resolvedModule;
    const file = target && relative(realpathSync("."), realpathSync(target.resolvedFileName)).replaceAll("\\", "/");
    if (!/^(packages|src)\/.*\.[cm]?[jt]sx?$/.test(file ?? "")) return null;
    // Types that stand beside a JavaScript file: knip reads the JavaScript.
    const script = file.replace(/\.d\.([cm]?)ts$/, ".$1js");
    return existsSync(script) ? script : file;
  };
  const reached = new Set();
  const files = existsSync("src") ? readdirSync("src", { recursive: true }).map((name) => join("src", name)) : [];
  for (const file of files.filter(isLoadedByNext)) {
    const { statements } = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
    for (const { moduleSpecifier, exportClause } of statements.filter(ts.isExportDeclaration)) {
      const target = moduleSpecifier && exportClause && ts.isNamedExports(exportClause) && resolve(moduleSpecifier.text, file);
      if (!target) continue;
      for (const item of exportClause.elements) follow(target, (item.propertyName ?? item.name).text, reached, resolve);
    }
  }
  return new Set([...found].filter((key) => {
    const [kind, file, name] = JSON.parse(key);
    return !(["exports", "types"].includes(kind) && reached.has(JSON.stringify([file, name])));
  }));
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

/** Every name that a variable declaration binds. */
const boundNames = (name) => ts.isIdentifier(name) ? [name.text]
  : name.elements.flatMap((element) => (ts.isBindingElement(element) ? boundNames(element.name) : []));

/**
 * Whether a local name of these statements is exported without a tag: whether a caller can reach a declaration
 * of that name that has none. A name that the file declares nowhere (an import, say) has none to read.
 */
function reachedUntagged(statements, tagged) {
  const local = new Map();
  const add = (name, declaration) => local.set(name, [...(local.get(name) ?? []), declaration]);
  for (const node of statements) {
    if (ts.isVariableStatement(node)) {
      const marked = tagged(node);
      for (const { name } of node.declarationList.declarations) for (const bound of boundNames(name)) add(bound, { marked });
    } else if (node.name && ts.isIdentifier(node.name)) {
      const isFunction = ts.isFunctionDeclaration(node);
      add(node.name.text, { marked: tagged(node), isFunction, isSignature: isFunction && !node.body });
    }
  }
  return (name) => {
    const found = local.get(name);
    if (found === undefined) return true;
    // A caller of an overloaded function uses its signatures, never the implementation.
    const overloaded = found.some((one) => one.isSignature);
    return found.some((one) => !one.marked && !(overloaded && one.isFunction && !one.isSignature));
  };
}

/**
 * The names a file exports, in the plain forms (see above). Knip names no export of an unused file. A name is
 * not counted when it is tagged @internal or @public: at its export, or at every declaration of this file that
 * it leads to, and of overloads at every signature. A tag in another file is not read.
 */
export function declared(file, text) {
  const names = new Set();
  // Knip's production mode reports no export with one of these tags.
  const tagged = (node) => ts.getJSDocTags(node).some((tag) => ["internal", "public"].includes(tag.tagName.text));
  const declaration = [
    ts.isFunctionDeclaration, ts.isClassDeclaration, ts.isTypeAliasDeclaration, ts.isInterfaceDeclaration,
    ts.isEnumDeclaration,
  ];
  const { statements } = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const untagged = reachedUntagged(statements, tagged);
  for (const node of statements) {
    if (tagged(node)) continue;
    const modifiers = (ts.canHaveModifiers(node) && ts.getModifiers(node)) || [];
    const has = (kind) => modifiers.some((modifier) => modifier.kind === kind);
    if (ts.isExportAssignment(node)) {
      const { expression } = node;
      if (!node.isExportEquals && (!ts.isIdentifier(expression) || untagged(expression.text))) names.add("default");
    } else if (ts.isExportDeclaration(node)) {
      if (!node.exportClause || !ts.isNamedExports(node.exportClause)) continue;
      for (const item of node.exportClause.elements) {
        if (tagged(item)) continue;
        if (node.moduleSpecifier || untagged((item.propertyName ?? item.name).text)) names.add(item.name.text);
      }
    } else if (!has(ts.SyntaxKind.ExportKeyword)) {
      continue;
    } else if (ts.isVariableStatement(node)) {
      for (const { name } of node.declarationList.declarations) {
        if (ts.isIdentifier(name) && untagged(name.text)) names.add(name.text);
      }
    } else if (declaration.some((is) => is(node))) {
      if (node.name && !untagged(node.name.text)) continue;
      names.add(has(ts.SyntaxKind.DefaultKeyword) ? "default" : node.name.text);
    }
  }
  return names;
}

/**
 * Exports added to a file that only tests use and that one of the records held as a whole on the base: the second
 * one, or the first one (`otherBase`) while nothing used the file at all. No record names the exports, so the file
 * is compared with its copy on the base: it may not export more names than that copy.
 */
export function newExports(current, base, otherBase, read = readLocal) {
  const held = [base, otherBase].flatMap((record) => (record === null ? [] : [...baselineKeys(record)]));
  const recorded = [...current.intersection(new Set(held))].map((key) => JSON.parse(key));
  return recorded.filter(([kind]) => kind === "files").flatMap(([, file]) => {
    const copy = base.copy(file);
    // The extension says how a text parses: the copy is read under the name it has on the base.
    const before = copy === null ? new Set() : declared(copy.file, copy.text);
    const now = declared(file, read(file));
    if (now.size <= before.size) return [];
    return [...now.difference(before)].map((name) => `New export ${JSON.stringify([file, name])} in a file that only ` +
      "tests use. Remove it, tag it @internal if it exists only for tests, or use the file in production code.");
  });
}

/** The names a file imports and then exports in a statement of its own: import { a } from "./x"; export { a }; */
export function passedOnApart(file, text) {
  const { statements } = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const imported = new Set(statements.filter(ts.isImportDeclaration).flatMap(({ importClause }) => {
    const { name, namedBindings } = importClause ?? {};
    const bound = !namedBindings ? [] : ts.isNamespaceImport(namedBindings) ? [namedBindings] : namedBindings.elements;
    return [...(name ? [name] : []), ...bound.map((one) => one.name)].map((one) => one.text);
  }));
  const items = statements.filter((node) => ts.isExportDeclaration(node) && !node.moduleSpecifier)
    .flatMap((node) => [...node.exportClause.elements]);
  return new Set(items.filter((item) => imported.has((item.propertyName ?? item.name).text)).map((item) => item.name.text));
}

/** The entry files of core's packages: of those whose settings in knip.json have includeEntryExports. */
function coreEntryFiles() {
  const { workspaces = {} } = existsSync("knip.json") ? JSON.parse(readFileSync("knip.json", "utf8")) : {};
  const patterns = Object.keys(workspaces).filter((pattern) => pattern !== ".");
  const folders = new Map();
  // A folder that knip.json names itself reads its own settings, not those of a pattern that also matches it.
  for (const pattern of [...patterns.filter((one) => one.includes("*")), ...patterns.filter((one) => !one.includes("*"))]) {
    for (const folder of globSync(pattern)) folders.set(folder, workspaces[pattern]);
  }
  const targets = (value) => typeof value === "string" ? [value]
    : Object.values(value ?? {}).flatMap(targets);
  return [...new Set([...folders].flatMap(([folder, { includeEntryExports, entry = [] }]) => {
    const manifest = join(folder, "package.json");
    if (!includeEntryExports || !existsSync(manifest)) return [];
    const { exports, main, bin } = JSON.parse(readFileSync(manifest, "utf8"));
    const found = (pattern) => globSync(join(folder, pattern));
    // The list of knip.json is read in its order: a pattern that starts with ! takes files out of what stands before it.
    const listed = [entry].flat().map((pattern) => pattern.replace(/!$/, "")).reduce((files, pattern) => pattern.startsWith("!")
      ? files.filter((file) => !matchesGlob(file, join(folder, pattern.slice(1))))
      : [...files, ...found(pattern)], []);
    return [...targets([exports, main, bin]).flatMap(found), ...listed]
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !/\.d\.[cm]?ts$/.test(file) && !testPath.test(file));
  }))];
}

/**
 * The names that an entry file of a core package exports apart from their import and that its copy on the base did
 * not export that way. Knip reads none of them, so the form is refused, whether code imports the name or not.
 */
function newApartExports(base, read = readLocal) {
  return coreEntryFiles().flatMap((file) => {
    const now = passedOnApart(file, read(file));
    if (!now.size) return [];
    const copy = base.copy(file);
    const before = copy === null ? new Set() : passedOnApart(copy.file, copy.text);
    return [...now.difference(before)].map((name) => `New export ${JSON.stringify([file, name])} apart from its ` +
      'import. Write it in one statement with from, as in export { name } from "module", so that the check reads ' +
      "whether code imports it.");
  });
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

/** The files that git reads as renamed since `commit`, the old name of each to the new one. */
function renamesSince(commit, git) {
  const parts = git(["diff", "--no-ext-diff", "--name-status", "-z", "-M", "--diff-filter=R", commit, "--"]).split("\0");
  const renames = new Map();
  for (let i = 0; i + 2 < parts.length; i += 3) renames.set(parts[i + 1], parts[i + 2]);
  return renames;
}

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
  // A recorded file may be renamed with its entries: they are the base's entries under the new name too. They stay
  // under the old one, where the record may still hold them as stale.
  const renames = renamesSince(commit, git);
  const recorded = new Set(doc.findings?.map((entry) => JSON.stringify(entry)));
  doc.findings = doc.findings?.flatMap((entry) => {
    const [kind, file, name] = entry;
    const to = renames.get(file);
    if (to === undefined) return [entry];
    const moved = [kind, to, kind === "files" ? basename(to) : name];
    return recorded.has(JSON.stringify(moved)) ? [entry] : [entry, moved];
  });
  const before = new Map([...renames].map(([from, to]) => [to, from]));
  /** The base's copy of the file that stands under this name now, with its name there; null when there is none. */
  const copy = (file) => {
    const old = before.get(file) ?? file;
    return exists(old) ? { file: old, text: show(old) } : null;
  };
  const changes = [];
  if (knipVersion(show) !== knipVersion(read)) changes.push("knip version");
  const config = exists("knip.json") ? JSON.parse(show("knip.json")) : null;
  if (!isDeepStrictEqual(JSON.parse(read("knip.json")), config)) changes.push("knip.json");
  if (!changes.length) return { ...doc, changes, copy };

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
  return { ...doc, changes, canAdd, copy };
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
    errors.push("A record at the base held one of these names. Set UNUSED_CODE_RATCHET_BASE to the base, for example origin/main, and run " +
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
  const all = withoutOtherEntries(withoutPageExports(scan()));
  const runs = [
    { record: path, label: "unused-code-ratchet", current: all },
    {
      record: testOnlyPath, label: "unused-code-ratchet test-only", hint: testOnlyHint,
      current: testOnly(withoutOtherEntries(withoutPageExports(scan(() => runKnip("--production")))), all),
    },
  ].map((run) => ({
    ...run,
    doc: JSON.parse(readFileSync(run.record, "utf8")),
    base: ref === undefined ? null : readBase(ref, runGit, readLocal, run.record),
  }));
  runs.forEach(({ record, label, hint, current, doc, base }, index) => {
    const recordChanged = !mode && changesRecord(process.env.GITHUB_EVENT_NAME, runGit, record);
    const { errors, findings, notice } = check(doc, current, base, mode, recordChanged, runs[1 - index].base);
    if (base !== null) {
      errors.push(...(record === testOnlyPath ? newExports(current, base, runs[1 - index].base) : newApartExports(base)));
    }
    if (notice) console.log(`[${label}] ${notice}`);
    if (mode === "--write" || (mode === "--init" && !errors.length)) {
      writeFileSync(record, JSON.stringify({ reasons: doc.reasons, findings }, null, 2) + "\n");
    }
    if (errors.length) {
      // A stale entry is no new finding, so the ways out of one do not fit it.
      const finding = hint && errors.some((error) => /^(New unused|New export|Baseline grew) /.test(error));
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
