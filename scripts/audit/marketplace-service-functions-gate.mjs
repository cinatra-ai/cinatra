#!/usr/bin/env node
/**
 * Core talks to the marketplace only through a recorded list of service
 * functions (cinatra#7998). What it reads, what it does not read and what to do
 * when it fails: scripts/audit/marketplace-service-functions-gate.md.
 *
 * It runs in the root vitest suite through its test of record
 * (scripts/audit/__tests__/marketplace-service-functions-gate.test.mjs) and on
 * its own: `node scripts/audit/marketplace-service-functions-gate.mjs`
 * (`--census` prints what it finds).
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { appDirWalk, appEntryReading } from "./lib/app-entry-file.mjs";
import { compareFloorWithBase, isPermitReason, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "marketplace-service-functions";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GATE_REL = "scripts/audit/marketplace-service-functions-gate.mjs";
export const RECORDED_REL = "scripts/audit/marketplace-service-functions-gate.recorded.json";
export const BASE_VAR = "MARKETPLACE_SERVICE_FUNCTIONS_BASE";
/** The one package through which core talks to the marketplace. */
export const CLIENT_DIR = "packages/marketplace-mcp-client";
/** The function of that package that sends a call; its first argument names the service. */
export const SENDER = "callMarketplaceTool";
/** The client's stand-in for tests: it sends nothing, and its input is the answers it gives, so its fields are not listed. */
export const STAND_IN = "createMockMarketplaceMcpClient";
const TAG = `[${GATE}]`;
const WHAT_TO_DO =
  "Prices, products and the approval of an extension belong on the marketplace; core submits an extension and shows the state, the date and a link. " +
  "See scripts/audit/marketplace-service-functions-gate.md";

const CODE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_DIRS = ["__tests__", "__fixtures__", "__mocks__", "__stubs__", "test", "tests"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", ...TEST_DIRS]);
const TEST_FILE_RE = /\.(?:test|spec|stories)\.[mc]?[tj]sx?$|\.d\.[mc]?ts$/;

class ScannerError extends Error {}
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sorted = (it) => [...new Set(it)].sort();

// ---------------------------------------------------------------------------
// FILES

function walk(root, rel, out, entriesOnly = false) {
  for (const name of readdirSync(join(root, rel)).sort()) {
    const child = `${rel}/${name}`;
    if (statSync(join(root, child)).isDirectory()) {
      const how = appDirWalk(child, entriesOnly || SKIP_DIRS.has(name));
      if (how !== "skip") walk(root, child, out, how === "entries-only");
    } else if (CODE_RE.test(name) && !TEST_FILE_RE.test(name) && (!entriesOnly || appEntryReading(child) === "read")) out.push(child);
  }
  return out;
}

/** Core's own code: `src/` and every `packages/<name>/src/`, without tests. */
export function coreFiles(root) {
  const out = walk(root, "src", []);
  for (const name of readdirSync(join(root, "packages")).sort()) {
    if (existsSync(join(root, "packages", name, "src"))) walk(root, `packages/${name}/src`, out);
  }
  return out;
}

const scriptKind = (rel) => (/\.tsx$/.test(rel) ? ts.ScriptKind.TSX : /\.(?:jsx|[mc]?js)$/.test(rel) ? ts.ScriptKind.JSX : ts.ScriptKind.TS);
function each(node, fn) {
  ts.forEachChild(node, (n) => {
    fn(n);
    each(n, fn);
  });
}
const within = (inner, outer) => inner.pos >= outer.pos && inner.end <= outer.end;

/** A function, an alias of one, or a call that is given one (`memo(...)`, `cache(...)`, `lazy(...)`). */
function isCallable(e) {
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e))) e = e.expression;
  if (!e) return false;
  if (ts.isCallExpression(e)) return e.arguments.some(isCallable);
  return ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isIdentifier(e) || ts.isPropertyAccessExpression(e);
}

/** The names a top-level statement declares: `[{ name, node, callable, exported }]`. */
function declarationsOf(st) {
  const has = (kind) => ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === kind);
  const exported = (name) => (!has(ts.SyntaxKind.ExportKeyword) ? null : has(ts.SyntaxKind.DefaultKeyword) ? "default" : name);
  if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) {
    const name = st.name?.text ?? "default";
    return [{ name, node: st, callable: true, exported: exported(name) }];
  }
  if (ts.isExportAssignment(st)) return [{ name: "default", node: st, callable: isCallable(st.expression), exported: "default" }];
  if (!ts.isVariableStatement(st)) return [];
  return st.declarationList.declarations
    .filter((d) => ts.isIdentifier(d.name))
    .map((d) => ({ name: d.name.text, node: d, callable: isCallable(d.initializer), exported: exported(d.name.text) }));
}

// ---------------------------------------------------------------------------
// THE CLIENT PACKAGE: what it offers, and which service each function calls

/** Is it declared in TypeScript's own files (a member of `Date` or `string`)? */
const isBuiltIn = (d) => dirname(d.getSourceFile().fileName) === libDir;

/** Does a type extend one that TypeScript cannot find? Its fields are then unknown. */
const extendsUnknown = (checker, type) =>
  (type.symbol?.declarations ?? []).some((d) => (d.heritageClauses ?? []).some((h) => h.types.some((t) => checker.getTypeAtLocation(t).flags & ts.TypeFlags.Any))) ||
  (type.isClassOrInterface() && checker.getBaseTypes(type).some((t) => extendsUnknown(checker, t)));

/** The input fields a type takes, as paths; `*` marks a place that takes any field. */
function inputFields(checker, type, path, out, seen = []) {
  const under = (name) => (path ? `${path}.${name}` : name);
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) {
    out.add(under("*"));
  } else if (type.isUnion()) {
    for (const t of type.types) if (!(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))) inputFields(checker, t, path, out, seen);
  } else if (checker.isArrayType(type) || checker.isTupleType(type)) {
    for (const t of checker.getTypeArguments(type)) inputFields(checker, t, path, out, seen);
  } else if (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection) && !type.getCallSignatures().length && !seen.includes(type)) {
    if (checker.getIndexInfosOfType(type).length || extendsUnknown(checker, type)) out.add(under("*"));
    for (const p of checker.getPropertiesOfType(type)) {
      // A field of a mapped type (`Record<"price", number>`) has no declaration of its own.
      if (p.declarations?.length && p.declarations.every(isBuiltIn)) continue;
      out.add(under(p.name));
      inputFields(checker, checker.getTypeOfSymbol(p), under(p.name), out, [...seen, type]);
    }
  }
}

const holdsFunction = (n) => ts.isMethodDeclaration(n) || ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer);

/** The function a call stands in: the member of an object literal, else the top-level declaration. */
function callerName(node) {
  let top = node;
  for (let n = node; !ts.isSourceFile(n); n = n.parent) {
    if ((ts.isPropertyAssignment(n) || ts.isMethodDeclaration(n)) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) && holdsFunction(n)) return n.name.text;
    top = n;
  }
  return declarationsOf(top).find((d) => within(node, d.node))?.name ?? "(module)";
}

/** TypeScript's own files with the built-in types, each parsed once for every program of this process. */
const libDir = dirname(ts.getDefaultLibFilePath({}));
const libFiles = new Map();
function libFile(name) {
  if (dirname(name) !== libDir) return undefined;
  if (!libFiles.has(name)) libFiles.set(name, ts.createSourceFile(name, ts.sys.readFile(name) ?? "", ts.ScriptTarget.ES2022, true));
  return libFiles.get(name);
}

/**
 * What the client package offers as a value, `Map name -> Set of input fields`: each export of each entry of its
 * package.json, and each function that an export holds or returns (the members of the client). And the services
 * it calls: `[{ name, service, at }]`, `service` null when the call does not write its name out.
 */
export function readClient(root) {
  const manifestRel = `${CLIENT_DIR}/package.json`;
  if (!existsSync(join(root, manifestRel))) throw new ScannerError(`${manifestRel} is not there (the check's scope names it)`);
  const targets = Object.values(JSON.parse(readFileSync(join(root, manifestRel), "utf8")).exports ?? {});
  if (!targets.length || targets.some((t) => typeof t !== "string")) throw new ScannerError(`${manifestRel}: every entry of "exports" has to be one path`);
  const entries = targets.map((t) => join(root, CLIENT_DIR, t));
  const files = walk(root, `${CLIENT_DIR}/src`, []).map((f) => join(root, f));
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowJs: true, // the walk reads JavaScript files too
    jsx: ts.JsxEmit.Preserve,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile } = host;
  host.getSourceFile = (name, ...rest) => libFile(name) ?? getSourceFile(name, ...rest);
  const program = ts.createProgram([...new Set([...entries, ...files])], options, host);
  const checker = program.getTypeChecker();

  // An optional member (`setPrice?(...)`) and a client that may be missing or comes later (`Promise<Client | null>`).
  const there = (type) => checker.getNonNullableType(checker.getAwaitedType(type) ?? type);

  const offered = new Map();
  const offer = (name, type) => {
    const input = offered.get(name) ?? new Set();
    for (const p of name === STAND_IN ? [] : type.getCallSignatures().flatMap((s) => s.getParameters())) {
      const fields = new Set();
      inputFields(checker, checker.getTypeOfSymbol(p), "", fields);
      for (const f of fields.size ? fields : [p.name]) input.add(f === "*" ? `${p.name}.*` : f);
    }
    offered.set(name, input);
  };
  for (const entry of entries) {
    const sf = program.getSourceFile(entry);
    const offered = sf && checker.getSymbolAtLocation(sf);
    if (!offered) throw new ScannerError(`${relative(root, entry)} offers nothing (an entry of ${manifestRel})`);
    for (const symbol of checker.getExportsOfModule(offered)) {
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      if (!(target.flags & ts.SymbolFlags.Value)) continue;
      const type = there(checker.getTypeOfSymbol(target));
      offer(symbol.name, type);
      for (const holder of [type, ...[...type.getCallSignatures(), ...type.getConstructSignatures()].map((s) => there(s.getReturnType()))]) {
        for (const p of (holder.isUnion() ? holder.types : [holder]).flatMap((t) => checker.getPropertiesOfType(t))) {
          const t = there(checker.getTypeOfSymbol(p));
          if (!(p.declarations ?? []).every(isBuiltIn) && t.getCallSignatures().length) offer(p.name, t);
        }
      }
    }
  }

  const services = [];
  let sends = 0;
  for (const file of files) {
    const sf = program.getSourceFile(file);
    const add = (n, type) =>
      services.push({ name: callerName(n), service: type?.isStringLiteral() ? type.value : null, at: `${relative(root, file)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}` });
    for (const m of memberReads(sf)) {
      if (m.name !== "callTool") continue;
      if (callerName(m.node) === SENDER) sends += 1;
      else add(m.node);
    }
    each(sf, (n) => {
      if (!ts.isIdentifier(n) || n.text !== SENDER) return;
      const { parent } = n;
      if (ts.isCallExpression(parent) && parent.expression === n) add(parent, parent.arguments[0] && checker.getTypeAtLocation(parent.arguments[0]));
      // The sender as a value, or under another name: the service it is called with cannot be read.
      else if (!((ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent)) && parent.name === n) && !ts.isTypeQueryNode(parent) && !((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && !parent.propertyName)) add(n);
    });
  }
  if (!sends || !services.length) throw new ScannerError(`${CLIENT_DIR} has no function ${SENDER} that sends a call, so no service can be read`);
  return { offered, services };
}

// ---------------------------------------------------------------------------
// THE USERS: which file of core uses a function, directly or through an import

/** Core's files with their imports, resolved by TypeScript with the repository's own tsconfig.json. */
function readCore(root) {
  const real = realpathSync(root);
  const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
  if (config.error) throw new ScannerError(`tsconfig.json cannot be read: ${ts.flattenDiagnosticMessageText(config.error.messageText, " ")}`);
  const { options } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root);
  options.pathsBasePath = root; // `paths` start at the tsconfig.json, not at the folder the check is started in
  const cache = ts.createModuleResolutionCache(root, (f) => f, options);
  const resolve = (specifier, rel) => {
    const file = ts.resolveModuleName(specifier, join(root, rel), options, ts.sys, cache).resolvedModule?.resolvedFileName;
    if (!file) return null;
    const at = relative(real, realpathSync(file)).split(sep).join("/");
    return at.startsWith("..") || at.includes("node_modules/") ? null : at;
  };
  const files = new Map();
  const importers = new Map();
  for (const rel of coreFiles(root)) {
    if (rel.startsWith(`${CLIENT_DIR}/`)) continue;
    const text = readFileSync(join(root, rel), "utf8");
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel));
    const imports = [];
    each(sf, (n) => {
      const call = ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"));
      const from = ts.isImportDeclaration(n) || ts.isExportDeclaration(n) ? n.moduleSpecifier : call ? n.arguments[0] : null;
      const target = from && ts.isStringLiteralLike(from) ? resolve(from.text, rel) : null;
      if (!target) return;
      imports.push({ node: n, target });
      if (!importers.has(target)) importers.set(target, new Set());
      importers.get(target).add(rel);
    });
    files.set(rel, { rel, text, sf, imports });
  }
  const program = programOf(root, files, resolve);
  return { files, importers, program, checker: program.getTypeChecker() };
}

/** TypeScript's own reading of names and types over core and the client package; every other package is left out. */
function programOf(root, files, resolve) {
  const options = { target: ts.ScriptTarget.ES2022, lib: ["lib.es2022.d.ts"], strict: true, allowJs: true, jsx: ts.JsxEmit.Preserve, noEmit: true, types: [] };
  const own = (rel) => /^(?:src|packages)\//.test(rel) && CODE_RE.test(rel);
  const read = (name) => ts.sys.readFile(own(name) ? join(root, name) : name);
  const host = {
    getSourceFile: (name) => {
      const known = files.get(name)?.sf ?? libFile(name);
      const text = known ? undefined : read(name);
      return known ?? (text === undefined ? undefined : ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true));
    },
    getDefaultLibFileName: () => ts.getDefaultLibFilePath(options),
    getDefaultLibLocation: () => libDir,
    writeFile: () => {},
    getCurrentDirectory: () => "",
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => files.has(name) || ts.sys.fileExists(own(name) ? join(root, name) : name),
    readFile: read,
    resolveModuleNameLiterals: (literals, from) =>
      literals.map((l) => {
        const target = resolve(l.text, from);
        return { resolvedModule: target && own(target) ? { resolvedFileName: target, extension: /(?:\.d)?\.\w+$/.exec(target)[0], isExternalLibraryImport: false } : undefined };
      }),
  };
  return ts.createProgram([...files.keys()], options, host);
}

/** What an identifier of a file means there: its declarations in that file (an import is its own declaration). */
const declarationsAt = (checker) => (id) => {
  const parent = id.parent;
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === id) return checker.getShorthandAssignmentValueSymbol(parent)?.declarations ?? [];
  if (ts.isExportSpecifier(parent)) return checker.getExportSpecifierLocalTargetSymbol(parent)?.declarations ?? [];
  return checker.getSymbolAtLocation(id)?.declarations ?? [];
};

/** Does the identifier stand in a type (`typeof x`, `Pick<...>`)? A type calls nothing. */
function inType(node) {
  for (let p = node.parent; p; p = p.parent) if (ts.isTypeNode(p) && !ts.isExpressionWithTypeArguments(p)) return true;
  return false;
}

/** The members read of an object: `x.name`, `x["name"]`, `const { name } = x`: `[{ name, node, of }]`, `of` the place whose type has them. */
function memberReads(sf) {
  const out = [];
  each(sf, (n) => {
    if (ts.isPropertyAccessExpression(n)) out.push({ name: n.name.text, node: n, of: n.expression });
    else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) out.push({ name: n.argumentExpression.text, node: n, of: n.expression });
    else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const key = n.propertyName ?? n.name;
      if (ts.isIdentifier(key) || ts.isStringLiteral(key)) out.push({ name: key.text, node: n, of: n.parent });
    }
  });
  return out;
}

const resolved = (checker, symbol) => (symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);

const typeRead = (checker, m) => checker.getNonNullableType(checker.getTypeAtLocation(m.of));
/** The declarations of the member a read means, by the type of the object it is read of. */
const memberDeclarations = (checker, m) => resolved(checker, checker.getPropertyOfType(typeRead(checker, m), m.name))?.declarations ?? [];

/**
 * Is it a member of the marketplace client? Its declaration stands in the client package, or it stands in a type of
 * core's own that the client fits (`interface Approver { approve(input: ...): ... }`, given the client by its caller).
 */
function clientMembers({ program, checker }, leaving) {
  const inClient = (sf) => sf.fileName.startsWith(`${CLIENT_DIR}/`);
  const clients = program
    .getSourceFiles()
    .filter(inClient)
    .flatMap((sf) => sf.statements.filter((st) => ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isClassDeclaration(st)))
    .map((st) => checker.getTypeAtLocation(st))
    .filter((type) => [...leaving].some((name) => checker.getPropertyOfType(type, name)));
  return (m) => {
    const declarations = memberDeclarations(checker, m);
    if (declarations.some((d) => inClient(d.getSourceFile()))) return true;
    return declarations.length > 0 && clients.some((client) => checker.getPropertyOfType(client, m.name) && checker.isTypeAssignableTo(client, typeRead(checker, m)));
  };
}

/** An expression without the brackets, `await` and casts around it. */
const isWrap = (n) => ts.isParenthesizedExpression(n) || ts.isAwaitExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n);
function bare(e) {
  while (e && isWrap(e)) e = e.expression;
  return e;
}

/**
 * The members read of a module that `node` loads (`require("./x")`, `import("./x")`): of the call itself, or of the
 * variable that holds it, whatever type a cast or the variable gives it.
 */
function loadedReads(file, node, declares) {
  let loaded = node;
  while (isWrap(loaded.parent)) loaded = loaded.parent;
  const { parent } = loaded;
  const assigned = ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(parent.left);
  const holders = assigned ? declares(parent.left) : ts.isVariableDeclaration(parent) ? [parent] : [];
  return memberReads(file.sf).filter((m) => {
    const of = bare(ts.isObjectBindingPattern(m.of) ? m.of.parent.initializer : m.of);
    return of === node || (of && ts.isIdentifier(of) && declares(of).some((d) => holders.includes(d)));
  });
}

/** The uses in `file` of the exports `wanted` of the module `target`, and the names it only passes on. */
function importUses({ program, checker }, file, target, wanted) {
  const uses = [];
  const passed = [];
  const declares = declarationsAt(checker);
  const bound = (decl, name) => {
    each(file.sf, (n) => {
      if (ts.isIdentifier(n) && n !== decl.name && !ts.isImportSpecifier(n.parent) && !inType(n) && declares(n).includes(decl)) uses.push({ name, node: n });
    });
  };
  // A member of the module itself: `actions.x` of `import * as actions`, `(await import(...)).x`, `import(...).then((m) => m.x)`.
  const members = () => {
    const ofTarget = checker.getSymbolAtLocation(program.getSourceFile(target));
    for (const m of memberReads(file.sf)) {
      if (!wanted.has(m.name)) continue;
      const exported = resolved(checker, ofTarget && checker.tryGetMemberInModuleExports(m.name, ofTarget));
      const means = memberDeclarations(checker, m);
      if (exported?.declarations?.some((d) => means.includes(d))) uses.push(m);
    }
  };
  const named = (elements, fn) => {
    for (const s of elements) if (!s.isTypeOnly && wanted.has((s.propertyName ?? s.name).text)) fn(s, (s.propertyName ?? s.name).text);
  };
  for (const { node, target: at } of file.imports) {
    if (at !== target) continue;
    if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) continue;
      if (!node.exportClause) passed.push(...[...wanted].filter((name) => name !== "default").map((name) => ({ name, as: name })));
      else if (ts.isNamedExports(node.exportClause)) named(node.exportClause.elements, (s, name) => passed.push({ name, as: s.name.text }));
      else uses.push(...[...wanted].map((name) => ({ name, node })));
    } else if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (!clause || clause.isTypeOnly) continue;
      if (clause.name && wanted.has("default")) bound(clause, "default");
      const names = clause.namedBindings;
      if (names && ts.isNamedImports(names)) named(names.elements, bound);
      else if (names) members();
    } else {
      members();
      uses.push(...loadedReads(file, node, declares).filter((m) => wanted.has(m.name)));
      // `lazy(() => import(...))` takes the default export.
      if (wanted.has("default") && (ts.isArrowFunction(node.parent) || ts.isReturnStatement(node.parent))) uses.push({ name: "default", node });
    }
  }
  return { uses, passed };
}

/** The exports of `file` that are functions or components and hold one of `nodes`, also through other declarations of the file. */
function exportsHolding(checker, file, nodes) {
  const declares = declarationsAt(checker);
  const all = file.sf.statements.flatMap(declarationsOf);
  const held = new Set(all.filter((d) => nodes.some((n) => within(n, d.node))));
  for (let before = -1; before !== held.size; ) {
    before = held.size;
    const callable = [...held].filter((h) => h.callable).map((h) => h.node);
    for (const d of all) {
      if (held.has(d)) continue;
      each(d.node, (n) => {
        if (ts.isIdentifier(n) && !inType(n) && declares(n).some((x) => callable.includes(x))) held.add(d);
      });
    }
  }
  const out = new Set();
  for (const d of held) if (d.callable && d.exported) out.add(d.exported);
  for (const st of file.sf.statements) {
    if (!ts.isExportDeclaration(st) || st.moduleSpecifier || st.isTypeOnly || !st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
    for (const s of st.exportClause.elements) if ([...held].some((h) => h.callable && h.name === (s.propertyName ?? s.name).text)) out.add(s.name.text);
  }
  return out;
}

/**
 * The places of core that use a function of `leaving` (a member of the client), and those that use one of the
 * exports `address`. A function or component that uses one of `leaving` is followed to the files that import
 * it; a value that is no function (a list, a registry) ends the way.
 */
export function readPlaces(root, leaving, address) {
  const core = readCore(root);
  const { files, importers, checker } = core;
  const isClientMember = clientMembers(core, leaving);
  const places = new Set();
  const reached = new Set();
  const queue = [];
  const reach = (module, name) => {
    const key = `${module}#${name}`;
    if (!reached.has(key)) queue.push([module, name]);
    reached.add(key);
  };
  for (const file of files.values()) {
    if (![...leaving].some((name) => file.text.includes(name))) continue;
    const uses = memberReads(file.sf).filter((m) => leaving.has(m.name) && isClientMember(m));
    for (const m of uses) places.add(`${file.rel} :: ${m.name}`);
    if (uses.length) for (const name of exportsHolding(checker, file, uses.map((m) => m.node))) reach(file.rel, name);
  }
  while (queue.length) {
    const [module, name] = queue.pop();
    for (const rel of importers.get(module) ?? []) {
      const file = files.get(rel);
      const { uses, passed } = importUses(core, file, module, new Set([name]));
      for (const p of passed) reach(rel, p.as);
      if (!uses.length) continue;
      places.add(`${rel} :: ${module}#${name}`);
      for (const next of exportsHolding(checker, file, uses.map((u) => u.node))) reach(rel, next);
    }
  }
  const addressUses = new Set();
  for (const [module, by] of importers) {
    if (!module.startsWith(`${CLIENT_DIR}/`)) continue;
    for (const rel of by) {
      const { uses, passed } = importUses(core, files.get(rel), module, address);
      for (const u of [...uses, ...passed]) addressUses.add(`${rel} :: ${u.name}`);
    }
  }
  return { places: sorted(places), addressUses: sorted(addressUses), filesRead: files.size };
}

// ---------------------------------------------------------------------------
// THE RECORD

/** What is wrong with the shape of the record (one line each). */
export function dataProblems(r) {
  if (!isPlainObject(r)) return ["the record is not an object"];
  const missing = ["functions", "leaving", "places"].filter((list) => !Array.isArray(r[list]) || !r[list].every(isPlainObject));
  if (missing.length) return missing.map((list) => `${list} is not a list of entries`);
  const out = [];
  const names = new Set();
  const strings = (v) => Array.isArray(v) && v.every((s) => typeof s === "string" && s);
  for (const e of [...r.functions, ...r.leaving]) {
    if (typeof e.name !== "string" || !strings(e.input)) out.push(`an entry needs its name and its input fields: ${JSON.stringify(e)}`);
    if (names.has(e.name)) out.push(`${e.name} is recorded twice`);
    names.add(e.name);
  }
  for (const e of r.functions) {
    if (!isPermitReason(e.reason)) out.push(`functions ${e.name}: the reason has to say in a sentence what core needs it for`);
    if (e.onlyIn !== undefined && !strings(e.onlyIn)) out.push(`functions ${e.name}: onlyIn has to be a list of files`);
  }
  for (const e of r.places) if (typeof e.file !== "string" || typeof e.uses !== "string") out.push(`a place needs its file and what it uses: ${JSON.stringify(e)}`);
  for (const e of [...r.leaving, ...r.places]) if (!/^cinatra#\d+$/.test(e.issue ?? "")) out.push(`${e.name ?? placeKey(e)}: the issue that removes it is missing`);
  return out;
}

const placeKey = (e) => `${e.file} :: ${e.uses}`;
const onlyInKeys = (functions) => functions.flatMap((e) => (e.onlyIn ?? []).map((file) => `${file} :: ${e.name}`));

/** The growth against the base's copy: what has to leave can only get less. */
export function recordedGrowth(base, head) {
  const out = [];
  const leaving = new Map((base.leaving ?? []).map((e) => [e.name, e]));
  const functions = new Map((base.functions ?? []).map((e) => [e.name, e]));
  for (const e of head.leaving) {
    const was = leaving.get(e.name);
    if (!was) {
      out.push(`leaving ${e.name} (new)`);
      continue;
    }
    if (e.service !== was.service) out.push(`leaving ${e.name} calls ${e.service} (was ${was.service})`);
    for (const f of e.input) if (!was.input.includes(f)) out.push(`leaving ${e.name} takes ${f} (new)`);
  }
  const leavingServices = new Set([...leaving.values()].map((e) => e.service).filter(Boolean));
  for (const e of head.functions) {
    if (leavingServices.has(e.service) && functions.get(e.name)?.service !== e.service) out.push(`functions ${e.name} calls ${e.service} (a service that has to leave)`);
    if (leaving.has(e.name)) out.push(`functions ${e.name} (moved from what has to leave)`);
    const was = functions.get(e.name)?.onlyIn;
    if (was && !e.onlyIn) out.push(`functions ${e.name} (its list of files is gone)`);
    else if (was) for (const f of e.onlyIn) if (!was.includes(f)) out.push(`functions ${e.name} in ${f} (new)`);
  }
  const places = new Set((base.places ?? []).map(placeKey));
  for (const e of head.places) if (!places.has(placeKey(e))) out.push(`places ${placeKey(e)} (new)`);
  return out.sort();
}

// ---------------------------------------------------------------------------
// THE CHECK

/** Run the check. Returns `{ ok, lines, counts }`; a failure line starts with the tag and `FAIL`. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  const fail = (title, items, mark = "+") => {
    if (items.length) lines.push(`${TAG} FAIL — ${title}:`, ...items.map((i) => `  ${mark} ${i}`));
  };
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} cannot be read: ${e?.message ?? e}`], counts: null };
  }
  const shape = dataProblems(recorded);
  if (shape.length) {
    fail(`${RECORDED_REL} is not well formed`, shape, "!");
    return { ok: false, lines, counts: null };
  }

  const guard = compareFloorWithBase({
    gate: GATE,
    envVar: BASE_VAR,
    floorPath: RECORDED_REL,
    headFloor: recorded,
    parse: (text) => JSON.parse(text),
    grown: recordedGrowth,
    repoRoot,
    env,
  });
  const notOnBase = (path) => {
    const r = readFileAtBase(repoRoot, guard.ref, path);
    return !r.ok && r.reason.includes("is not on the base");
  };
  const introduces = !guard.ok && guard.status === "unreadable" && Boolean(guard.ref) && notOnBase(GATE_REL) && notOnBase(RECORDED_REL);
  if (introduces) lines.push(`${TAG} floor base guard: the base "${guard.ref}" does not hold this check yet, so the record is not compared.`);
  else lines.push(...guard.lines);

  let client;
  let core;
  try {
    client = readClient(repoRoot);
    core = readPlaces(repoRoot, new Set(recorded.leaving.map((e) => e.name)), new Set(recorded.functions.filter((e) => e.onlyIn).map((e) => e.name)));
  } catch (e) {
    return { ok: false, lines: [...lines, `${TAG} FAIL — scanner error (never a pass): ${e?.message ?? e}`], counts: null };
  }

  const entries = new Map([...recorded.functions, ...recorded.leaving].map((e) => [e.name, e]));
  const added = [];
  const gone = [];
  for (const [name, input] of client.offered) {
    const entry = entries.get(name);
    if (!entry) added.push(`${name}(${sorted(input).join(", ")})`);
    else {
      for (const f of input) if (!entry.input.includes(f)) added.push(`${name} takes the new field ${f}`);
      for (const f of entry.input) if (!input.has(f)) gone.push(`${name} takes no field ${f}`);
    }
  }
  for (const s of client.services) if (s.service !== null && entries.get(s.name)?.service !== s.service) added.push(`${s.name} calls the service ${s.service} (${s.at})`);
  for (const [name, e] of entries) {
    if (!client.offered.has(name)) gone.push(name);
    else if (e.service && !client.services.some((s) => s.name === name && s.service === e.service)) gone.push(`${name} does not call ${e.service}`);
  }

  const compare = (found, listed, title) => {
    fail(title, found.filter((k) => !listed.includes(k)));
    gone.push(...listed.filter((k) => !found.includes(k)));
  };
  fail(`the marketplace client offers something that is not on the list (${RECORDED_REL}). ${WHAT_TO_DO}`, sorted(added));
  fail(
    `a call of the marketplace does not say which service it calls (call ${SENDER} with the name of the service written out)`,
    client.services.filter((s) => s.service === null).map((s) => `${s.at} ${s.name}`),
  );
  compare(core.places, recorded.places.map(placeKey), `core uses a marketplace function that has to leave, in a place that is not recorded. ${WHAT_TO_DO}`);
  compare(core.addressUses, onlyInKeys(recorded.functions), "core uses the address of the marketplace in a file that is not recorded for it (call a function of the client instead)");
  fail(`a recorded entry is gone (remove it from ${RECORDED_REL})`, sorted(gone), "-");

  const ok = (guard.ok || introduces) && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const counts = { offered: client.offered.size, services: client.services.length, filesRead: core.filesRead, places: core.places.length };
  lines.push(
    `${TAG} ${ok ? "OK" : "FAILED"} — the client offers ${counts.offered}, calls of a service ${counts.services}; ` +
      `files of core read ${counts.filesRead}, places that have to leave ${counts.places}.`,
  );
  return { ok, lines, counts };
}

/** What the check finds, for the record (`--census`). */
export function census(repoRoot = REPO_ROOT) {
  const { offered, services } = readClient(repoRoot);
  const recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
  const functions = [...offered].map(([name, input]) => ({ name, service: services.find((s) => s.name === name)?.service ?? undefined, input: sorted(input) }));
  const names = (list) => new Set(list.map((e) => e.name));
  return { functions, ...readPlaces(repoRoot, names(recorded.leaving), names(recorded.functions.filter((e) => e.onlyIn))) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--census")) {
    console.log(JSON.stringify(census(), null, 2));
  } else {
    const r = runCheck();
    for (const l of r.lines) (r.ok ? console.log : console.error)(l);
    process.exit(r.ok ? 0 : 1);
  }
}
