// Two hints on the code of a submission, for the person who approves it
// (cinatra#7703). A hint is no finding and no judgement: it refuses nothing, and
// no install runs this module. Nothing is run.
//
// The files that count: every .ts, .tsx, .mts, .cts, .js, .jsx, .mjs and .cjs
// file of the list, those below node_modules of the package too. Not counted:
// declaration files (.d.ts), test files (`*.test.*`, `*.spec.*`), everything in a
// folder named __tests__, test or tests, and source maps.
//
// - loaded_later, with file and line: a call of `eval`; `Function`, called or with
//   `new`, with an argument that is no fixed text; an import of node:vm or vm; and
//   `import()`, `require()` or a bundler's numbered form of it with a first argument
//   that is no fixed text or is node:vm. Only these names written at the call are
//   read, and node:vm written as one text: nothing is followed from one name or
//   value to another. Read from the parsed code, so a comment or a string says
//   nothing; names are matched over the whole file, without scopes.
// - hard_to_read, with the file: a file of 5 KB or more with at least half of its
//   bytes in lines of more than 1,000 characters, the largest first; and every file
//   that the step did not look at: one that does not parse, is too deep for the
//   parser or is over the size limit of one file, and, from the first file that
//   takes the files read over the total size limit on, every file, also one that
//   would still fit.
//
// What is found in the extension's own files stands before what is found below
// node_modules (the order within each: codeHints).
//
// The tree of a parsed file takes many times its size in memory, so the caller
// runs this in a thread or a process of its own, with a heap limit and a time
// limit: a run that ends there has not looked at the package.

import { CODE_FILE_RE, DECLARATION_FILE_RE, isTestFile, loadTypeScriptParser } from "./conformance-rules.mjs";
import { lastOfEachPath } from "./package-files.mjs";

// So that the parse stays within the time and the memory of the thread that reads the hints.
export const CODE_HINT_LIMITS = Object.freeze({ fileBytes: 3 * 1024 * 1024, totalBytes: 3 * 1024 * 1024 });

const HARD_FILE_BYTES = 5 * 1024;
const LONG_LINE = 1000;

// As the marketplace takes a value: one line of at most 512 bytes.
const NOT_IN_A_VALUE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const isTaken = (value) => value === value.trim() && !NOT_IN_A_VALUE.test(value) && Buffer.byteLength(value) <= 512;

const LIBRARY_FOLDER = /(?:^|\/)node_modules\//;
const TEST_FOLDER = /(?:^|\/)(?:__tests__|tests?)\//;
const isRead = (path) => CODE_FILE_RE.test(path) && !DECLARATION_FILE_RE.test(path) && !isTestFile(path) && !TEST_FOLDER.test(path);

const VM = /^(?:node:)?vm$/;

// The parser also reports the octal numbers and escapes that only code outside strict
// mode may have, and that Node loads there; it reads such a file whole.
const OUTSIDE_STRICT_MODE = new Set([1121, 1487, 1488, 1489]);

function isHardToRead(text, size) {
  if (size < HARD_FILE_BYTES) return false;
  let long = 0;
  for (const line of text.split("\n")) {
    if (line.length > LONG_LINE) long += Buffer.byteLength(line);
  }
  return long * 2 >= size;
}

function scriptKind(ts, path) {
  if (/\.tsx$/i.test(path)) return ts.ScriptKind.TSX;
  if (/\.[mc]?ts$/i.test(path)) return ts.ScriptKind.TS;
  // A .js file may hold JSX.
  if (/\.jsx?$/i.test(path)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/** The lines of the parsed file at which code is loaded or made at run time, or null where it does not parse. */
function laterLines(ts, path, text) {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(ts, path));
  if (file.parseDiagnostics?.some(({ code }) => !OUTSIDE_STRICT_MODE.has(code))) return null;

  const isFixed = (node) => node !== undefined && ts.isStringLiteralLike(node);
  const isVm = (node) => isFixed(node) && VM.test(node.text);
  const speaks = (node) => {
    if (ts.isImportDeclaration(node)) return !node.importClause?.isTypeOnly && isVm(node.moduleSpecifier);
    if (ts.isExportDeclaration(node)) return !node.isTypeOnly && isVm(node.moduleSpecifier);
    if (ts.isExternalModuleReference(node)) return !node.parent.isTypeOnly && isVm(node.expression);
    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return false;
    const callee = node.expression;
    const given = node.arguments ?? [];
    // A bundler renames a `require` of the source to `require2` or `__require2`.
    if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && /^_*require\d*$/.test(callee.text))) {
      return given.length > 0 && (!isFixed(given[0]) || isVm(given[0]));
    }
    if (!ts.isIdentifier(callee)) return false;
    if (callee.text === "eval") return ts.isCallExpression(node);
    return callee.text === "Function" && !given.every(isFixed);
  };

  const lines = new Set();
  // A stack of our own: a deeply nested file must not run out of the engine's.
  const open = [file];
  while (open.length > 0) {
    const node = open.pop();
    if (speaks(node)) lines.add(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    ts.forEachChild(node, (child) => {
      open.push(child);
    });
  }
  return [...lines].sort((a, b) => a - b);
}

/**
 * The code hints of a file list, as `{ path, bytes }`: those of the extension's own
 * files before those of the files below node_modules. In each of the two groups first
 * the files that could not be looked at, then what is loaded later, then the other
 * files that are hard to read, and last the files behind the total size limit. Of the
 * files below node_modules, every one that was not looked at stands last: the answer
 * keeps a limited number of hints, and a long row of such files would else push the
 * places that load code later out of it.
 */
export function codeHints(entries, { limits = CODE_HINT_LIMITS } = {}) {
  const ts = loadTypeScriptParser();
  // The parser keeps a memory of a file that it did not finish; a whole parse clears it.
  const clearParser = () => ts.createSourceFile("clear.js", "", ts.ScriptTarget.Latest);
  const unread = [];
  const later = [];
  const hard = [];
  const last = [];
  let total = 0;
  // The extension's own files first, then those below node_modules; in each by path.
  const isLibrary = (path) => Number(LIBRARY_FOLDER.test(path));
  const files = [...lastOfEachPath(entries).values()]
    .filter(({ path }) => isRead(path))
    .sort((a, b) => isLibrary(a.path) - isLibrary(b.path) || (a.path < b.path ? -1 : 1));
  const named = (path) => (isTaken(path) ? { file: path } : {});
  const found = (list, path, hint, size) => list.push({ library: isLibrary(path), size, hint: { ...hint, ...named(path) } });
  const notLookedAt = (path, list = isLibrary(path) ? last : unread) => found(list, path, { code: "hard_to_read" });
  for (const { path, bytes } of files) {
    // Behind the total limit no file is read, so the total only grows until it is over.
    if (total <= limits.totalBytes && bytes.length > limits.fileBytes) {
      notLookedAt(path);
      continue;
    }
    if (total <= limits.totalBytes) total += bytes.length;
    if (total > limits.totalBytes) {
      notLookedAt(path, last);
      continue;
    }
    const text = Buffer.from(bytes).toString("utf8");
    let lines;
    try {
      lines = laterLines(ts, path, text);
    } catch (error) {
      // The parser itself runs out of stack on a very deep file.
      if (!(error instanceof RangeError)) throw error;
      clearParser();
      lines = null;
    }
    if (lines === null) {
      notLookedAt(path);
      continue;
    }
    for (const line of lines) found(later, path, { code: "loaded_later", line });
    if (isHardToRead(text, bytes.length)) found(hard, path, { code: "hard_to_read" }, bytes.length);
  }
  hard.sort((a, b) => b.size - a.size);
  // Stable: of each of the two groups the order above stays.
  return [...unread, ...later, ...hard, ...last].sort((a, b) => a.library - b.library).map(({ hint }) => hint);
}
