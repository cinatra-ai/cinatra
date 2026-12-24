// Static path values: which file system paths a TypeScript/JavaScript file
// builds, read from its structure (cinatra#4853). Nothing is run and no type
// checker is used. `placesBuilt` gives the places a file enters below one
// top-level folder of the repository; the caller names the folder.
//
// A VALUE is the list of what an expression can be: strings, arrays, objects,
// functions, and the modules the reader knows. Text that cannot be known is the
// one character ANY, so `join(ROOT, "x", name)` is the repository's `x/<ANY>`.
// Two folders are characters of their own: REPO is the repository root (from
// `__dirname`, `__filename` and `import.meta`), CWD the working directory
// (`process.cwd()`, `resolve` of a relative path, and a relative path handed to
// a file system call).
//
// What is followed: see "The path forms" in scripts/audit/extension-coupling-gates.md
// (section "Core tests read no pack tree"). A form that is not followed gives
// ANY, never a guess.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const ANY = "\u0001";
const REPO = "\u0002";
const CWD = "\u0003";
/** The most alternatives one expression keeps; past it a joined part reads as unknown. */
const MAX_ALTERNATIVES = 2000;
/** The deepest chain of calls that is followed. */
const MAX_CALLS = 6;

const unknown = [ANY];
const isText = (atom) => typeof atom === "string";
/** The text of a value; text that is no path (a line break, more than 400 characters) and any other value is unknown. */
const textOf = (atom) => (isText(atom) && atom.length <= 400 && !atom.includes("\n") ? atom : ANY);
const unique = (atoms) => [...new Set(atoms)];

// The functions of node:fs whose FIRST argument is a path, and those whose
// second argument is one too. Contents and options are never paths.
const FILE_CALLS = new Set(
  ("access appendFile chmod copyFile cp createReadStream createWriteStream exists lstat mkdir open opendir readFile readdir readlink realpath " +
    "rename rm rmdir stat truncate unlink utimes writeFile").split(" ").flatMap((name) => [name, `${name}Sync`]),
);
const TWO_PATH_CALLS = new Set(["copyFile", "cp", "rename"].flatMap((name) => [name, `${name}Sync`]));
// The modules the reader knows, by what their members are.
const KNOWN_MODULES = new Map([
  ["path", "path"], ["path/posix", "path"], ["fs", "fs"], ["fs/promises", "fs"], ["url", "url"], ["module", "module"],
]);
/** Text after which the working directory of a test is not the one it started in, and text that replaces node:fs. */
const MOVES_CWD = /\bchdir\s*\(|\bspyOn\(\s*(?:globalThis\s*\.\s*)?process\s*,\s*["']cwd["']|\bprocess\s*\.\s*cwd\s*=[^=]|\bstubGlobal\(\s*["']process["']|\bdefineProperty\(\s*process\s*,\s*["']cwd["']|\bmock\(\s*["'](?:node:)?process["']/;
const MOCKS_FS = /\b(?:mock|doMock)\(\s*["'](?:node:)?fs(?:\/promises)?["']/;
/** Calls that change the list or object they are called on. */
const CHANGING_CALLS = new Set(["push", "unshift", "pop", "shift", "splice", "sort", "reverse", "fill", "add", "delete", "clear", "set"]);
const MODULE_CALLS = new Set(["mock", "doMock", "unmock", "doUnmock", "importActual", "importMock", "requireActual", "requireMock"]);
const ELEMENT_CALLS = new Set(["map", "forEach", "filter", "flatMap", "some", "every", "find"]);

/** The path with `.`, `..` and doubled separators resolved. An unknown part swallows the `..` after it; a `..` above CWD stays. */
export function normalizePath(text) {
  const out = [];
  const absolute = /^[/\\]/.test(text);
  for (const part of text.split(/[/\\]+/)) {
    if (part === "" || part === ".") continue;
    const top = out[out.length - 1];
    if (part !== "..") out.push(part);
    else if (top === undefined) { if (!absolute) out.push(part); }
    else if (top === ".." || top === CWD) out.push(part);
    else if (top.includes(ANY)) out[out.length - 1] = ANY;
    else if (top === REPO) out[0] = ANY;
    else out.pop();
  }
  return (absolute ? "/" : "") + out.join("/");
}

/** The path normalized as node does it for `join`, `normalize` and an address: a trailing separator stays. */
const keepingEnd = (text) => {
  const path = normalizePath(text);
  return /[/\\]$/.test(text) && !path.endsWith("/") ? `${path}/` : path;
};

/** Every text of `left` followed by every text of `right`. */
function concat(left, right) {
  let [a, b] = [unique(left.map(textOf)), unique(right.map(textOf))];
  if (a.length * b.length > MAX_ALTERNATIVES) { if (a.length > b.length) a = unknown; else b = unknown; }
  return unique(a.flatMap((x) => b.map((y) => x + y)));
}

const joinPaths = (parts) =>
  (parts.length ? parts.map((p) => p.map(textOf)).reduce((acc, p) => unique(concat(acc.map((a) => (a === "" ? "" : `${a}/`)), p))).map(keepingEnd) : unknown);

function resolvePaths(parts) {
  let acc = [`/${CWD}`];
  for (const part of parts) {
    const texts = unique(part.map(textOf));
    const rooted = texts.filter((t) => /^[/\u0001]/.test(t));
    const relative = texts.filter((t) => !/^[/\u0001]/.test(t));
    acc = unique([...rooted, ...(relative.length ? concat(concat(acc, ["/"]), relative) : [])]);
  }
  return acc.map(normalizePath);
}

const parentOf = (path) => normalizePath(`${path}/..`);
const elementsOf = (value) => value.flatMap((atom) => (atom.arr ? atom.arr.flat() : [ANY]));
/** The items of a spread: those of one known list, in their order, else one unknown item. */
const spreadOf = (value) => (value.length === 1 && value[0].arr ? value[0].arr : [unknown]);
const isFunctionLike = (node) => ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node);

function unwrap(node) {
  while (
    ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) || ts.isAwaitExpression(node)
  ) node = node.expression;
  return node;
}

/** The last name a call is made by: `readFileSync` for `fs.readFileSync(...)` and `readFileSync(...)`. */
function calledName(call) {
  const callee = unwrap(call.expression);
  return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
}

/**
 * A reader over one repository tree.
 * `folder`: the top-level folder whose entries are places; `parse(rel, text)`:
 * the parsed source file; `isHelper(rel)`: whether the functions of that file
 * and its exported constants are read when another file uses them. What any
 * other module exports is unknown.
 */
export function createPathReader({ root, folder, parse, isHelper }) {
  const files = new Map();

  function load(rel) {
    if (files.has(rel)) return files.get(rel);
    const abs = join(root, rel);
    let file = null;
    if (existsSync(abs) && statSync(abs).isFile()) {
      const text = readFileSync(abs, "utf8");
      file = { rel, text, sf: null, memo: new Map(), scopes: new Map(), assigned: null, changed: null, names: null };
      files.set(rel, file);
      file.sf = parse(rel, text);
    }
    files.set(rel, file);
    return file;
  }

  /** The test helper a relative or `@/` module name of `file` points at, or null. */
  function moduleFile(file, name) {
    const base = name.startsWith("@/") ? `src/${name.slice(2)}` : /^\.\.?\//.test(name) ? normalizePath(`${file.rel}/../${name}`) : null;
    if (base === null || base.startsWith("..") || base.split("/")[0] === folder) return null;
    const stem = base.replace(/\.[cm]?jsx?$/, "");
    for (const rel of [base, ...[".ts", ".tsx", ".mts", ".mjs", ".js", "/index.ts", "/index.tsx", "/index.mjs"].flatMap((e) => [base + e, stem + e])]) {
      if (!/\.[cm]?[jt]sx?$/.test(rel) || !existsSync(join(root, rel)) || !statSync(join(root, rel)).isFile()) continue;
      return isHelper(rel) ? load(rel) : null;
    }
    return null;
  }

  // ---- names ---------------------------------------------------------------

  function declaredIn(file, scope) {
    if (file.scopes.has(scope)) return file.scopes.get(scope);
    const names = new Map();
    const bind = (name, decl) => {
      if (ts.isIdentifier(name)) names.set(name.text, decl);
      else for (const el of name.elements) if (ts.isBindingElement(el)) bind(el.name, el);
    };
    const statement = (s) => {
      if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) bind(d.name, d);
      else if (ts.isFunctionDeclaration(s) && s.name) names.set(s.name.text, s);
      else if (ts.isImportDeclaration(s) && s.importClause) {
        const { name, namedBindings } = s.importClause;
        if (name) names.set(name.text, s.importClause);
        if (namedBindings && ts.isNamespaceImport(namedBindings)) names.set(namedBindings.name.text, namedBindings);
        else if (namedBindings) for (const el of namedBindings.elements) names.set(el.name.text, el);
      }
    };
    if (ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)) scope.statements.forEach(statement);
    else if (isFunctionLike(scope) || ts.isConstructorDeclaration(scope) || ts.isAccessor(scope)) for (const p of scope.parameters) bind(p.name, p);
    else if (ts.isCatchClause(scope) && scope.variableDeclaration) bind(scope.variableDeclaration.name, scope.variableDeclaration);
    else if ((ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) && scope.initializer && ts.isVariableDeclarationList(scope.initializer)) {
      for (const d of scope.initializer.declarations) bind(d.name, d);
    }
    file.scopes.set(scope, names);
    return names;
  }

  function declarationOf(file, identifier) {
    for (let scope = identifier.parent; scope; scope = scope.parent) {
      const decl = declaredIn(file, scope).get(identifier.text);
      if (decl) return decl;
    }
    return null;
  }

  function indexNames(file) {
    file.assigned = new Map(); // name -> its later assignments; one without `right` sets something unknown
    file.changed = new Map(); // name -> the places where the list or object it holds is changed
    file.names = new Map();
    const note = (map, name, entry) => map.set(name, [...(map.get(name) ?? []), entry]);
    const setUnknown = (node) => {
      if (ts.isIdentifier(node)) note(file.assigned, node.text, { left: node });
      else ts.forEachChild(node, setUnknown);
    };
    /** `list` for `list` and `box` for `box.dirs.a`: the name at the front. */
    const front = (node) => {
      for (node = unwrap(node); ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node); ) node = unwrap(node.expression);
      return ts.isIdentifier(node) ? node : null;
    };
    const visit = (node) => {
      if (ts.isIdentifier(node)) file.names.set(node.text, (file.names.get(node.text) ?? 0) + 1);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const { left, right, operatorToken: { kind } } = node;
        const plain = [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken].includes(kind);
        if (ts.isIdentifier(left)) note(file.assigned, left.text, { left, right: plain ? right : undefined });
        else if (ts.isArrayLiteralExpression(left) || ts.isObjectLiteralExpression(left)) setUnknown(left);
        else if (front(left)) note(file.changed, front(left).text, front(left));
      }
      if (ts.isForOfStatement(node) && ts.isIdentifier(node.initializer)) setUnknown(node.initializer);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && CHANGING_CALLS.has(node.expression.name.text)) {
        const name = front(node.expression.expression);
        if (name) note(file.changed, name.text, name);
      }
      ts.forEachChild(node, visit);
    };
    visit(file.sf);
  }

  // ---- values --------------------------------------------------------------

  const running = new Map(); // declarations being read: decl -> what is known so far
  let cutShort = 0; // how often a value was cut short (a running declaration, the call limit): such a value is not kept

  function valueOf(node, at) {
    node = unwrap(node);
    const memo = at.env ? (at.memo ??= new Map()) : at.file.memo;
    if (memo.has(node)) return memo.get(node);
    const before = cutShort;
    const value = read(node, at);
    if (cutShort === before) memo.set(node, value);
    return value;
  }

  function read(node, at) {
    if (ts.isStringLiteralLike(node)) return [textOf(node.text)];
    if (ts.isTemplateExpression(node)) {
      return node.templateSpans.reduce((acc, s) => concat(concat(acc, valueOf(s.expression, at)), [s.literal.text]), [node.head.text]);
    }
    if (ts.isIdentifier(node)) return readName(node, at);
    if (ts.isConditionalExpression(node)) return unique([...valueOf(node.whenTrue, at), ...valueOf(node.whenFalse, at)]);
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken) return concat(valueOf(node.left, at), valueOf(node.right, at));
      if (op === ts.SyntaxKind.EqualsToken) return valueOf(node.right, at);
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return valueOf(node.right, at);
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
        return unique([...valueOf(node.left, at), ...valueOf(node.right, at)]);
      }
      return unknown;
    }
    if (ts.isArrayLiteralExpression(node)) {
      const items = [];
      for (const el of node.elements) {
        if (ts.isSpreadElement(el)) items.push(...spreadOf(valueOf(el.expression, at)));
        else items.push(valueOf(el, at));
      }
      return [{ arr: items }];
    }
    if (ts.isObjectLiteralExpression(node)) {
      const obj = new Map();
      for (const p of node.properties) {
        if (ts.isSpreadAssignment(p)) for (const a of valueOf(p.expression, at)) if (a.obj) for (const [k, v] of a.obj) obj.set(k, v);
        if (!p.name) continue;
        const keys = ts.isComputedPropertyName(p.name) ? valueOf(p.name.expression, at).map(textOf) : [p.name.text];
        const key = keys.length === 1 ? keys[0] : ANY;
        if (ts.isPropertyAssignment(p)) obj.set(key, valueOf(p.initializer, at));
        else if (ts.isShorthandPropertyAssignment(p)) obj.set(key, readName(p.name, at));
        else if (ts.isMethodDeclaration(p)) obj.set(key, [{ fn: p, at }]);
      }
      return [{ obj }];
    }
    if (isFunctionLike(node)) return [{ fn: node, at }];
    if (ts.isPropertyAccessExpression(node)) return readProperty(node, at);
    if (ts.isElementAccessExpression(node)) {
      // By a known name or number: that element. By an unknown one: every element.
      const keys = ts.isNumericLiteral(node.argumentExpression) ? [node.argumentExpression.text] : valueOf(node.argumentExpression, at).map(textOf);
      const pick = (every, one) => (keys.some((k) => k.includes(ANY)) ? every : keys.flatMap((k) => one(k) ?? unknown));
      return unique(
        valueOf(node.expression, at).flatMap((a) => {
          if (a.arr) return pick(a.arr.flat(), (k) => (/^\d+$/.test(k) ? a.arr[k] : undefined));
          return a.obj ? pick([...a.obj.values()].flat(), (k) => a.obj.get(k)) : unknown;
        }),
      );
    }
    if (ts.isNewExpression(node)) {
      const name = calledName(node);
      const args = node.arguments ?? [];
      if (name === "URL" && args.length === 2) {
        const bases = valueOf(args[1], at).map(textOf);
        return unique(valueOf(args[0], at).map(textOf).flatMap((s) => bases.map((b) => (/^[/\u0001]|^[a-z][a-z0-9+.-]*:/i.test(s) ? s : keepingEnd(`${b.endsWith("/") ? b : `${b}/../`}${s}${/(?:^|\/)\.\.?$/.test(s) ? "/" : ""}`)))));
      }
      if (name === "URL" && args.length === 1) return valueOf(args[0], at).map((a) => textOf(a).replace(/^file:\/\//, ""));
      if (name === "Set" && args.length === 1) return valueOf(args[0], at);
      return unknown;
    }
    if (ts.isCallExpression(node)) return readCall(node, at);
    return unknown;
  }

  function readName(node, at) {
    const { file } = at;
    const decl = declarationOf(file, node);
    if (!decl) {
      if (node.text === "__dirname") return [`/${parentOf(`${REPO}/${file.rel}`)}`];
      if (node.text === "__filename") return [`/${REPO}/${file.rel}`];
      return unknown;
    }
    if (!file.assigned) indexNames(file);
    if (ts.isParameter(decl) && (file.assigned.get(node.text) ?? []).some((a) => declarationOf(file, a.left) === decl)) return unknown; // set again in the function
    for (let env = at.env; env; env = env.outer) if (env.values.has(decl)) return env.values.get(decl);
    if (running.has(decl)) { cutShort += 1; return running.get(decl); }
    running.set(decl, []);
    try {
      return readDeclaration(decl, node, at);
    } finally {
      running.delete(decl);
    }
  }

  function readDeclaration(decl, node, at) {
    const { file } = at;
    if (ts.isFunctionDeclaration(decl)) return [{ fn: decl, at }];
    if (ts.isImportSpecifier(decl)) return fromModule(file, decl.parent.parent.parent.moduleSpecifier.text, (decl.propertyName ?? decl.name).text);
    if (ts.isImportClause(decl)) return fromModule(file, decl.parent.moduleSpecifier.text, "default");
    if (ts.isNamespaceImport(decl)) return moduleValue(file, decl.parent.parent.moduleSpecifier.text);
    if (ts.isParameter(decl)) return readParameter(decl, at);
    if (ts.isBindingElement(decl)) return readBinding(decl, at);
    if (!ts.isVariableDeclaration(decl)) return unknown;
    let value = initialOf(decl, at);
    if (!(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const)) {
      if (!file.assigned) indexNames(file);
      if (file.assigned.has(node.text)) value = value.filter((a) => a !== ""); // `let dir = "";`, a placeholder until it is set
      running.set(decl, value);
      for (const a of file.assigned.get(node.text) ?? []) {
        if (declarationOf(file, a.left) === decl) value = unique([...value, ...(a.right ? valueOf(a.right, at) : unknown)]);
      }
      if (value.includes(ANY)) value = unknown; // set to something unknown (a temporary folder): where it points is unknown
    }
    if (!file.changed) indexNames(file);
    if (value.some((a) => a.arr || a.obj) && (file.changed.get(node.text) ?? []).some((name) => declarationOf(file, name) === decl)) return unknown;
    return value.length ? value : unknown;
  }

  /** What a variable declaration starts with: its initializer, or the elements a `for ... of` hands it. */
  function initialOf(decl, at) {
    if (decl.initializer) return valueOf(decl.initializer, at);
    const loop = decl.parent.parent;
    return ts.isForOfStatement(loop) ? unique(elementsOf(valueOf(loop.expression, at))) : [];
  }

  function readBinding(el, at) {
    const holder = el.parent.parent;
    const whole = ts.isBindingElement(holder) ? readBinding(holder, at) : ts.isParameter(holder) ? readParameter(holder, at) : initialOf(holder, at);
    return takeBinding(el, whole, at);
  }

  function takeBinding(el, whole, at) {
    const values = whole.flatMap((a) => {
      if (ts.isArrayBindingPattern(el.parent)) return a.arr ? (a.arr[el.parent.elements.indexOf(el)] ?? []) : unknown;
      const key = (el.propertyName ?? el.name).text;
      return a.obj ? (a.obj.get(key) ?? []) : memberOf(a, key);
    });
    return unique([...values, ...(el.initializer ? valueOf(el.initializer, at) : [])]);
  }

  /** A parameter no call has bound: the element an array method or `each` hands it, else its default. */
  function readParameter(param, at) {
    for (let env = at.env; env; env = env.outer) if (env.values.has(param)) return env.values.get(param);
    const fn = param.parent;
    const index = fn.parameters.indexOf(param);
    const call = fn.parent;
    const fallback = param.initializer ? valueOf(param.initializer, at) : unknown;
    if (!call || !ts.isCallExpression(call) || !call.arguments.includes(fn)) return fallback;
    const callee = unwrap(call.expression);
    if (ts.isPropertyAccessExpression(callee) && ELEMENT_CALLS.has(callee.name.text) && index === 0) return unique(elementsOf(valueOf(callee.expression, at)));
    if (ts.isCallExpression(callee) && callee.arguments.length === 1) {
      const table = calledName(callee);
      const rows = table === "each" || table === "for" ? elementsOf(valueOf(callee.arguments[0], at)) : null;
      if (rows) return unique(rows.flatMap((r) => (r.arr && table === "each" ? (r.arr[index] ?? []) : index === 0 ? [r] : unknown)));
    }
    return fallback;
  }

  /** A member of a known module or of a test helper. */
  function memberOf(atom, name) {
    if (atom.module) {
      if (name === "default" || (atom.module === "path" && name === "posix") || (atom.module === "fs" && name === "promises")) return [atom];
      return atom.module === "path" && name === "sep" ? ["/"] : [{ call: `${atom.module}.${name}` }];
    }
    return atom.namespace ? exportOf(atom.namespace, name) : unknown;
  }

  function moduleValue(file, name) {
    const known = KNOWN_MODULES.get(name.replace(/^node:/, ""));
    if (known) return [{ module: known }];
    const target = moduleFile(file, name);
    return target ? [{ namespace: target }] : unknown;
  }

  const fromModule = (file, module, name) => moduleValue(file, module).flatMap((a) => memberOf(a, name));

  /** The value a test helper exports under `name`. */
  function exportOf(file, name, seen = new Set()) {
    if (seen.has(file)) return unknown;
    seen.add(file);
    const at = { file, env: null };
    for (const s of file.sf.statements) {
      if (ts.isExportAssignment(s) && name === "default") return valueOf(s.expression, at);
      if (ts.isExportDeclaration(s) && s.exportClause && ts.isNamedExports(s.exportClause)) {
        const el = s.exportClause.elements.find((e) => e.name.text === name);
        if (!el) continue;
        const local = (el.propertyName ?? el.name).text;
        if (!s.moduleSpecifier) return declaredValue(file, local);
        const target = moduleFile(file, s.moduleSpecifier.text);
        return target ? exportOf(target, local, seen) : unknown;
      }
    }
    const own = declaredIn(file, file.sf).get(name);
    if (own) return declaredValue(file, name);
    for (const s of file.sf.statements) {
      if (!ts.isExportDeclaration(s) || s.exportClause || !s.moduleSpecifier) continue;
      const target = moduleFile(file, s.moduleSpecifier.text);
      const value = target ? exportOf(target, name, seen) : unknown;
      if (value !== unknown) return value;
    }
    return unknown;
  }

  function declaredValue(file, name) {
    const decl = declaredIn(file, file.sf).get(name);
    if (!decl) return unknown;
    if (running.has(decl)) { cutShort += 1; return running.get(decl); }
    running.set(decl, []);
    try {
      return readDeclaration(decl, { text: name }, { file, env: null });
    } finally {
      running.delete(decl);
    }
  }

  function readProperty(node, at) {
    const name = node.name.text;
    if (ts.isMetaProperty(node.expression)) {
      if (name === "url" || name === "filename") return [`/${REPO}/${at.file.rel}`];
      return name === "dirname" ? [parentOf(`/${REPO}/${at.file.rel}`)] : unknown;
    }
    return unique(
      valueOf(node.expression, at).flatMap((a) => {
        if (isText(a)) return ["pathname", "href"].includes(name) ? [a] : unknown;
        return a.obj ? (a.obj.get(name) ?? unknown) : memberOf(a, name);
      }),
    );
  }

  const argumentsOf = (call, at) =>
    call.arguments.flatMap((a) => (ts.isSpreadElement(a) ? spreadOf(valueOf(a.expression, at)) : [valueOf(a, at)]));

  /** Node's own `require`, not a name the file declares. */
  const isRequire = (node, at) => ts.isIdentifier(node) && node.text === "require" && !declarationOf(at.file, node);

  function readCall(call, at) {
    const callee = unwrap(call.expression);
    if (callee.kind === ts.SyntaxKind.ImportKeyword || isRequire(callee, at)) {
      return call.arguments.length ? valueOf(call.arguments[0], at).flatMap((s) => (isText(s) ? moduleValue(at.file, s) : unknown)) : unknown;
    }
    const name = calledName(call);
    if (ts.isPropertyAccessExpression(callee)) {
      const owner = unwrap(callee.expression);
      if (ts.isIdentifier(owner) && owner.text === "process" && name === "cwd") return [`/${CWD}`];
      if (ts.isIdentifier(owner) && ["Object", "Array"].includes(owner.text) && call.arguments.length) return (call.arguments.length === 1 ? ofObject(name, valueOf(call.arguments[0], at)) : unknown);
      const held = valueOf(owner, at);
      return unique(held.flatMap((a) => (isText(a) ? textMethod(name, a, call, at) : a.arr ? arrayMethod(name, a, call, at) : callAtoms(a.obj ? (a.obj.get(name) ?? unknown) : memberOf(a, name), call, at))));
    }
    return callAtoms(valueOf(callee, at), call, at);
  }

  function callAtoms(atoms, call, at) {
    return unique(
      atoms.flatMap((a) => {
        if (a.fn) return applyFunction(a, argumentsOf(call, at));
        if (!a.call || !call.arguments.length) return unknown;
        const args = argumentsOf(call, at);
        const first = args[0].map(textOf);
        switch (a.call) {
          case "path.join": return joinPaths(args);
          case "path.resolve": return resolvePaths(args);
          case "path.normalize": return first.map(keepingEnd);
          case "path.dirname": return first.map(parentOf);
          case "url.fileURLToPath":
          case "url.pathToFileURL": return first.map((t) => t.replace(/^file:\/\//, ""));
          case "fs.realpathSync":
          case "fs.realpath": return resolvePaths([first]);
          case "module.createRequire": return [{ requires: first }];
          default: return unknown;
        }
      }),
    );
  }

  function ofObject(method, value) {
    if (method === "from" || method === "freeze") return value;
    return value.flatMap((a) => {
      if (!a.obj) return unknown;
      if (method === "keys") return [{ arr: [...a.obj.keys()].map((k) => [k]) }];
      if (method === "values") return [{ arr: [...a.obj.values()] }];
      if (method === "entries") return [{ arr: [...a.obj].map(([k, v]) => [{ arr: [[k], v] }]) }];
      return unknown;
    });
  }

  function arrayMethod(name, atom, call, at) {
    if (name === "join") {
      const by = call.arguments.length ? valueOf(call.arguments[0], at) : [","];
      return atom.arr.length ? atom.arr.reduce((acc, item) => concat(concat(acc, by), item)) : [""];
    }
    if ((name === "map" || name === "flatMap") && call.arguments.length) {
      const fns = valueOf(call.arguments[0], at);
      const results = atom.arr.map((item) => unique(fns.flatMap((f) => (f.fn ? applyFunction(f, [item, unknown, unknown]) : unknown))));
      return [{ arr: name === "map" ? results : results.map((r) => elementsOf(r)) }];
    }
    return unknown;
  }

  function textMethod(name, text, call, at) {
    const args = call.arguments;
    if (name === "trim") return [text.trim()];
    if (name === "concat") return argumentsOf(call, at).reduce(concat, [text]);
    if ((name === "replace" || name === "replaceAll") && args.length === 2 && ts.isStringLiteralLike(args[1])) {
      if (ts.isStringLiteralLike(args[0])) return [text[name](args[0].text, args[1].text)];
      if (ts.isRegularExpressionLiteral(args[0]) && !/[\u0001-\u0003]/.test(text)) {
        const [, body, flags] = /^\/(.*)\/([a-z]*)$/s.exec(args[0].text);
        try { return [text.replace(new RegExp(body, flags), args[1].text)]; } catch { return unknown; }
      }
    }
    return unknown;
  }

  // ---- calls of the file's own functions -------------------------------------

  let depth = 0;
  let enters = new Map(); // function -> whether it enters the folder whatever it is called with
  const active = new Set(); // the functions being read: a recursive call is not followed again
  const results = new Map();

  const ids = new WeakMap(); // value part or function -> its number
  const numbers = new Map(); // what a value part holds, as text -> its number: two equal parts have one number
  let last = 0;

  function numberOf(thing) {
    if (ids.has(thing)) return ids.get(thing);
    ids.set(thing, 0); // a part that holds itself
    let text = null;
    if (thing.arr) text = `a${thing.arr.map(keyOf).join()}`;
    else if (thing.obj) text = `o${[...thing.obj].map(([k, v]) => `${JSON.stringify(k)}:${keyOf(v)}`).join()}`;
    else if (thing.fn) text = `f${numberOf(thing.fn)}/${thing.at.env ? numberOf(thing.at.env) : 0}`;
    else if (thing.values instanceof Map) text = `e${[...thing.values].map(([k, v]) => `${numberOf(k)}:${keyOf(v)}`).join()}/${thing.outer ? numberOf(thing.outer) : 0}`;
    else if (thing.call) text = `c${thing.call}`;
    else if (thing.module) text = `m${thing.module}`;
    else if (thing.requires) text = `r${keyOf(thing.requires)}`;
    let number = text === null ? undefined : numbers.get(text);
    if (number === undefined) {
      number = last += 1;
      if (text !== null) numbers.set(text, number);
    }
    ids.set(thing, number);
    return number;
  }
  const keyOf = (value) => value.map((a) => (isText(a) ? JSON.stringify(a) : numberOf(a))).join("|");
  /** One text per function (with the values it closes over) and argument values. */
  const callKey = (atom, args) => `${numberOf(atom)}(${args.map(keyOf).join()})`;

  function boundTo(atom, args) {
    const values = new Map();
    const bind = (name, value, at) => {
      for (const el of name.elements) {
        if (!ts.isBindingElement(el)) continue;
        const part = takeBinding(el, value, at);
        values.set(el, part.length ? part : unknown);
        if (!ts.isIdentifier(el.name)) bind(el.name, part, at);
      }
    };
    atom.fn.parameters.forEach((p, i) => {
      const value = p.dotDotDotToken ? [{ arr: args.slice(i) }] : (args[i] ?? (p.initializer ? valueOf(p.initializer, atom.at) : unknown));
      values.set(p, value);
      if (!ts.isIdentifier(p.name)) bind(p.name, value, atom.at);
    });
    return { file: atom.at.file, env: { values, outer: atom.at.env } };
  }

  function applyFunction(atom, args) {
    if (!atom.fn.body || active.has(atom.fn)) return unknown;
    const key = callKey(atom, args);
    if (results.has(key)) return results.get(key);
    if (depth >= MAX_CALLS) { cutShort += 1; return unknown; }
    const before = cutShort;
    const value = returnedBy(atom, args);
    if (cutShort === before) results.set(key, value);
    return value;
  }

  function returnedBy(atom, args) {
    depth += 1;
    active.add(atom.fn);
    try {
      const at = boundTo(atom, args);
      if (!ts.isBlock(atom.fn.body)) return valueOf(atom.fn.body, at);
      const out = [];
      const visit = (node) => {
        if (isFunctionLike(node)) return;
        if (ts.isReturnStatement(node) && node.expression) out.push(...valueOf(node.expression, at));
        ts.forEachChild(node, visit);
      };
      visit(atom.fn.body);
      return out.length ? unique(out) : unknown;
    } finally {
      active.delete(atom.fn);
      depth -= 1;
    }
  }

  // ---- places ----------------------------------------------------------------

  let moved = false; // whether the file read now, or a test helper behind it, moves or replaces the working directory
  const entersBy = { true: new Map(), false: new Map() };

  /** The place below the folder a path names: `folder[/<scope>[/<name>]]`, unknown parts as `*`; null outside it. */
  function placeOf(text, file) {
    if (moved && text.startsWith(`/${CWD}`)) return null;
    const parts = normalizePath(text).split("/").filter(Boolean);
    let at = 1;
    if (parts[0] === CWD) {
      while (parts[at] === "..") at += 1;
      // The working directory of a test is the root, or the test's own package (`packages/<name>`).
      if (at > 1 && !(file.rel.startsWith("packages/") && at === 3)) return null;
    } else if (parts[0] !== REPO) return null;
    if (!text.startsWith("/") || parts[at] !== folder) return null;
    return parts.slice(at, at + 3).map((p) => p.replaceAll(ANY, "*").replace(/\*+/g, "*")).join("/");
  }

  /** Every place the file enters, sorted: the paths its expressions build and the paths it loads or opens. */
  function placesBuilt(rel) {
    const file = load(rel);
    if (!file) return [];
    if (!file.names) indexNames(file);
    moved = usesText(rel, MOVES_CWD);
    enters = entersBy[moved];
    const mocksFs = MOCKS_FS.test(file.text);
    let places = new Set();
    let followed = new Set();
    const record = (texts, owner) => {
      let hit = false;
      for (const t of texts) {
        const place = isText(t) ? placeOf(t, owner) : null;
        if (place) { places.add(place); hit = true; }
      }
      return hit;
    };
    const loaded = (node, at) => {
      // A module name: relative to the file, or `@/` for `src/`.
      for (const s of valueOf(node, at)) {
        if (!isText(s)) continue;
        if (/^\.\.?\//.test(s)) record([`/${REPO}/${at.file.rel}/../${s}`], at.file);
        else if (s.startsWith("@/")) record([`/${REPO}/src/${s.slice(2)}`], at.file);
        else record([s], at.file);
      }
    };
    // A relative path given to a function of node:fs. An absolute one is a
    // finding as the path it is, wherever it goes.
    const opened = (call, at) => {
      if (mocksFs) return;
      const names = valueOf(call.expression, at).map((a) => (a.call?.startsWith("fs.") ? a.call.slice(3) : null));
      if (!names.some((n) => FILE_CALLS.has(n))) return;
      for (const value of argumentsOf(call, at).slice(0, names.some((n) => TWO_PATH_CALLS.has(n)) ? 2 : 1)) {
        record(value.filter((t) => isText(t) && !/^[/\u0001]/.test(t)).map((t) => `/${CWD}/${t}`), at.file);
      }
    };
    /** Reads the body of a function with its parameters bound. */
    const visitBody = (atom, args) => {
      depth += 1;
      active.add(atom.fn);
      try {
        visit(atom.fn.body, boundTo(atom, args));
      } finally {
        depth -= 1;
        active.delete(atom.fn);
      }
    };
    /** True when an argument carries the folder's name or a path of the repository into the function. */
    const carriesPath = (value) =>
      value.some((a) => (isText(a) ? a.includes(folder) || a.startsWith(`/${REPO}`) || a.startsWith(`/${CWD}`) : a.arr ? a.arr.some(carriesPath) : a.obj ? [...a.obj.values()].some(carriesPath) : false));
    /** True when the function enters the folder whatever it is called with. */
    const entersFolder = (atom) => {
      if (!enters.has(atom.fn)) {
        const outer = [places, followed];
        [places, followed] = [new Set(), new Set()];
        enters.set(atom.fn, false);
        visitBody(atom, []);
        enters.set(atom.fn, places.size > 0);
        [places, followed] = outer;
      }
      return enters.get(atom.fn);
    };
    // A call of the file's own function, or of a test helper's, is read with its
    // arguments when they or the function can lead into the folder.
    const follow = (call, at) => {
      for (const atom of valueOf(call.expression, at)) if (atom.fn) followOne(atom, argumentsOf(call, at));
      // A function handed over by name: `LIST.forEach(read)`, `it.each(LIST)("...", read)`.
      const callee = unwrap(call.expression);
      const each = ts.isCallExpression(callee) && ["each", "for"].includes(calledName(callee)) && callee.arguments.length === 1;
      const list = each ? callee.arguments[0] : ts.isPropertyAccessExpression(callee) && ELEMENT_CALLS.has(callee.name.text) ? callee.expression : null;
      const handed = call.arguments[each ? 1 : 0];
      if (!list || !handed || isFunctionLike(unwrap(handed))) return;
      const functions = valueOf(handed, at).filter((a) => a.fn);
      if (!functions.length) return;
      for (const element of elementsOf(valueOf(list, at))) {
        for (const atom of functions) followOne(atom, each && calledName(callee) === "each" && element.arr ? element.arr : [[element]]);
      }
    };
    const followOne = (atom, args) => {
      if (depth >= MAX_CALLS || !atom.fn.body || active.has(atom.fn)) return;
      if (atom.at.file === file && !args.some((v) => v.some((a) => a !== ANY && a !== ""))) return; // its body is read where it stands
      const key = callKey(atom, args);
      if (followed.has(key)) return;
      followed.add(key);
      if (args.some(carriesPath) || entersFolder(atom)) visitBody(atom, args);
    };
    const isNameOnly = (node) => {
      const p = node.parent;
      return (
        (ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isPropertyAssignment(p) && p.name === node) || ts.isImportSpecifier(p) || ts.isImportClause(p) ||
        ts.isNamespaceImport(p) || (ts.isBindingElement(p) && p.initializer !== node) || ((ts.isVariableDeclaration(p) || ts.isParameter(p) || isFunctionLike(p)) && p.name === node) || ts.isTypeNode(p)
      );
    };
    // A constant that is used further in the file is judged where it is used.
    const judgedAtUse = (node) => {
      let p = node.parent;
      while (p && unwrap(p) !== p) p = p.parent;
      if (!p || !ts.isVariableDeclaration(p) || !ts.isIdentifier(p.name) || !(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const)) return false;
      const exported = ts.isVariableStatement(p.parent.parent) && p.parent.parent.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      return !exported && (file.names.get(p.name.text) ?? 0) > 1;
    };
    function visit(node, at) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) loaded(node.moduleSpecifier, at);
        if (!node.exportClause || node.moduleSpecifier) return;
      }
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) loaded(node.argument.literal, at);
      if (ts.isExternalModuleReference(node)) loaded(node.expression, at);
      const builds =
        ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTemplateExpression(node) || ts.isBinaryExpression(node) ||
        ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || (ts.isIdentifier(node) && !isNameOnly(node));
      if (builds) {
        const texts = valueOf(node, at).filter((t) => isText(t) && placeOf(t, at.file));
        if (texts.length) {
          if (!judgedAtUse(node)) record(texts, at.file);
          return;
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        const name = calledName(node);
        const owner = ts.isPropertyAccessExpression(callee) ? unwrap(callee.expression) : null;
        const resolves = owner && name === "resolve" && node.arguments.length === 1;
        const loads =
          callee.kind === ts.SyntaxKind.ImportKeyword || isRequire(callee, at) || (resolves && (isRequire(owner, at) || ts.isMetaProperty(owner))) ||
          (owner && ts.isIdentifier(owner) && ["vi", "jest"].includes(owner.text) && MODULE_CALLS.has(name));
        const created = valueOf(resolves ? owner : callee, at).flatMap((a) => a.requires ?? []);
        if (loads && node.arguments.length) loaded(node.arguments[0], at);
        else if (created.length && node.arguments.length) {
          // A created require starts at the file or folder it was created for.
          const names = valueOf(node.arguments[0], at).filter((t) => isText(t) && /^\.\.?\//.test(t));
          record(created.flatMap((from) => names.map((t) => `${from.endsWith("/") ? from : `${from}/../`}${t}`)), at.file);
        } else {
          opened(node, at);
          follow(node, at);
        }
      }
      ts.forEachChild(node, (child) => visit(child, at));
    }
    visit(file.sf, { file, env: null });
    return [...places].sort();
  }

  const imports = new Map(); // file -> the test helpers it loads

  /** True when the text of the file, or of a test helper it loads directly or through another one, matches `pattern`. */
  function usesText(rel, pattern) {
    const seen = new Set([rel]);
    for (const at of seen) {
      const text = files.get(at)?.text ?? readFileSync(join(root, at), "utf8");
      if (pattern.test(text)) return true;
      if (!imports.has(at)) {
        const names = [...text.matchAll(/\b(?:from|import|require)\s*\(?\s*["']((?:\.\.?|@)\/[^"']+)["']/g)].map((m) => m[1]);
        imports.set(at, names.map((name) => moduleFile({ rel: at }, name)?.rel).filter(Boolean));
      }
      for (const helper of imports.get(at)) seen.add(helper);
    }
    return false;
  }

  return { placesBuilt, usesText };
}
