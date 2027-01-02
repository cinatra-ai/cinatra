// The import step of the check service, run in a Node process of its own (imports.mjs):
//
//   node --experimental-import-meta-resolve follow-imports.mjs <empty folder> [--installed]
//
// It reads a package tarball from its input and prints `{ findings, installed }` as JSON. Nothing of
// the package is run: its code is parsed as text, and Node is only asked where an import
// leads. For that the files stand below the folder, each empty but the package.json ones,
// the only content Node reads to answer. Code is read from the tarball, never from disk.
//
// Read: the start file (cinatra.serverEntry) and each file of the package that it reaches by the
// forms of an allow-list: a static import, `export ... from`, `import()` with a plain text and
// `require()` or `module.require()` with a plain text, where `require` is Node's or is made by
// `createRequire` for the file itself. A plain `require()` of a library inside a `try` that has a
// `catch` asks for an optional library; a type import loads nothing.
//
// Not read, and listed in the answer with file and line (`notRead`): every other place that names a
// loader of Node, in code or as a text (a name that ends in `require`, `createRequire` or
// `getBuiltinModule` or `mainModule`; Node's `module` beyond `module.exports`; `arguments` of a file; what the file
// takes from node:module; a call that loads node:module); a data URL; a plain require that a function
// or a class inside a `try` defers; a require inside a `try` that leads to code of the package, which is not
// followed from there; a loader asked with a name that is put together while the code runs;
// and a file that cannot be parsed. Such a place is never guessed. The name of a loader that is itself
// put together is not seen. Reading more of these forms is the next stage.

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
import { installedPackages } from "./known-bad.mjs";

// The answer of the service takes fewer.
const FINDINGS_LIMIT = 1000;
// The places that are not read and are listed; how many more there are, the answer counts.
const NOT_READ_LIMIT = 200;
// A name over which code reaches a loader of Node, and the module that makes loaders.
const LOADER_NAME = /(?:require|getBuiltinModule|mainModule)[_\d]*$/i;
const NODE_MODULE = new Set(["module", "node:module"]);
// The files whose imports are read when an `import` reaches them. A `require` loads every file as
// code but those of data and of machine code.
const CODE_ENDINGS = new Set(["", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);
const TYPED_ENDINGS = new Set([".ts", ".mts", ".cts"]);
const NO_CODE_ENDINGS = new Set([".json", ".node"]);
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

/** Whether the `catch` that takes what `node` throws stands in the same function, so that it takes it. */
function caughtAtOnce(ts, node) {
  for (let at = node; at.parent; at = at.parent) {
    // A function and a field of a class can run after the try has ended.
    if (ts.isFunctionLike(at) || ts.isClassLike(at)) return false;
    if (ts.isTryStatement(at.parent) && at.parent.tryBlock === at && at.parent.catchClause) return true;
  }
  return false;
}

/** Whether `declaration` makes the require of Node for the file it stands in. */
function ofNode(ts, declaration) {
  const value = ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) ? declaration.initializer : undefined;
  if (value === undefined || !ts.isCallExpression(value) || !/createRequire/i.test(value.expression.getText())) return false;
  const place = value.arguments[0]?.getText();
  return place === "import.meta.url" || place === "__filename";
}

/**
 * Whether the name at `node` is one that the code gives itself, such as a parameter or an import.
 * The binder of the parser says which declaration a name means.
 */
function ownName(ts, checker, node) {
  const declarations = checker().getSymbolAtLocation(node)?.declarations ?? [];
  // `module` and `require` of a CommonJS file are declared by no statement of it.
  const written = declarations.filter((declaration) => !ts.isSourceFile(declaration) && !ts.isIdentifier(declaration) && !ts.isPropertyAccessExpression(declaration) && !ts.isCallExpression(declaration));
  return written.length > 0 && !written.every((declaration) => ofNode(ts, declaration));
}

/**
 * Whether the code declares the name at `node`. The binder also takes `module.exports = x` of a
 * CommonJS file as a declaration of `module`, which is none of the code's own.
 */
function declaredByCode(ts, checker, node) {
  const declarations = checker().getSymbolAtLocation(node)?.declarations ?? [];
  // A `var module` of a CommonJS file is the `module` of Node, whatever it is given.
  const variable = (declaration) => ts.isVariableDeclaration(declaration) && Boolean(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.BlockScoped);
  return declarations.some((declaration) => variable(declaration) || ts.isBindingElement(declaration) || ts.isParameter(declaration) ||
    ts.isFunctionDeclaration(declaration) || ts.isFunctionExpression(declaration) || ts.isClassDeclaration(declaration) || ts.isImportClause(declaration) ||
    ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration) || ts.isImportEqualsDeclaration(declaration));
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

const isNodeModule = (ts, written) => Boolean(written) && ts.isStringLiteralLike(written) && NODE_MODULE.has(written.text);

/** The names under which the file takes something from node:module. */
function takenFromNodeModule(ts, sourceFile) {
  const names = new Set();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly || !isNodeModule(ts, statement.moduleSpecifier)) continue;
    const { name, namedBindings } = statement.importClause ?? {};
    if (name) names.add(name.text);
    if (namedBindings && ts.isNamespaceImport(namedBindings)) names.add(namedBindings.name.text);
    else for (const element of namedBindings?.elements ?? []) if (!element.isTypeOnly) names.add(element.name.text);
  }
  return names;
}

/** Whether `node` stands in a type, which loads nothing. */
function typed(ts, node) {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isInterfaceDeclaration(at) || ts.isTypeAliasDeclaration(at) || (ts.isTypeNode(at) && !ts.isExpressionWithTypeArguments(at))) return true;
  }
  return false;
}

/** Whether the object literal is a pattern that an assignment writes into. */
function isPattern(ts, literal) {
  for (let at = literal; at.parent; at = at.parent) {
    const parent = at.parent;
    if (ts.isBinaryExpression(parent)) return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.left === at;
    if (ts.isForOfStatement(parent)) return parent.initializer === at;
    if (!ts.isObjectLiteralExpression(parent) && !ts.isArrayLiteralExpression(parent) && !ts.isPropertyAssignment(parent)) return false;
  }
  return false;
}

/**
 * Whether code can reach something by the name: it is no key that a definition gives, no name of what
 * node:module gives (the names under which the file takes it are followed) and in no type.
 */
function reaches(ts, node) {
  const parent = node.parent;
  const defines = ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent) || ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent) ||
    (ts.isPropertyAssignment(parent) && !isPattern(ts, parent.parent));
  if (defines && parent.name === node) return false;
  let of = parent;
  while (of && !ts.isImportDeclaration(of)) of = of.parent;
  return !(of && isNodeModule(ts, of.moduleSpecifier)) && !typed(ts, node);
}

const isMember = (ts, node) => ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;

/** Whether the node stands in the file itself, where `arguments` holds the require of a CommonJS file. */
function ofFile(ts, node) {
  for (let at = node.parent; at; at = at.parent) if (ts.isFunctionLike(at) && !ts.isArrowFunction(at)) return false;
  return true;
}

/** Whether the name, or the text, names a loader. */
function namesLoader(ts, node, taken) {
  const { text } = node;
  const named = (/^[$\w]+$/.test(text) && LOADER_NAME.test(text)) ||
    (ts.isIdentifier(node) && !isMember(ts, node) && (taken.has(text) || (text === "arguments" && ofFile(ts, node))));
  return named && reaches(ts, node);
}

/** Whether the identifier is `module` where more of it is reached than its exports and its require. */
function holdsLoader(ts, node) {
  if (node.text !== "module" || isMember(ts, node) || ts.isTypeOfExpression(node.parent) || !reaches(ts, node)) return false;
  return !(ts.isPropertyAccessExpression(node.parent) && ["exports", "require"].includes(node.parent.name.text));
}

/**
 * The imports that the file loads, `{ name, line, byRequire }` in the order they stand, and the lines
 * that name a loader in a form that is not read.
 */
function importsOf(ts, sourceFile) {
  const found = [];
  const unread = new Set();
  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const list = (node) => unread.add(lineOf(node));
  const take = (written, byRequire, optional) => {
    if (written && ts.isStringLiteralLike(written)) found.push({ name: written.text, byRequire, optional, line: lineOf(written) });
  };
  const taken = takenFromNodeModule(ts, sourceFile);
  // The names of loaders that stand in a form that is read.
  const read = new Set();
  const readName = (callee) => read.add(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
  const checker = checkerOf(ts, sourceFile);
  // `require` or `module.require` of Node: the name of it that could be the code's own.
  const requireName = (callee) => {
    if (ts.isIdentifier(callee)) return callee.text === "require" ? callee : null;
    return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "module" && callee.name.text === "require" ? callee.expression : null;
  };
  // A stack of its own: a long chain of operators is deeper than the call stack.
  const open = [sourceFile];
  while (open.length > 0) {
    const node = open.pop();
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly) take(node.moduleSpecifier, false);
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) {
        take(node.moduleSpecifier, false);
        // What node:module gives is handed on.
        if (isNodeModule(ts, node.moduleSpecifier)) list(node);
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) list(node);
    } else if (ts.isVariableDeclaration(node)) {
      // The require that a file makes for itself is read where it is called.
      if (ts.isIdentifier(node.name) && node.name.text === "require" && ofNode(ts, node)) {
        read.add(node.name);
        readName(node.initializer.expression);
      }
    } else if (ts.isMetaProperty(node)) {
      // Of what `import` offers, only `import()` is read; `import.meta` loads nothing.
      if (node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text !== "meta") list(node);
    } else if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      if (!read.has(node) && (namesLoader(ts, node, taken) || (ts.isIdentifier(node) && holdsLoader(ts, node) && !declaredByCode(ts, checker, node)))) list(node);
    } else if (ts.isCallExpression(node)) {
      const [written] = node.arguments;
      const plain = Boolean(written) && ts.isStringLiteralLike(written);
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        take(written, false);
        if (!plain || isNodeModule(ts, written)) list(node);
      } else {
        const name = requireName(node.expression);
        if (name && !ownName(ts, checker, name)) {
          // A function inside a try can run outside it: such a require is not taken as optional.
          if (plain && (!caught(ts, node) || caughtAtOnce(ts, node))) readName(node.expression);
          if (isNodeModule(ts, written)) list(node);
          take(written, true, caught(ts, node));
        }
      }
    }
    const children = [];
    ts.forEachChild(node, (child) => void children.push(child));
    for (let index = children.length - 1; index >= 0; index -= 1) open.push(children[index]);
  }
  return { imports: found, unread: [...unread].sort((a, b) => a - b) };
}

/**
 * The findings for the package `files` (path to bytes), which stand below `root`.
 * `pkg` is its package.json.
 */
function follow(root, files, pkg, standing, unreadAt) {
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
        // The code in a data URL is not read, nor what another name of node:module gives.
        const unseen = url.startsWith("data:") || (NODE_MODULE.has(url) && !NODE_MODULE.has(name));
        if (url.startsWith("data:") || isBuiltin(url)) return { loaded: true, unseen };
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
    const unreadable = (detail, line) => {
      unreadAt(from, line ?? 1);
      findings.push({ rule: "check.package-unreadable", severity: "error", file: from, ...(line ? { line } : {}), detail });
    };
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
      const loads = importsOf(ts, sourceFile);
      for (const line of loads.unread) unreadAt(from, line);
      imports = loads.imports;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      unreadable("A file is nested too deeply to be checked.");
      continue;
    }
    const answers = new Map();
    const judged = new Set();
    for (const { name, line, byRequire, optional } of imports) {
      if (provided(name)) continue;
      const asked = `${byRequire} ${name}`;
      if (!answers.has(asked)) answers.set(asked, answerOf(name, from, byRequire));
      const answer = answers.get(asked);
      // Every line that asks for what is not read is listed; a finding stands once.
      if (answer?.unseen) unreadAt(from, line);
      if (optional) {
        // What is not there may be missing. Code of the package that is there is not read from here.
        if (answer && !standing.has(answer.rel) && files.has(answer.rel) && !NO_CODE_ENDINGS.has(extname(answer.rel).toLowerCase())) unreadAt(from, line);
        continue;
      }
      if (judged.has(asked)) continue;
      judged.add(asked);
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
      // The package's own name names its own file, no library.
      const own = name === pkg.name || name.startsWith(`${pkg.name}/`);
      const library = !own && !/^(?:\.\.?(?:\/|$)|\/|#|file:)/.test(name);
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

/**
 * Writes the package below `folder` and follows its imports. A refused tarball has a finding of the common check.
 * `collect` is given the files, for the list step.
 */
export async function followImports(bytes, folder, collect = () => {}) {
  const none = { findings: [] };
  let entries;
  try {
    entries = await readPackageTarball(bytes);
  } catch (error) {
    if (error instanceof TarballError) return none;
    throw error;
  }
  const files = new Map(entries.map(({ path, bytes }) => [path, bytes]));
  collect(files);
  let pkg;
  try {
    pkg = JSON.parse(Buffer.from(files.get("package.json")).toString("utf8"));
  } catch {
    return none;
  }
  // Without a start file there is nothing to follow, and nothing to write.
  if (typeof pkg?.cinatra?.serverEntry !== "string") return none;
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
  const notRead = [];
  let leftOut = 0;
  // A line of a file stands once.
  const places = new Set();
  const unreadAt = (file, line) => {
    const place = `${line} ${file}`;
    if (places.has(place)) return;
    places.add(place);
    if (notRead.length < NOT_READ_LIMIT) notRead.push({ file, line });
    else leftOut += 1;
  };
  const findings = [...plain, ...follow(root, files, pkg, standing, unreadAt)].slice(0, FINDINGS_LIMIT);
  return { findings, ...(notRead.length ? { notRead } : {}), ...(leftOut ? { notReadLeftOut: leftOut } : {}) };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parts = [];
  for await (const part of process.stdin) parts.push(part);
  let installed;
  // Only where a list is given.
  const collect = process.argv[3] === "--installed" ? (files) => (installed = installedPackages(files)) : undefined;
  const followed = await followImports(Buffer.concat(parts), process.argv[2], collect);
  process.stdout.write(JSON.stringify({ ...followed, installed }));
}
