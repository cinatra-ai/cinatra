// The code of one source file, for the rules over the source text of a package (source-rules.mjs,
// cinatra#8725). The syntax tree says which text of a file is only shown, and finds uses that are
// written in a way the patterns do not match. The patterns still read the text, so a use of the
// code that they find stays found.

import { loadTypeScriptParser } from "./conformance-rules.mjs";

// In a file that can run a text every text is read: which of them reaches the run cannot be told
// from the tree. Such a file names one of these, as a name or as a text of its own,
const RUNNER_NAMES = new Set([
  "eval", "Function", "AsyncFunction", "GeneratorFunction", "AsyncGeneratorFunction", "constructor", "Worker", "SharedWorker", "Blob", "Bun", "Deno",
  "runInContext", "runInNewContext", "runInThisContext", "compileFunction", "Script", "SourceTextModule", "_compile", "getBuiltinModule",
]);
// or names a timer in any way but a direct call with a function written there or a plain name,
const TIMERS = new Set(["setTimeout", "setInterval"]);
// or writes the name of a module that runs code or writes files that can then be loaded, or of a path
// below it,
const RUNNER_MODULE_RE = /^(?:(?:node:)?(?:child_process|vm|worker_threads|module|cluster|inspector|repl|fs)|fs-extra|graceful-fs|execa|zx|cross-spawn|shelljs|tinyexec|node-pty|vm2|isolated-vm)(?:\/.*)?$/;
// or writes a text with a flag by which node runs a text, or with the address of a script. It also can
// when it loads a module whose name is not written out.
const RUN_FLAG_RE = /(?:^|[\s"'])(?:-e|-p|-pe|--eval|--print)(?=$|[\s="'])/;
const SCRIPT_ADDRESS_RE = /(?<![a-z0-9+.-])data:\s*(?:text\/|application\/)/i;
// An address whose type is put in: at the start of the text or after a flag, and followed by a type,
// by `,` or `;`, or by nothing. `\u0000` stands for a value that is put in.
const PUT_IN_ADDRESS_RE = /(?:^\s*|--[a-z-]+(?:=|\s+)["']?)data:\s*\u0000+(?:$|\s*(?:[,;]|text\/|application\/))/i;

// A call loads a module when its callee is `import` or ends in one of these words: `require`,
// `x.require`, a bundle's `__require`, `loader.import`.
const LOADER_WORDS = "(?:require|import)";
const LOADER_NAME_RE = new RegExp(`${LOADER_WORDS}$`);
// A pattern can end in a text in quotes only right after one of these.
const MODULE_ANCHOR_RE = new RegExp(`(?:from|import|${LOADER_WORDS}\\()$`);

const RELATIVE_RE = /^\.\.?\//;

function scriptKind(ts, rel) {
  const ending = rel.slice(rel.lastIndexOf(".") + 1).toLowerCase();
  if (ending === "tsx") return ts.ScriptKind.TSX;
  if (ending === "jsx") return ts.ScriptKind.JSX;
  if (ending === "js" || ending === "mjs" || ending === "cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Brackets or a type around an expression: what stands inside is the same value. */
const isWrapper = (ts, node) =>
  ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isExpressionWithTypeArguments(node);

/** `node` without the brackets and types around it. */
function withoutTypes(ts, node) {
  let at = node;
  while (isWrapper(ts, at)) at = at.expression;
  return at;
}

/** `node` without the brackets, types and commas around it: `(0, x)`, `x as T`, `x!`, `x<T>`. */
function unwrapped(ts, node) {
  let inner = node;
  for (;;) {
    if (isWrapper(ts, inner)) inner = inner.expression;
    else if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.CommaToken) inner = inner.right;
    else return inner;
  }
}

/** The last name of what is called or read: `f`, `a.f`, `a?.f`, `a["f"]`, `this.#f` (without `#`). */
function lastName(ts, node) {
  const inner = unwrapped(ts, node);
  if (ts.isIdentifier(inner)) return inner.text;
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text.replace(/^#/, "");
  const key = ts.isElementAccessExpression(inner) ? unwrapped(ts, inner.argumentExpression) : null;
  return key && ts.isStringLiteralLike(key) ? key.text : null;
}

/**
 * The one reading of a call that loads a module. Null for any other node. `name` is the module name
 * where the first argument is a text, else null; `written` says that this text stands there as it
 * is, with brackets and types around it at most.
 */
function loaderCall(ts, node) {
  if (!ts.isCallExpression(node)) return null;
  if (node.expression.kind !== ts.SyntaxKind.ImportKeyword && !LOADER_NAME_RE.test(lastName(ts, node.expression) ?? "")) return null;
  const [given] = node.arguments;
  const value = given && unwrapped(ts, given);
  const name = value && ts.isStringLiteralLike(value) ? value.text : null;
  return { name, written: name !== null && ts.isStringLiteralLike(withoutTypes(ts, given)) };
}

/** A text of the code: a string, a piece of a template, a pattern, or the text between tags. */
const isText = (ts, node) =>
  ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isRegularExpressionLiteral(node) || ts.isJsxText(node);

const isPlus = (ts, node) => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** The expression whose text `node` is a piece of: the template and the `+` around it. */
function textRoot(ts, node) {
  let at = node;
  while (isWrapper(ts, at.parent) || isPlus(ts, at.parent) || ts.isTemplateExpression(at.parent) || ts.isTemplateSpan(at.parent)) at = at.parent;
  return at;
}

/** What `root` writes, as far as it is written out: each value that is put in stands as one `\u0000`. */
function writtenText(ts, root) {
  let out = "";
  const open = [root];
  while (open.length > 0) {
    // A text that is written stands in the list as it is; an expression is taken apart.
    const next = open.pop();
    if (typeof next === "string") {
      out += next;
      continue;
    }
    const at = unwrapped(ts, next);
    if (ts.isStringLiteralLike(at)) out += at.text;
    else if (isPlus(ts, at)) open.push(at.right, at.left);
    else if (ts.isTemplateExpression(at)) {
      for (const span of [...at.templateSpans].reverse()) open.push(span.literal.text, span.expression);
      open.push(at.head.text);
    } else out += "\u0000";
  }
  return out;
}

/** Visits `roots` and every node below them. It keeps a stack of its own: a long chain of calls is deeper than the call stack. */
function walk(ts, roots, visit) {
  const open = [...roots].reverse();
  while (open.length > 0) {
    const node = open.pop();
    if (visit(node) === false) continue;
    const children = [];
    ts.forEachChild(node, (child) => void children.push(child));
    while (children.length > 0) open.push(children.pop());
  }
}

const isMember = (ts, node) => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

/** The call whose callee `node` names right there: `f(…)`, `a.f(…)`, `(0, a["f"])(…)`. Else null. */
function callOf(ts, node) {
  let at = node;
  const isLastAfterComma = () => ts.isBinaryExpression(at.parent) && at.parent.operatorToken.kind === ts.SyntaxKind.CommaToken && at.parent.right === at;
  const outward = () => {
    while (isWrapper(ts, at.parent) || isLastAfterComma()) at = at.parent;
  };
  outward();
  const owner = at.parent;
  if ((ts.isPropertyAccessExpression(owner) && owner.name === at) || (ts.isElementAccessExpression(owner) && owner.argumentExpression === at)) at = owner;
  outward();
  return ts.isCallExpression(at.parent) && at.parent.expression === at ? at.parent : null;
}

/** The name a node writes: a name, a private one (without `#`), or a text of its own. Else null. */
function writtenName(ts, node) {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  return ts.isPrivateIdentifier(node) ? node.text.slice(1) : null;
}

/**
 * The one reading of a timer, for a node that writes its name: the file counts unless that is a
 * direct call whose first argument is written as a function or a plain name, with brackets and types
 * around it at most.
 */
function timerCounts(ts, node) {
  if (!TIMERS.has(writtenName(ts, node))) return false;
  const given = callOf(ts, node)?.arguments[0];
  if (!given) return true;
  const value = withoutTypes(ts, given);
  return !(ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isIdentifier(value));
}

/** The place of what stands inside the delimiters of a text. */
function inside(ts, sf, node) {
  if (ts.isJsxText(node)) return [node.pos, node.end];
  const start = node.getStart(sf);
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) return [start + 1, node.end - 2];
  if (ts.isRegularExpressionLiteral(node)) return [start + 1, start + node.text.lastIndexOf("/")];
  return [start + 1, node.end - 1];
}

function followsModuleWord(code, quote) {
  let at = quote;
  while (at > 0 && /\s/.test(code[at - 1])) at -= 1;
  return MODULE_ANCHOR_RE.test(code.slice(Math.max(0, at - 8), at));
}

/** `code` with the places `spans` made blank; the ends of lines stay. */
function blanked(code, spans) {
  let out = "";
  let at = 0;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    out += code.slice(at, start) + code.slice(start, end).replace(/[^\r\n]/g, " ");
    at = end;
  }
  return out + code.slice(at);
}

/** The module name of `import a = require("…")`, also of a type. */
function requiredName(ts, node) {
  if (!ts.isImportEqualsDeclaration(node) || !ts.isExternalModuleReference(node.moduleReference)) return null;
  const name = node.moduleReference.expression;
  return name && ts.isStringLiteralLike(name) ? name.text : null;
}

/**
 * The relative module that `node` is, or reads a member of: a name that an import bound (`a`,
 * `a.b`, `a["b"]`), or a file loaded right there (`require("./a")`, `await import("./a")`).
 */
function importOf(ts, bound, node) {
  let at = unwrapped(ts, node);
  while (isMember(ts, at) || ts.isAwaitExpression(at)) at = unwrapped(ts, at.expression);
  if (ts.isIdentifier(at)) return bound.get(at.text);
  const name = loaderCall(ts, at)?.name ?? "";
  return RELATIVE_RE.test(name) ? name : undefined;
}

/** The names that a declaration of variables binds: `a`, or those taken out of it (`{ a, b: { c } }`). */
const namesOf = (ts, name) => (ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((e) => (ts.isBindingElement(e) ? namesOf(ts, e.name) : [])));

/**
 * The names that `import … from "./…"` and `import … = require("./…")` bind, without those of types,
 * each with its module name, and the names given at the top of the file to one of these or to a member.
 */
function relativeImports(ts, sf) {
  const bound = new Map();
  // An import is bound before any statement runs, wherever it stands.
  for (const statement of sf.statements) {
    const required = statement.isTypeOnly ? null : requiredName(ts, statement);
    if (required !== null && RELATIVE_RE.test(required)) bound.set(statement.name.text, required);
    if (!ts.isImportDeclaration(statement) || !RELATIVE_RE.test(statement.moduleSpecifier.text ?? "")) continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const named = clause.namedBindings;
    const names = [clause.name, ...(!named ? [] : ts.isNamespaceImport(named) ? [named.name] : named.elements.filter((e) => !e.isTypeOnly).map((e) => e.name))];
    for (const name of names) if (name) bound.set(name.text, statement.moduleSpecifier.text);
  }
  for (const statement of sf.statements) {
    // `import a = b.c`
    if (ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly && !ts.isExternalModuleReference(statement.moduleReference)) {
      let first = statement.moduleReference;
      while (ts.isQualifiedName(first)) first = first.left;
      if (bound.has(first.text)) bound.set(statement.name.text, bound.get(first.text));
    }
    for (const declaration of ts.isVariableStatement(statement) ? statement.declarationList.declarations : []) {
      const from = declaration.initializer && importOf(ts, bound, declaration.initializer);
      if (from !== undefined) for (const name of namesOf(ts, declaration.name)) bound.set(name, from);
    }
  }
  return bound;
}

function readTree(ts, sf, code) {
  const modules = [];
  const ports = [];
  const reexports = [];
  const shown = [];
  const seen = new Set();
  const typeReexports = [];
  const imported = relativeImports(ts, sf);
  let env = false;
  let runsText = false;

  const moduleName = (node) => {
    if (!node) return;
    const inner = unwrapped(ts, node);
    if (ts.isStringLiteralLike(inner)) modules.push(inner.text);
  };
  // `export … from "./…"`, and `export` of a name that an import of a relative file bound. Only an
  // export at the top of the file is one: inside a namespace or a module declaration it is not.
  const reexport = (node, from) => {
    if (ts.isSourceFile(node.parent) && from !== undefined && RELATIVE_RE.test(from)) reexports.push(from);
  };

  const isExported = (node) => (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

  walk(ts, [sf], (node) => {
    if (ts.isImportDeclaration(node)) moduleName(node.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(node)) {
      const required = requiredName(ts, node);
      if (required !== null) modules.push(required);
      // `export import a = require("./…")`, `export import a = b.c`.
      if (isExported(node)) reexport(node, imported.get(node.name.text));
    }
    // `export const a = b`, of an import.
    else if (ts.isVariableStatement(node) && isExported(node)) {
      for (const declaration of node.declarationList.declarations) if (declaration.initializer) reexport(node, importOf(ts, imported, declaration.initializer));
    }
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) moduleName(node.argument.literal);
    else if (ts.isExportDeclaration(node)) {
      moduleName(node.moduleSpecifier);
      const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : null;
      const onlyTypes = node.isTypeOnly || (named !== null && named.length > 0 && named.every((e) => e.isTypeOnly));
      if (onlyTypes) typeReexports.push([node.getStart(sf), node.end]);
      else {
        if (node.moduleSpecifier) reexport(node, node.moduleSpecifier.text);
        else for (const e of named ?? []) if (!e.isTypeOnly) reexport(node, imported.get((e.propertyName ?? e.name).text));
      }
    } else if (ts.isExportAssignment(node)) reexport(node, importOf(ts, imported, node.expression));
    else if (ts.isCallExpression(node)) {
      const load = loaderCall(ts, node);
      if (load) {
        if (load.name !== null) modules.push(load.name);
        if (!load.written) runsText = true;
      }
    } else if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
      const of = lastName(ts, node.expression);
      if (of === "ctx") ports.push(node.name.text);
      if (of === "process" && node.name.text === "env") env = true;
    }
    if (RUNNER_NAMES.has(writtenName(ts, node)) || timerCounts(ts, node)) runsText = true;
    if (isText(ts, node)) {
      const [start, end] = inside(ts, sf, node);
      const written = !ts.isJsxText(node) && !ts.isRegularExpressionLiteral(node);
      // A name is a whole text; a flag or an address may stand in a piece of a template.
      const whole = ts.isStringLiteralLike(node);
      if (whole && RUNNER_MODULE_RE.test(node.text)) runsText = true;
      if (written && RUN_FLAG_RE.test(node.text)) runsText = true;
      // An address may be written in pieces, so the whole that a piece belongs to is matched, once.
      const root = written ? textRoot(ts, node) : null;
      if (root !== null && !seen.has(root)) {
        seen.add(root);
        const text = writtenText(ts, root);
        if (SCRIPT_ADDRESS_RE.test(text) || PUT_IN_ADDRESS_RE.test(text)) runsText = true;
      }
      if (!(ts.isStringLiteral(node) && followsModuleWord(code, start - 1))) shown.push([start, end]);
    }
    return true;
  });

  // The pattern for what a file exports from does not know a list that holds types only.
  return { text: runsText ? code : blanked(code, shown), modules, ports, env, reexports, reexportText: blanked(code, typeReexports), everyText: runsText };
}

/**
 * The reading of the file `rel`, whose text without comments is `code`:
 *   text       `code` with the inside of every text that is only shown made blank;
 *   modules    the module names of `import`, `export … from`, `require(…)` and `import(…)`;
 *   ports      the names read as `ctx.<name>`;
 *   env        whether the environment of the process is read;
 *   reexports  the relative module names the file exports from, as the tree shows them;
 *   reexportText  `code` with every export that holds types only made blank;
 *   everyText  whether every text of the file is read.
 * A file that the parser cannot read is read as its text: `text` is `code`, the lists are empty and
 * `everyText` is true. So is every file in a run without the parser package, which a connector's own
 * run may be.
 */
export function readSource(rel, code) {
  let ts = null;
  let sf = null;
  try {
    ts = loadTypeScriptParser();
    sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, scriptKind(ts, rel));
  } catch {
    // No parser package, or a file nested so deep that the parser runs out of stack.
  }
  if (sf === null || (sf.parseDiagnostics ?? []).length > 0) return { text: code, modules: [], ports: [], env: false, reexports: [], reexportText: code, everyText: true };
  return readTree(ts, sf, code);
}
