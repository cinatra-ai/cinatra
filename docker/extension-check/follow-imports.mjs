// The import step of the check service, run in a Node process of its own (imports.mjs):
//
//   node --experimental-import-meta-resolve follow-imports.mjs <empty folder> [--installed]
//
// It reads a package tarball from its input and prints `{ findings, installed }` as JSON. Nothing of
// the package is run: its code is parsed as text, and Node is only asked where an import
// leads. For that the files stand below the folder, each empty but the package.json ones,
// the only content Node reads to answer. Code is read from the tarball, never from disk.
//
// Read: the start file (cinatra.serverEntry) and each file of the package that it reaches
// by `import`, `export ... from`, `import()` and `require()`. Not read: a name that is put
// together while the code runs; a `require()` inside a `try` that has a `catch` (an
// optional library); a `require` that is a name of the code's own, also one made by
// `createRequire` for another place than the file itself; a type import.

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

/** The imports that the file loads: `{ name, line, byRequire }`, in the order they stand. */
function importsOf(ts, sourceFile) {
  const found = [];
  const take = (written, byRequire) => {
    if (written && ts.isStringLiteralLike(written)) {
      found.push({ name: written.text, byRequire, line: sourceFile.getLineAndCharacterOfPosition(written.getStart(sourceFile)).line + 1 });
    }
  };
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
      if (!node.isTypeOnly) take(node.moduleSpecifier, false);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) take(node.arguments[0], false);
      else {
        const name = requireName(node.expression);
        if (name && !caught(ts, node) && !ownName(ts, checker, name)) take(node.arguments[0], true);
      }
    }
    const children = [];
    ts.forEachChild(node, (child) => void children.push(child));
    for (let index = children.length - 1; index >= 0; index -= 1) open.push(children[index]);
  }
  return found;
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
      imports = importsOf(ts, sourceFile);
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
 * A stand-in for each library that the package does not contain and that an installation brings: those
 * of the application, and in the plan-based mode the declared ones. Each is a folder whose offered
 * names lead to one file, so that Node also answers a name of `imports` that leads to such a library.
 */
function standIns(files, pkg) {
  const every = [".", "./*"];
  const libraries = new Map(HOST_PEER_PACKAGES.map((name) => [name, every]));
  // Served by its exact name alone.
  for (const name of HOST_SERVED) libraries.set(baseOf(name), [`.${name.slice(baseOf(name).length)}`]);
  if (pkg.cinatra.dependencyMode === "closure") {
    for (const name of Object.keys(pkg.dependencies ?? {})) libraries.set(name, every);
  }
  const paths = [...files.keys()];
  return [...libraries]
    .filter(([name]) => LIBRARY_NAME.test(name) && !files.has("node_modules") && !files.has(`node_modules/${name.split("/")[0]}`))
    .filter(([name]) => !paths.some((path) => path.startsWith(`node_modules/${name}/`)));
}

/**
 * Writes the package below `folder` and follows its imports. A refused tarball has a finding of the common check.
 * `collect` is given the files, for the list step.
 */
export async function followImports(bytes, folder, collect = () => {}) {
  let entries;
  try {
    entries = await readPackageTarball(bytes);
  } catch (error) {
    if (error instanceof TarballError) return [];
    throw error;
  }
  const files = new Map(entries.map(({ path, bytes }) => [path, bytes]));
  collect(files);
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
  return follow(root, files, pkg, standing);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parts = [];
  for await (const part of process.stdin) parts.push(part);
  let installed;
  // Only where a list is given.
  const collect = process.argv[3] === "--installed" ? (files) => (installed = installedPackages(files)) : undefined;
  const findings = await followImports(Buffer.concat(parts), process.argv[2], collect);
  process.stdout.write(JSON.stringify({ findings, installed }));
}
