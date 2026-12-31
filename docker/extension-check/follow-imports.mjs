// The import step of the check service, run in a Node process of its own (imports.mjs):
//
//   node --experimental-import-meta-resolve follow-imports.mjs <empty folder>
//
// It reads a package tarball from its input and prints its findings as JSON. Nothing of
// the package is run: its code is parsed as text, and Node is only asked where an import
// leads. For that the files stand below the folder, each empty but the package.json ones,
// the only content Node reads to answer. Code is read from the tarball, never from disk.
//
// Read: the start file (cinatra.serverEntry) and each file of the package that it reaches
// by `import`, `export ... from`, `import x = require()`, `import()` and a require: `require()`,
// `module.require()`, the helper that a build writes for the requires of a bundled CommonJS
// library (`__require()`), and one that `createRequire` of node:module, also under another name,
// makes for the
// file itself, called directly or by its name. A require counts only where it loads: a module
// has none of Node's own. Not followed yet: a require that is kept in a property or a list,
// passed on, or assigned after its declaration. Not read: a name that is put together while the code runs; a require inside a `try`
// that has a `catch` (an optional library); a name that is the code's own, also a require
// that `createRequire` makes for another place; a type import.

import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compileFunction } from "node:vm";
import { declaredServerEntry, HOST_PEER_PACKAGES, loadTypeScriptParser } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { builtInRules } from "../../packages/extensions/check/src/constants.mjs";
import { fileNotInPackage, FOLLOWED_FILES_LIMIT, libraryNotInPackage, tooManyFiles } from "../../packages/extensions/check/src/import-findings.mjs";
import { readPackageTarball } from "../../packages/extensions/check/src/read-tarball.mjs";
import { TarballError } from "../../packages/extensions/check/src/tarball-error.mjs";

// The answer of the service takes fewer.
const FINDINGS_LIMIT = 1000;
// The files whose imports are read when an `import` reaches them. A `require` loads every file as
// code but those of data and of machine code.
const CODE_ENDINGS = new Set(["", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);
const TYPED_ENDINGS = new Set([".ts", ".mts", ".cts"]);
const NO_CODE_ENDINGS = new Set([".json", ".node"]);
// The module that has createRequire.
const NODE_MODULE = new Set(["module", "node:module"]);
// The names that Node gives the code of a CommonJS file.
const COMMONJS_NAMES = ["exports", "require", "module", "__filename", "__dirname"];
// The one file of a stand-in for a library that the installation brings.
const STAND_IN = "brought-by-installation";
// A name that is a folder below node_modules, and no other path.
const LIBRARY_NAME = /^(?:@[\w.~-]+\/)?[\w~-][\w.~-]*$/;
const rules = builtInRules();
const HOST_SERVED = new Set([rules.hostDesignPrimitivesModule, rules.hostDashboardCompositionModule]);

const baseOf = (name) => name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/");
const provided = (name) => isBuiltin(name) || HOST_SERVED.has(name) || HOST_PEER_PACKAGES.includes(baseOf(name));

/** Whether `node` stands where a `catch` takes what it throws. */
function caught(ts, node) {
  for (let at = node; at.parent; at = at.parent) {
    if (ts.isTryStatement(at.parent) && at.parent.tryBlock === at && at.parent.catchClause) return true;
  }
  return false;
}

/** Whether `node` is `import.meta.url`. */
const isOwnUrl = (ts, node) => ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === "url";

/** Whether `node` is a call with what may be the place of the file itself, as the require of a file is made. */
function forThisFile(ts, node) {
  const place = node && ts.isCallExpression(node) ? node.arguments[0] : undefined;
  return Boolean(place) && (isOwnUrl(ts, place) || (ts.isIdentifier(place) && place.text === "__filename"));
}

/** The name by which the declaration takes `createRequire` from a module or an object, if it does. */
const takenName = (ts, node) =>
  ts.isImportSpecifier(node) || ts.isBindingElement(node) ? (node.propertyName ?? node.name).getText() : undefined;

const unwrapped = (ts, node) => (ts.isParenthesizedExpression(node) ? unwrapped(ts, node.expression) : node);

/** Whether the expression holds the words with which the helper of a build refuses a require. */
const refusal = (ts, node) =>
  (ts.isStringLiteralLike(node) && node.text.startsWith("Dynamic require of")) || Boolean(ts.forEachChild(node, (child) => refusal(ts, child) || undefined));

/**
 * The function that the helper of a build is made from, if `declaration` is that helper: a call of
 * a function written there with one argument, a function whose own body throws that refusal.
 */
function helperBody(ts, declaration) {
  const value = ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) ? declaration.initializer : undefined;
  if (!value || !ts.isCallExpression(value) || value.arguments.length !== 1) return null;
  const callee = unwrapped(ts, value.expression);
  const fallback = unwrapped(ts, value.arguments[0]);
  if (!(ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) || !ts.isFunctionExpression(fallback)) return null;
  return fallback.body.statements.some((statement) => ts.isThrowStatement(statement) && refusal(ts, statement.expression)) ? fallback : null;
}

/** The first `require` that the helper reads. */
function requireIn(ts, node) {
  const open = [node];
  while (open.length > 0) {
    const next = open.pop();
    if (ts.isIdentifier(next) && next.text === "require") return next;
    const children = [];
    ts.forEachChild(next, (child) => void children.push(child));
    for (let index = children.length - 1; index >= 0; index -= 1) open.push(children[index]);
  }
  return null;
}

/**
 * The declarations that the code writes for the name at `node`, such as a parameter or an import.
 * The binder of the parser says which declaration a name means.
 */
function writtenFor(ts, checker, node) {
  const declarations = checker().getSymbolAtLocation(node)?.declarations ?? [];
  // `module` and `require` of a CommonJS file are declared by no statement of it.
  return declarations.filter((declaration) => !ts.isSourceFile(declaration) && !ts.isIdentifier(declaration) && !ts.isPropertyAccessExpression(declaration) && !ts.isCallExpression(declaration));
}

/** The type checker over one parsed file alone, made when it is first asked for. */
function checkerOf(ts, sourceFile) {
  let checker;
  return () => {
    if (checker) return checker;
    const host = {
      getSourceFile: (name) => (name === sourceFile.fileName ? sourceFile : undefined),
      getDefaultLibFileName: () => "lib.d.ts",
      writeFile: () => {},
      getCurrentDirectory: () => "/",
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: (name) => name === sourceFile.fileName,
      readFile: () => undefined,
    };
    checker = ts.createProgram([sourceFile.fileName], { allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest }, host).getTypeChecker();
    return checker;
  };
}

/**
 * Whether Node compiles the file as CommonJS; compiling runs nothing. The parser reports forms that
 * only code outside strict mode may have, such as `0777`, which Node loads there.
 */
function compiles(ending, moduleScope, text) {
  if (TYPED_ENDINGS.has(ending) || ending === ".mjs" || (ending === ".js" && moduleScope)) return false;
  try {
    compileFunction(text.replace(/^#!.*/, ""), COMMONJS_NAMES);
    return true;
  } catch {
    return false;
  }
}

/** Whether the nearest package.json above the file `from` says "type": "module". */
function inModuleScope(files, from) {
  for (let folder = dirname(from); ; folder = dirname(folder)) {
    // Node looks no further up than the folder of a library.
    if (basename(folder) === "node_modules") return false;
    const manifest = files.get(folder === "." ? "package.json" : `${folder}/package.json`);
    if (manifest) {
      try {
        return JSON.parse(Buffer.from(manifest).toString("utf8")).type === "module";
      } catch {
        return false;
      }
    }
    if (folder === ".") return false;
  }
}

/** Whether the statement makes its file a module. */
function ofModule(ts, statement) {
  if (ts.isImportDeclaration(statement)) return !statement.importClause?.isTypeOnly;
  if (ts.isExportDeclaration(statement)) return !statement.isTypeOnly;
  if (ts.isExportAssignment(statement)) return !statement.isExportEquals;
  if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) return false;
  if (ts.isVariableStatement(statement) && statement.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) {
    if (statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && COMMONJS_NAMES.includes(declaration.name.text))) return true;
  }
  return Boolean(ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));
}

function inFunction(ts, node) {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isFunctionLike(at)) return true;
  }
  return false;
}

/** Whether `node` stands in a namespace or a module block, where no import loads. */
function inModuleBlock(ts, node) {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isModuleDeclaration(at)) return true;
  }
  return false;
}

/**
 * The imports that the file loads: `{ name, line, byRequire }`, in the order they stand.
 * `commonJs` says whether Node runs the file as CommonJS, or is undefined where its code decides.
 */
function importsOf(ts, sourceFile, commonJs) {
  const found = [];
  const take = (written, byRequire) => {
    if (written && ts.isStringLiteralLike(written)) {
      found.push({ name: written.text, byRequire, line: sourceFile.getLineAndCharacterOfPosition(written.getStart(sourceFile)).line + 1 });
    }
  };
  const checker = checkerOf(ts, sourceFile);
  // The names under which the file has a require that it makes, or the helper of a build.
  // What a name means where it is called, the binder says.
  const loaders = new Set();
  const helpers = new Set();
  // Whether the file has syntax that only a module has, outside its statements of import and export.
  let moduleSyntax = false;
  // Judged when the whole file is read.
  const later = [];
  // A stack of its own: a long chain of operators is deeper than the call stack.
  const open = [sourceFile];
  while (open.length > 0) {
    const node = open.pop();
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly) later.push(() => take(node.moduleSpecifier, false));
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) later.push(() => take(node.moduleSpecifier, false));
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference) && !inModuleBlock(ts, node)) later.push(() => take(node.moduleReference.expression, true));
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (forThisFile(ts, node.initializer)) loaders.add(node.name.text);
      else if (helperBody(ts, node)) helpers.add(node.name.text);
    } else if (ts.isMetaProperty(node)) {
      moduleSyntax ||= node.keywordToken === ts.SyntaxKind.ImportKeyword;
    } else if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier)) {
      moduleSyntax ||= !inFunction(ts, node);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) later.push(() => take(node.arguments[0], false));
      else later.push(() => loads(node.expression) && !caught(ts, node) && take(node.arguments[0], true));
    }
    const children = [];
    ts.forEachChild(node, (child) => void children.push(child));
    for (let index = children.length - 1; index >= 0; index -= 1) open.push(children[index]);
  }

  const runsAsCommonJs = commonJs ?? !(moduleSyntax || sourceFile.statements.some((statement) => ofModule(ts, statement)));
  const nodeModuleNamed = (written) => Boolean(written) && ts.isStringLiteralLike(written) && NODE_MODULE.has(written.text);
  /** The expression itself, without the parentheses and the `(0, x)` around it. */
  const bare = (expression) => {
    for (;;) {
      if (ts.isParenthesizedExpression(expression) || ts.isAwaitExpression(expression)) expression = expression.expression;
      else if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.CommaToken) expression = expression.right;
      else return expression;
    }
  };
  /** Whether the expression is node:module: a name that the file imports it under, or a call that loads it. */
  const isNodeModule = (expression, depth) => {
    const value = bare(expression);
    if (ts.isCallExpression(value)) {
      const callee = value.expression;
      const loading = callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require" && writtenFor(ts, checker, callee).length === 0) ||
        (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "process" && callee.name.text === "getBuiltinModule");
      return loading && nodeModuleNamed(value.arguments[0]);
    }
    if (!ts.isIdentifier(value) || depth > 5) return false;
    const written = writtenFor(ts, checker, value);
    return written.length > 0 && written.every((declaration) => {
      if (ts.isNamespaceImport(declaration)) return nodeModuleNamed(declaration.parent.parent.moduleSpecifier);
      if (ts.isImportClause(declaration)) return nodeModuleNamed(declaration.parent.moduleSpecifier);
      if (ts.isImportEqualsDeclaration(declaration)) return ts.isExternalModuleReference(declaration.moduleReference) && nodeModuleNamed(declaration.moduleReference.expression);
      return ts.isVariableDeclaration(declaration) && Boolean(declaration.initializer) && isNodeModule(declaration.initializer, depth + 1);
    });
  };
  /** Whether the expression is createRequire of node:module, under this or another name. */
  const isMaker = (expression, depth = 0) => {
    const value = bare(expression);
    if (ts.isPropertyAccessExpression(value)) return value.name.text === "createRequire" && isNodeModule(value.expression, depth);
    if (!ts.isIdentifier(value) || depth > 5) return false;
    const written = writtenFor(ts, checker, value);
    return written.length > 0 && written.every((declaration) => {
      if (ts.isImportSpecifier(declaration)) return takenName(ts, declaration) === "createRequire" && nodeModuleNamed(declaration.parent.parent.parent.moduleSpecifier);
      if (ts.isBindingElement(declaration)) {
        const from = declaration.parent.parent;
        return takenName(ts, declaration) === "createRequire" && ts.isVariableDeclaration(from) && Boolean(from.initializer) && isNodeModule(from.initializer, depth + 1);
      }
      return ts.isVariableDeclaration(declaration) && Boolean(declaration.initializer) && isMaker(declaration.initializer, depth + 1);
    });
  };
  /** Whether the declaration is `fileURLToPath(import.meta.url)`, the file's own `__filename` in a module. */
  const isOwnPath = (declaration) => {
    const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
    if (!value || !ts.isCallExpression(value) || !ts.isIdentifier(value.expression) || !value.arguments[0] || !isOwnUrl(ts, value.arguments[0])) return false;
    return writtenFor(ts, checker, value.expression).every((from) =>
      ts.isImportSpecifier(from) && takenName(ts, from) === "fileURLToPath" && ["url", "node:url"].includes(from.parent.parent.parent.moduleSpecifier.text));
  };
  const isOwnPlace = (place) => {
    if (isOwnUrl(ts, place)) return true;
    const written = writtenFor(ts, checker, place);
    return written.length === 0 ? runsAsCommonJs : written.every(isOwnPath);
  };
  const makesRequire = (node) => forThisFile(ts, node) && isMaker(node.expression) && isOwnPlace(node.arguments[0]);
  const makesLoader = (declaration) => ts.isVariableDeclaration(declaration) && Boolean(declaration.initializer) && makesRequire(declaration.initializer);
  /** Whether `require` or `module` at `name` is Node's, or a require made for this file. */
  const ofNode = (name) => {
    const written = writtenFor(ts, checker, name);
    if (written.length === 0) return runsAsCommonJs && (name.text === "require" || name.text === "module");
    return written.every(makesLoader);
  };
  /** Whether a call of `callee` is a require that loads. */
  const loads = (callee) => {
    if (makesRequire(callee)) return true;
    if (ts.isPropertyAccessExpression(callee)) {
      return ts.isIdentifier(callee.expression) && callee.expression.text === "module" && callee.name.text === "require" && ofNode(callee.expression);
    }
    if (!ts.isIdentifier(callee)) return false;
    if (callee.text !== "require" && !loaders.has(callee.text) && !helpers.has(callee.text)) return false;
    if (helpers.has(callee.text)) {
      const written = writtenFor(ts, checker, callee);
      if (written.length > 0 && written.every((declaration) => helperBody(ts, declaration))) {
        const reached = requireIn(ts, helperBody(ts, written[0]));
        return Boolean(reached) && ofNode(reached);
      }
    }
    return ofNode(callee);
  };
  for (const judge of later) judge();
  return found;
}

/** Whether Node runs the file as CommonJS, where its ending or its package.json says so. */
function runsAs(files, from, ending) {
  if (ending === ".cjs" || ending === ".cts") return true;
  if (ending === ".mjs" || ending === ".mts") return false;
  // The type of the package says nothing of another ending, which a require loads as CommonJS.
  if (!["", ".js", ".ts"].includes(ending)) return true;
  return inModuleScope(files, from) ? false : undefined;
}

/**
 * The findings for the package `files` (path to bytes), which stand below `root`.
 * `pkg` is its package.json.
 */
function follow(root, files, pkg, standing) {
  const entry = declaredServerEntry(pkg);
  // A start file that is not there, or is no built file, has a rule of the common check.
  if (entry?.rel === undefined || !/\.(?:mjs|cjs|js)$/.test(entry.written) || !files.has(entry.rel)) return [];
  const ts = loadTypeScriptParser();
  const findings = [];
  const seen = new Set([entry.rel]);
  const queue = [entry.rel];

  /** Where Node says `name` of the file `from` leads: a path below `root`, "" elsewhere, null for no answer. */
  const answerOf = (name, from, byRequire) => {
    const asking = pathToFileURL(join(root, from));
    try {
      let path;
      if (byRequire) {
        path = createRequire(asking).resolve(name);
      } else {
        const url = import.meta.resolve(name, asking.href);
        if (url.startsWith("data:") || isBuiltin(url)) return { loaded: true };
        // An address of another kind has no path: the answer is none.
        path = fileURLToPath(url);
      }
      const rel = relative(root, path).split(sep).join("/");
      return rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? null : { rel };
    } catch {
      return null;
    }
  };

  for (let index = 0; index < queue.length; index += 1) {
    const from = queue[index];
    const ending = extname(from).toLowerCase();
    const kind = TYPED_ENDINGS.has(ending) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
    const text = Buffer.from(files.get(from)).toString("utf8");
    const unreadable = (detail, line) => findings.push({ rule: "check.package-unreadable", severity: "error", file: from, ...(line ? { line } : {}), detail });
    let imports;
    try {
      // The name by which the binder knows the file: one that it reads.
      const sourceFile = ts.createSourceFile(kind === ts.ScriptKind.TS ? "/file.ts" : "/file.js", text, ts.ScriptTarget.Latest, true, kind);
      const failed = sourceFile.parseDiagnostics[0];
      if (failed && !compiles(ending, inModuleScope(files, from), text)) {
        const line = sourceFile.getLineAndCharacterOfPosition(failed.start ?? 0).line + 1;
        unreadable(`${JSON.stringify(from).slice(1, -1)} does not parse at line ${line}.`, line);
        continue;
      }
      imports = importsOf(ts, sourceFile, runsAs(files, from, ending));
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      unreadable("A file is nested too deeply to be checked.");
      continue;
    }
    const judged = new Set();
    for (const { name, line, byRequire } of imports) {
      const asked = `${byRequire} ${name}`;
      if (judged.has(asked) || provided(name)) continue;
      judged.add(asked);
      const answer = answerOf(name, from, byRequire);
      if (answer?.loaded) continue;
      if (answer && standing.has(answer.rel)) continue;
      // The one look whether the file is there.
      if (answer && files.has(answer.rel)) {
        const next = extname(answer.rel).toLowerCase();
        if (seen.has(answer.rel) || !(byRequire ? !NO_CODE_ENDINGS.has(next) : CODE_ENDINGS.has(next))) continue;
        if (seen.size === FOLLOWED_FILES_LIMIT) return [...findings, tooManyFiles(entry.rel)];
        seen.add(answer.rel);
        queue.push(answer.rel);
        continue;
      }
      const library = !/^(?:\.\.?(?:\/|$)|\/|#|file:)/.test(name);
      if (library && !answer) findings.push(libraryNotInPackage(from, line, name));
      else findings.push(fileNotInPackage(from, line, answer ? answer.rel : name));
      if (findings.length === FINDINGS_LIMIT) return findings;
    }
  }
  return findings;
}

/**
 * The libraries that an installation brings: those of the application, and in the plan-based mode
 * the declared ones. Each as a name with the names that its stand-in offers.
 */
function broughtLibraries(pkg) {
  const every = [".", "./*"];
  const libraries = new Map(HOST_PEER_PACKAGES.map((name) => [name, every]));
  // Served by its exact name alone.
  for (const name of HOST_SERVED) libraries.set(baseOf(name), [`.${name.slice(baseOf(name).length)}`]);
  if (pkg.cinatra.dependencyMode === "closure") {
    for (const name of Object.keys(pkg.dependencies ?? {})) libraries.set(name, every);
  }
  return [...libraries].filter(([name]) => LIBRARY_NAME.test(name));
}

/**
 * A stand-in for each such library that the package does not contain: a folder whose offered names
 * lead to one file, so that Node also answers a name of `imports` that leads to such a library.
 */
function standIns(files, pkg) {
  const paths = [...files.keys()];
  return broughtLibraries(pkg)
    .filter(([name]) => !files.has("node_modules") && !files.has(`node_modules/${name.split("/")[0]}`) && !files.has(`node_modules/${name}`))
    .filter(([name]) => !paths.some((path) => path.startsWith(`node_modules/${name}/`)));
}

/** Writes the package below `folder` and follows its imports. A refused tarball has a finding of the common check. */
export async function followImports(bytes, folder) {
  let entries;
  try {
    entries = await readPackageTarball(bytes);
  } catch (error) {
    if (error instanceof TarballError) return [];
    throw error;
  }
  const files = new Map(entries.map(({ path, bytes }) => [path, bytes]));
  let pkg;
  try {
    pkg = JSON.parse(Buffer.from(files.get("package.json")).toString("utf8"));
  } catch {
    return [];
  }
  // Without a start file there is nothing to follow, and nothing to write.
  if (typeof pkg?.cinatra?.serverEntry !== "string") return [];
  mkdirSync(join(folder, "package"), { mode: 0o700 });
  // Node answers with real paths.
  const root = realpathSync(join(folder, "package"));
  const write = (path, content) => {
    const place = join(root, path);
    mkdirSync(dirname(place), { recursive: true, mode: 0o700 });
    writeFileSync(place, content, { flag: "wx", mode: 0o600 });
  };
  // The reader takes only plain paths below the package, and files and folders.
  for (const [path, content] of files) write(path, basename(path) === "package.json" ? content : new Uint8Array());
  const standing = new Set();
  for (const [name, offered] of standIns(files, pkg)) {
    const library = `node_modules/${name}`;
    write(`${library}/package.json`, JSON.stringify({ exports: Object.fromEntries(offered.map((key) => [key, `./${STAND_IN}`])) }));
    write(`${library}/${STAND_IN}`, "");
    standing.add(`${library}/${STAND_IN}`);
  }
  // A plain file where the folder of such a library belongs.
  const plain = broughtLibraries(pkg)
    .filter(([name]) => files.has(`node_modules/${name}`))
    .map(([name]) => libraryNotInPackage(`node_modules/${name}`, undefined, name));
  return [...plain, ...follow(root, files, pkg, standing)].slice(0, FINDINGS_LIMIT);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parts = [];
  for await (const part of process.stdin) parts.push(part);
  process.stdout.write(JSON.stringify(await followImports(Buffer.concat(parts), process.argv[2])));
}
