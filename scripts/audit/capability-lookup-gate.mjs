#!/usr/bin/env node
// See capability-lookup-gate.md for scope and limits.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import {
  DECLARATION_FILE_RE, FIXTURE_OR_TEST_HELPER_MODULE_RE, FIXTURE_PATHS, PRODUCT_ROOTS,
  SKIP_DIRS, isProductFile, routeEntryFiles, walkProductFiles,
} from "../ci/core-extension-border-gate.mjs";
import { appEntryReading } from "./lib/app-entry-file.mjs";
import { packCheckout, packFiles, pinnedPacks } from "./lib/assert-extensions-cloned.mjs";
import { compareFloorWithBase, readBaseFloor } from "./lib/floor-base-guard.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SDK = "packages/sdk-extensions/";
const LIST = "scripts/audit/capability-lookup-gate.recorded.json";
const GATE = "scripts/audit/capability-lookup-gate.mjs";
const STAGE = 1;
const excluded = new Set([...SKIP_DIRS, "test", "testing", "fixture", "fixtures", "mock", "mocks", "test-support", "e2e"]);
// Where the product declares its lookups. Their names are read, never listed here.
const REGISTRY = "src/lib/extension-capabilities-registry.ts";
const PORT = `${SDK}src/host-context.ts`;
const PORT_TYPE = "HostCapabilitiesPort";
const read = (root, file) => readFileSync(join(root, file), "utf8");

const designFixture = (file) => [...FIXTURE_PATHS].some((path) => file.startsWith(`${path}/`));

function product(file) {
  const parts = file.split("/");
  return !designFixture(file) && isProductFile(parts.pop()) && !parts.some((part) => excluded.has(part))
    && !DECLARATION_FILE_RE.test(file) && !FIXTURE_OR_TEST_HELPER_MODULE_RE.test(file);
}

// Core alone serves src/app: a route file there is product code whatever its folder is called (cinatra#5363).
export function coreProduct(file) {
  if (designFixture(file)) return false;
  const entry = appEntryReading(file);
  return entry ? entry === "read" : product(file);
}

function parse(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const error = source.parseDiagnostics[0];
  if (error) throw new Error(`${file}: ${ts.flattenDiagnosticMessageText(error.messageText, " ")}`);
  return source;
}

function unwrap(node) {
  while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node) || ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node))) node = node.expression;
  return node;
}

export function declarations(sources) {
  const constants = new Map();
  for (const [file, text] of sources) {
    for (const statement of parse(file, text).statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const decl of statement.declarationList.declarations) {
        const name = decl.name.getText();
        if (!name.includes("CAPABILIT") || name.endsWith("_VERSION")) continue;
        const value = unwrap(decl.initializer);
        // This array enumerates feature keys in a provider declaration.
        if (name === "LLM_CAPABILITIES" && value && ts.isArrayLiteralExpression(value)) continue;
        const invalid = () => { throw new Error(`${file}: cannot read capability declaration ${name}`); };
        const add = (key, literal) => {
          if (!literal || !ts.isStringLiteralLike(literal) || !literal.text.trim() || constants.has(key)) invalid();
          constants.set(key, literal.text);
        };
        if (!ts.isIdentifier(decl.name)) invalid();
        if (value && ts.isObjectLiteralExpression(value)) {
          for (const prop of value.properties) {
            if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) invalid();
            add(`${name}.${prop.name.text}`, unwrap(prop.initializer));
          }
        } else add(name, value);
      }
    }
  }
  if (!constants.size) throw new Error("No SDK capability ids found");
  return constants;
}

/** The names of the functions a source declares at its top level: function declarations, and constants that hold a function. */
function declaredFunctions(source, exportedOnly) {
  return source.statements
    .filter((node) => !exportedOnly || node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
    .flatMap((node) => {
      if (ts.isFunctionDeclaration(node)) return node.name ? [node.name.text] : [];
      if (!ts.isVariableStatement(node) || !(node.declarationList.flags & ts.NodeFlags.Const)) return [];
      return node.declarationList.declarations.filter(({ name, initializer }) => {
        const value = unwrap(initializer);
        return ts.isIdentifier(name) && value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value));
      }).map(({ name }) => name.text);
    });
}

/** The `resolve*` functions the registry exports and the `resolve*` members of the capability port. */
export function lookupNames(registry, port) {
  const type = parse(PORT, port).statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === PORT_TYPE);
  const members = type && ts.isTypeLiteralNode(type.type) ? [...type.type.members] : [];
  const own = declaredFunctions(parse(REGISTRY, registry), true).filter((name) => name.startsWith("resolve"));
  const ported = members.map((node) => node.name?.text).filter((name) => name?.startsWith("resolve"));
  if (!own.length) throw new Error(`No lookup function found in ${REGISTRY}`);
  if (!ported.length) throw new Error(`No lookup member found in ${PORT_TYPE} of ${PORT}`);
  return new Set([...own, ...ported]);
}

/** The ids a source looks up. A mention counts only as the first argument of a lookup, or as the argument
 *  that carries the id in a call of a recorded wrapper. `wrappers` maps its name to that argument, from 1. */
export function lookups(source, constants, names, wrappers = new Map(), used = new Set()) {
  const ids = new Set(constants.values());
  const imported = new Map();
  const namespaces = new Set();
  for (const statement of source.statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    else for (const spec of bindings.elements) imported.set(spec.name.text, (spec.propertyName ?? spec.name).text);
  }
  // The registry calls the lookup functions that it declares without an import.
  if (source.fileName === REGISTRY) for (const name of declaredFunctions(source, false)) imported.set(name, name);
  const member = (node) => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (!ts.isElementAccessExpression(node)) return undefined;
    const key = unwrap(node.argumentExpression);
    return ts.isStringLiteralLike(key) ? key.text : undefined;
  };
  // The imported name a node writes: a named import, or a member of a namespace import.
  const importedName = (node) => {
    if (ts.isIdentifier(node)) return imported.get(node.text);
    const name = member(node);
    const owner = name === undefined ? undefined : unwrap(node.expression);
    return owner && ts.isIdentifier(owner) && namespaces.has(owner.text) ? name : undefined;
  };
  const id = (argument) => {
    const node = unwrap(argument);
    if (!node) return undefined;
    if (ts.isStringLiteralLike(node)) return ids.has(node.text) ? node.text : undefined;
    const whole = constants.get(importedName(node));
    if (whole) return whole;
    const name = member(node);
    return name === undefined ? undefined : constants.get(`${importedName(unwrap(node.expression))}.${name}`);
  };
  const found = new Set();
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (names.has(ts.isIdentifier(callee) ? imported.get(callee.text) : member(callee))) found.add(id(node.arguments[0]));
      const argument = ts.isIdentifier(callee) ? wrappers.get(callee.text) : undefined;
      const passed = argument === undefined ? undefined : id(node.arguments[argument - 1]);
      if (passed) {
        found.add(passed);
        used.add(callee.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  found.delete(undefined);
  return found;
}

// One batch per pack. Git reports blob lengths in bytes.
function* packSources(root, name, sha) {
  const { dir, rel } = packCheckout(root, name, sha);
  const files = packFiles(dir, sha, rel).filter((f) => !f.link && product(f.rel));
  if (!files.length) return;
  const data = execFileSync("git", ["--no-replace-objects", "-C", dir, "cat-file", "--batch", "-z"], {
    input: files.map((f) => `${sha}:${f.rel}\0`).join(""), maxBuffer: 64 << 20,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_NO_LAZY_FETCH: "1" },
  });
  let offset = 0;
  for (const file of files) {
    const start = data.indexOf(10, offset) + 1;
    const header = /^\w+ blob (\d+)$/.exec(data.toString("utf8", offset, start - 1));
    if (!header) throw new Error(`Cannot read ${name} at ${sha}:${file.rel}`);
    offset = start + Number(header[1]) + 1;
    yield [`${rel}/${file.rel}`, data.toString("utf8", start, offset - 1)];
  }
}

/** The paths a source imports, in every form that writes the path as a text. */
function importedPaths(source) {
  const paths = [];
  const visit = (node) => {
    let path;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) path = node.moduleSpecifier;
    else if (ts.isExternalModuleReference(node)) path = node.expression;
    else if (ts.isImportTypeNode(node)) path = node.argument.literal;
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))) path = unwrap(node.arguments[0]);
    if (path && ts.isStringLiteralLike(path)) paths.push(path.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return paths;
}

/** The product files that import a file recorded as test-only, by that file. An import between two recorded files is left out. */
function testOnlyImports(root, files, testOnly) {
  const config = join(root, "tsconfig.json");
  const options = existsSync(config)
    ? ts.parseJsonConfigFileContent(ts.readConfigFile(config, ts.sys.readFile).config, ts.sys, root).options
    : { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, allowJs: true };
  const cache = ts.createModuleResolutionCache(root, (name) => name, options);
  const realRoot = ts.sys.realpath(root);
  const importers = new Map([...testOnly.keys()].map((file) => [file, new Set()]));
  for (const file of files) {
    if (testOnly.has(file)) continue;
    for (const path of importedPaths(parse(file, read(root, file)))) {
      const found = ts.resolveModuleName(path, join(root, file), options, ts.sys, cache).resolvedModule?.resolvedFileName;
      if (found) importers.get(relative(realRoot, ts.sys.realpath(found)).split(sep).join("/"))?.add(file);
    }
  }
  return importers;
}

function scan(root, { wrappers, testOnly }) {
  // Without the repository root the walk keeps core's generated folders: they are product code.
  const walked = PRODUCT_ROOTS.flatMap((dir) => walkProductFiles(join(root, dir))).map((path) => relative(root, path).split(sep).join("/"));
  const files = [...new Set([...walked, ...routeEntryFiles(root)])].filter(coreProduct);
  const constants = declarations(files.filter((file) => file.startsWith(SDK + "src/")).map((file) => [file, read(root, file)]));
  const ids = new Set(constants.values());
  const names = lookupNames(read(root, REGISTRY), read(root, PORT));
  const used = new Set();
  const called = new Set();
  const collect = (file, text) => {
    for (const id of lookups(parse(file, text), constants, names, wrappers, called)) used.add(id);
  };
  for (const file of files) if (!file.startsWith(SDK) && !testOnly.has(file)) collect(file, read(root, file));
  const problems = [];
  for (const [file, importers] of testOnlyImports(root, files, testOnly)) {
    const allowed = testOnly.get(file);
    if (!files.includes(file)) problems.push(`Remove ${file} from testOnly in ${LIST} (no such product file)`);
    for (const importer of importers) if (!allowed.has(importer)) problems.push(`${file} is recorded as test-only and ${importer} imports it`);
    for (const importer of allowed) if (!importers.has(importer)) problems.push(`Remove ${importer} from testOnly in ${LIST} (it does not import ${file})`);
  }
  const required = new Set(JSON.parse(read(root, "cinatra-required-extensions.lock.json")).packages.map((p) => p.packageName));
  const notRead = [];
  for (const { name, sha } of pinnedPacks(root)) {
    if (!required.has(name) && !existsSync(join(root, "extensions", name.slice(1)))) {
      notRead.push(name);
      continue;
    }
    for (const [file, text] of packSources(root, name, sha)) collect(file, text);
  }
  return { ids, used, called, notRead, problems };
}

function recorded(text, base = false) {
  const { stage, entries, wrappers, testOnly = [] } = JSON.parse(text);
  if (base && Number.isSafeInteger(stage) && stage >= 0 && stage < STAGE) return { stage };
  if (stage !== STAGE || !Array.isArray(entries)) throw new Error(`${LIST} needs stage ${STAGE} and entries`);
  const ids = new Set();
  for (const { id, issue, reason } of entries) {
    if (typeof id !== "string" || !id.trim() || ids.has(id)) throw new Error(`Invalid or duplicate id: ${id}`);
    if (typeof issue !== "string" || !/^cinatra#\d+$/.test(issue)) throw new Error(`${id} needs an issue (cinatra#<digits>)`);
    if (!base && (typeof reason !== "string" || !reason.trim())) throw new Error(`${id} needs a reason`);
    ids.add(id);
  }
  if (!Array.isArray(wrappers)) throw new Error(`${LIST} needs wrappers`);
  const byName = new Map();
  for (const { name, argument, reason } of wrappers) {
    if (typeof name !== "string" || !name.trim() || byName.has(name)) throw new Error(`Invalid or duplicate wrapper: ${name}`);
    if (!Number.isSafeInteger(argument) || argument < 1) throw new Error(`Wrapper ${name} needs the argument that carries the id`);
    if (!base && (typeof reason !== "string" || !reason.trim())) throw new Error(`Wrapper ${name} needs a reason`);
    byName.set(name, argument);
  }
  const files = new Map();
  for (const { file, importedBy = [], reason } of base ? [] : testOnly) {
    if (typeof file !== "string" || !file.trim() || files.has(file)) throw new Error(`Invalid or duplicate test-only file: ${file}`);
    if (typeof reason !== "string" || !reason.trim()) throw new Error(`Test-only file ${file} needs a reason`);
    files.set(file, new Set(importedBy));
  }
  return { stage, ids, wrappers: byName, testOnly: files };
}

/** The files of core that the list records as test-only, for every check that reads core's product files. */
export const testOnlyFiles = (root) => new Set(recorded(read(root, LIST)).testOnly.keys());

export function runCheck({ repoRoot = ROOT, env = process.env } = {}) {
  const lines = [];
  try {
    const head = recorded(read(repoRoot, LIST));
    const guard = compareFloorWithBase({
      gate: "capability-lookup", envVar: "CAPABILITY_LOOKUP_BASE", repoRoot, env,
      floorPath: LIST, headFloor: head, parse: (text) => recorded(text, true),
      grown: (base) => base.stage !== STAGE ? [] : [
        ...[...head.ids].filter((id) => !base.ids.has(id)),
        ...[...head.wrappers].filter(([name, at]) => base.wrappers.get(name) !== at).map(([name, at]) => `wrapper ${name} argument ${at}`),
      ],
    });
    const first = guard.status === "unreadable" && guard.ref &&
      [GATE, LIST].every((file) => readBaseFloor(repoRoot, guard.ref, file, "object").absent === true);
    lines.push(...(first ? ["Introducing the capability lookup gate and list"] : guard.lines));

    const { ids, used, called, notRead, problems } = scan(repoRoot, head);
    if (notRead.length) lines.push(`Lookup coverage incomplete. Development packs not read: ${notRead.join(", ")}`);
    for (const id of head.ids) {
      if (!ids.has(id) || used.has(id)) problems.push(`Remove ${id} from ${LIST} (${ids.has(id) ? "lookup found" : "absent from SDK"})`);
    }
    if (!notRead.length) {
      for (const id of ids) if (!used.has(id) && !head.ids.has(id)) problems.push(`No lookup for ${id}`);
      for (const name of head.wrappers.keys()) if (!called.has(name)) problems.push(`Remove wrapper ${name} from ${LIST} (no call carries an id)`);
    }
    lines.push(...problems, `${ids.size} SDK ids, ${used.size} with lookups, ${head.ids.size} recorded`);
    return { ok: Boolean(first || guard.ok) && !problems.length, lines, notRead };
  } catch (error) {
    return { ok: false, lines: [...lines, error.message] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ok, lines } = runCheck();
  for (const line of lines) (ok ? console.log : console.error)(line.startsWith("[") ? line : `[capability-lookup] ${line}`);
  process.exitCode = ok ? 0 : 1;
}
