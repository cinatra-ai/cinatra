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
// (`process.cwd()`, and any relative path handed to a file system call).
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

// The functions whose string arguments are paths from the working directory
// (or from the `cwd` option of the same call), by the name they are called by.
const FILE_CALLS = new Set(
  ("access accessSync appendFile appendFileSync copyFile copyFileSync cp cpSync createReadStream createWriteStream existsSync glob globSync " +
    "lstat lstatSync mkdir mkdirSync open openSync opendir opendirSync readFile readFileSync readdir readdirSync readlink readlinkSync realpath " +
    "realpathSync rename renameSync rm rmSync rmdir rmdirSync stat statSync symlink symlinkSync unlink unlinkSync writeFile writeFileSync " +
    "execFile execFileSync spawn spawnSync").split(" "),
);
const MODULE_CALLS = new Set(["mock", "doMock", "unmock", "doUnmock", "importActual", "importMock", "requireActual", "requireMock"]);
const PATH_CALLS = new Set(["join", "resolve", "dirname", "normalize", "basename", "relative", "toNamespacedPath"]);
const SAME_PATH_CALLS = new Set(["fileURLToPath", "pathToFileURL", "realpathSync", "realpath", "String"]);
const ELEMENT_CALLS = new Set(["map", "forEach", "filter", "flatMap", "some", "every", "find", "findIndex", "findLast"]);
const SAME_ARRAY_CALLS = new Set(["filter", "sort", "toSorted", "reverse", "toReversed", "slice", "values", "flat"]);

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

/** Every text of `left` followed by every text of `right`. */
function concat(left, right) {
  let [a, b] = [unique(left.map(textOf)), unique(right.map(textOf))];
  if (a.length * b.length > MAX_ALTERNATIVES) { if (a.length > b.length) a = unknown; else b = unknown; }
  return unique(a.flatMap((x) => b.map((y) => x + y)));
}

const joinPaths = (parts) =>
  (parts.length ? parts.map((p) => p.map(textOf)).reduce((acc, p) => unique(concat(acc.map((a) => (a === "" ? "" : `${a}/`)), p))).map(normalizePath) : unknown);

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
 * are followed when another file calls them (its constants always are);
 * `isOpaque(rel, text)`: whether what that file exports is left unknown.
 */
export function createPathReader({ root, folder, parse, isHelper, isOpaque }) {
  const files = new Map();

  function load(rel) {
    if (files.has(rel)) return files.get(rel);
    const abs = join(root, rel);
    let file = null;
    if (existsSync(abs) && statSync(abs).isFile()) {
      const text = readFileSync(abs, "utf8");
      file = { rel, text, sf: null, memo: new Map(), scopes: new Map(), assigned: null, names: null, movesCwd: false };
      files.set(rel, file);
      file.sf = parse(rel, text);
      file.movesCwd = /\bprocess\s*\.\s*chdir\s*\(|\bspyOn\(\s*process\s*,\s*["']cwd["']|\bprocess\s*\.\s*cwd\s*=[^=]/.test(text);
    }
    files.set(rel, file);
    return file;
  }

  /** The repository file a relative or `@/` module name of `file` points at, or null. */
  function moduleFile(file, name) {
    const base = name.startsWith("@/") ? `src/${name.slice(2)}` : /^\.\.?\//.test(name) ? normalizePath(`${file.rel}/../${name}`) : null;
    if (base === null || base.startsWith("..") || base.split("/")[0] === folder) return null;
    const stem = base.replace(/\.[cm]?jsx?$/, "");
    for (const rel of [base, ...[".ts", ".tsx", ".mts", ".mjs", ".js", "/index.ts", "/index.tsx", "/index.mjs"].flatMap((e) => [base + e, stem + e])]) {
      const target = /\.[cm]?[jt]sx?$/.test(rel) ? load(rel) : null;
      if (target) return isOpaque(target.rel, target.text) ? null : target;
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
    else if (isFunctionLike(scope)) for (const p of scope.parameters) bind(p.name, p);
    else if ((ts.isForStatement(scope) || ts.isForOfStatement(scope)) && scope.initializer && ts.isVariableDeclarationList(scope.initializer)) {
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
    file.assigned = new Map();
    file.names = new Map();
    const visit = (node) => {
      if (ts.isIdentifier(node)) file.names.set(node.text, (file.names.get(node.text) ?? 0) + 1);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
        const all = file.assigned.get(node.left.text) ?? [];
        file.assigned.set(node.left.text, [...all, node]);
      }
      ts.forEachChild(node, visit);
    };
    visit(file.sf);
  }

  // ---- values --------------------------------------------------------------

  const running = new Map(); // declarations being read: decl -> what is known so far
  const walksUp = new Set(); // the running declarations that were read again while running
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
      if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(op)) {
        return unique([...valueOf(node.left, at), ...valueOf(node.right, at)]);
      }
      return unknown;
    }
    if (ts.isArrayLiteralExpression(node)) {
      const items = [];
      for (const el of node.elements) {
        if (ts.isSpreadElement(el)) items.push(elementsOf(valueOf(el.expression, at)));
        else items.push(valueOf(el, at));
      }
      return [{ arr: items }];
    }
    if (ts.isObjectLiteralExpression(node)) {
      const obj = new Map();
      for (const p of node.properties) {
        if (ts.isSpreadAssignment(p)) for (const a of valueOf(p.expression, at)) if (a.obj) for (const [k, v] of a.obj) obj.set(k, v);
        if (!p.name) continue;
        const key = ts.isComputedPropertyName(p.name) ? valueOf(p.name.expression, at).map(textOf)[0] : p.name.text;
        if (ts.isPropertyAssignment(p)) obj.set(key, valueOf(p.initializer, at));
        else if (ts.isShorthandPropertyAssignment(p)) obj.set(key, readName(p.name, at));
        else if (ts.isMethodDeclaration(p)) obj.set(key, [{ fn: p, at }]);
      }
      return [{ obj }];
    }
    if (isFunctionLike(node)) return [{ fn: node, at }];
    if (ts.isPropertyAccessExpression(node)) return readProperty(node, at);
    if (ts.isElementAccessExpression(node)) {
      const [key] = valueOf(node.argumentExpression, at);
      const index = ts.isNumericLiteral(node.argumentExpression) ? Number(node.argumentExpression.text) : null;
      return unique(
        valueOf(node.expression, at).flatMap((a) => {
          if (a.arr) return index !== null && a.arr[index] ? a.arr[index] : a.arr.flat();
          if (a.obj) return isText(key) && a.obj.has(key) ? a.obj.get(key) : [...a.obj.values()].flat();
          return unknown;
        }),
      );
    }
    if (ts.isNewExpression(node)) {
      const name = calledName(node);
      const args = node.arguments ?? [];
      if (name === "URL" && args.length === 2) {
        const bases = valueOf(args[1], at).map(textOf);
        return unique(valueOf(args[0], at).map(textOf).flatMap((s) => bases.map((b) => (/^[/\u0001]|^[a-z][a-z0-9+.-]*:/i.test(s) ? s : normalizePath(b.endsWith("/") ? `${b}${s}` : `${b}/../${s}`)))));
      }
      if (name === "URL" && args.length === 1) return valueOf(args[0], at).map((a) => textOf(a).replace(/^file:\/\//, ""));
      if ((name === "Set" || name === "Map") && args.length === 1) return valueOf(args[0], at);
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
    for (let env = at.env; env; env = env.outer) if (env.values.has(decl)) return env.values.get(decl);
    if (running.has(decl)) { walksUp.add(decl); cutShort += 1; return running.get(decl); }
    running.set(decl, []);
    try {
      return readDeclaration(decl, node, at);
    } finally {
      running.delete(decl);
      walksUp.delete(decl);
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
        if (declarationOf(file, a.left) === decl) value = unique([...value, ...valueOf(a.right, at)]);
      }
      // `dir = dirname(dir)`: a loop that walks up from a folder of the
      // repository can end at its root.
      if (walksUp.has(decl) && value.some((a) => isText(a) && a.startsWith(`/${REPO}`))) value = unique([...value, `/${REPO}`]);
    }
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

  /** A member of a known module or namespace. */
  function memberOf(atom, name) {
    if (atom.path) {
      if (["posix", "win32", "default"].includes(name)) return [atom];
      return name === "sep" ? ["/"] : [{ call: name }];
    }
    if (atom.module) return [{ call: name }];
    if (atom.namespace) return exportOf(atom.namespace, name);
    return unknown;
  }

  function moduleValue(file, name) {
    if (/^(?:node:)?path(?:\/posix)?$/.test(name)) return [{ path: true }];
    const target = moduleFile(file, name);
    return target ? [{ namespace: target }] : [{ module: name }];
  }

  const fromModule = (file, module, name) => moduleValue(file, module).flatMap((a) => (name === "default" && a.path ? [a] : memberOf(a, name)));

  /** The value a file exports under `name`: a constant of any file, a function of a test helper only. */
  function exportOf(file, name, seen = new Set()) {
    if (seen.has(file)) return unknown;
    seen.add(file);
    const at = { file, env: null };
    for (const s of file.sf.statements) {
      if (ts.isExportAssignment(s) && name === "default") return onlyFollowed(file, valueOf(s.expression, at));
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
      return onlyFollowed(file, readDeclaration(decl, { text: name }, { file, env: null }));
    } finally {
      running.delete(decl);
    }
  }

  const onlyFollowed = (file, value) => (isHelper(file.rel) ? value : value.map((a) => (a.fn ? ANY : a)));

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
    call.arguments.flatMap((a) => (ts.isSpreadElement(a) ? valueOf(a.expression, at).flatMap((v) => v.arr ?? [unknown]) : [valueOf(a, at)]));

  function readCall(call, at) {
    const callee = unwrap(call.expression);
    if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
      return call.arguments.length ? valueOf(call.arguments[0], at).flatMap((s) => (isText(s) ? moduleValue(at.file, s) : unknown)) : unknown;
    }
    const name = calledName(call);
    if (ts.isPropertyAccessExpression(callee)) {
      const owner = unwrap(callee.expression);
      if (ts.isIdentifier(owner) && owner.text === "process" && name === "cwd") return at.file.movesCwd ? unknown : [`/${CWD}`];
      if (ts.isIdentifier(owner) && ["Object", "Array"].includes(owner.text) && call.arguments.length) return ofObject(name, valueOf(call.arguments[0], at));
      const held = valueOf(owner, at);
      return unique(held.flatMap((a) => (isText(a) ? textMethod(name, a, call, at) : a.arr ? arrayMethod(name, a, call, at) : callAtoms(a.obj ? (a.obj.get(name) ?? unknown) : memberOf(a, name), call, at))));
    }
    return callAtoms(valueOf(callee, at), call, at);
  }

  function callAtoms(atoms, call, at) {
    return unique(
      atoms.flatMap((a) => {
        if (a.fn) return applyFunction(a, argumentsOf(call, at));
        const name = a.call ?? (a === ANY ? calledName(call) : null);
        if (name === null || name === undefined) return unknown;
        if (SAME_PATH_CALLS.has(name)) return call.arguments.length ? valueOf(call.arguments[0], at).map((v) => textOf(v).replace(/^file:\/\//, "")) : unknown;
        if (name === "createRequire") return [{ requires: true }];
        if (!a.call || !PATH_CALLS.has(name)) return unknown;
        const args = argumentsOf(call, at);
        if (name === "join") return joinPaths(args);
        if (name === "resolve") return resolvePaths(args);
        if (name === "relative" || !args.length) return unknown;
        const texts = args[0].map((v) => normalizePath(textOf(v)));
        return name === "dirname" ? texts.map(parentOf) : name === "basename" ? texts.map((t) => t.split("/").pop()) : texts;
      }),
    );
  }

  function ofObject(method, value) {
    if (method === "from") return value;
    return value.flatMap((a) => {
      if (!a.obj) return unknown;
      if (method === "keys") return [{ arr: [...a.obj.keys()].map((k) => [k]) }];
      if (method === "values") return [{ arr: [...a.obj.values()] }];
      if (method === "entries") return [{ arr: [...a.obj].map(([k, v]) => [{ arr: [[k], v] }]) }];
      return method === "freeze" ? [a] : unknown;
    });
  }

  function arrayMethod(name, atom, call, at) {
    if (SAME_ARRAY_CALLS.has(name)) return [atom];
    if (name === "concat") return [{ arr: [...atom.arr, ...argumentsOf(call, at).map(elementsOf)] }];
    if (["find", "findLast", "at", "get", "pop", "shift"].includes(name)) return atom.arr.flat();
    if (name === "join") {
      const by = call.arguments.length ? valueOf(call.arguments[0], at) : [","];
      return atom.arr.length ? atom.arr.reduce((acc, item) => concat(concat(acc, by), item)) : [""];
    }
    if ((name === "map" || name === "flatMap") && call.arguments.length) {
      const fns = valueOf(call.arguments[0], at);
      const results = atom.arr.map((item) => unique(fns.flatMap((f) => (f.fn ? applyFunction(f, [item]) : unknown))));
      return [{ arr: name === "map" ? results : results.map((r) => elementsOf(r)) }];
    }
    return unknown;
  }

  function textMethod(name, text, call, at) {
    const args = call.arguments;
    if (["trim", "toString", "valueOf"].includes(name)) return [text];
    if (name === "concat") return argumentsOf(call, at).reduce(concat, [text]);
    if (name === "split" && !text.includes(ANY) && args.length && ts.isStringLiteralLike(args[0])) return [{ arr: text.split(args[0].text).map((t) => [t]) }];
    if (name === "slice" && !text.includes(ANY) && args.length && args.every((a) => ts.isNumericLiteral(a))) return [text.slice(...args.map((a) => Number(a.text)))];
    if ((name === "replace" || name === "replaceAll") && args.length === 2 && ts.isStringLiteralLike(args[1])) {
      if (ts.isStringLiteralLike(args[0])) return [text[name](args[0].text, args[1].text)];
      if (ts.isRegularExpressionLiteral(args[0]) && !text.includes(ANY)) {
        const [, body, flags] = /^\/(.*)\/([a-z]*)$/s.exec(args[0].text);
        try { return [text.replace(new RegExp(body, flags), args[1].text)]; } catch { return unknown; }
      }
    }
    return unknown;
  }

  // ---- calls of the file's own functions -------------------------------------

  let depth = 0;
  const enters = new Map(); // function -> whether it enters the folder whatever it is called with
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

  /** The place below the folder a path names: `folder[/<scope>[/<name>]]`, unknown parts as `*`; null outside it. */
  function placeOf(text, file) {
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
    const opened = (call, at) => {
      const args = argumentsOf(call, at);
      const options = args.flat().filter((a) => a.obj?.has("cwd"));
      if (!options.length && !FILE_CALLS.has(calledName(call))) return;
      const bases = options.length ? options.flatMap((o) => o.obj.get("cwd").map(textOf)) : [at.file.movesCwd ? ANY : `/${CWD}`];
      for (const text of args.flatMap((v) => v.flatMap((a) => (isText(a) ? [a] : a.arr ? a.arr.flat().filter(isText) : [])))) {
        if (!/^[/\u0001]/.test(text)) record(bases.map((b) => `${b}/${text}`), at.file);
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
      if (depth >= MAX_CALLS) return;
      for (const atom of valueOf(call.expression, at)) {
        if (!atom.fn?.body || active.has(atom.fn)) continue;
        const args = argumentsOf(call, at);
        if (atom.at.file === file && !args.some((v) => v.some((a) => a !== ANY && a !== ""))) continue; // its body is read where it stands
        const key = callKey(atom, args);
        if (followed.has(key)) continue;
        followed.add(key);
        if (args.some(carriesPath) || entersFolder(atom)) visitBody(atom, args);
      }
    };
    const isNameOnly = (node) => {
      const p = node.parent;
      return (
        (ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isPropertyAssignment(p) && p.name === node) || ts.isImportSpecifier(p) || ts.isImportClause(p) ||
        ts.isNamespaceImport(p) || ts.isBindingElement(p) || ((ts.isVariableDeclaration(p) || ts.isParameter(p) || isFunctionLike(p)) && p.name === node) || ts.isTypeNode(p)
      );
    };
    // A constant that is used further in the file is judged where it is used.
    const judgedAtUse = (node) => {
      let p = node.parent;
      while (p && unwrap(p) !== p) p = p.parent;
      if (!p || !ts.isVariableDeclaration(p) || !ts.isIdentifier(p.name)) return false;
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
        const loads =
          callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require") ||
          (ts.isPropertyAccessExpression(callee) && MODULE_CALLS.has(name)) || valueOf(callee, at).some((a) => a.requires) ||
          (name === "resolve" && ts.isPropertyAccessExpression(callee) && (callee.expression.getText(at.file.sf) === "require" || ts.isMetaProperty(callee.expression) || valueOf(callee.expression, at).some((a) => a.requires)));
        if (loads && node.arguments.length) loaded(node.arguments[0], at);
        else {
          opened(node, at);
          follow(node, at);
        }
      }
      ts.forEachChild(node, (child) => visit(child, at));
    }
    visit(file.sf, { file, env: null });
    return [...places].sort();
  }

  const helpers = new Map(); // helper file -> whether it, or a helper behind it, holds the pattern

  /** True when the file loads a test helper whose text, or a helper's behind it, holds `pattern`: a path can then come from there. */
  function usesHelperNaming(rel, pattern) {
    const text = readFileSync(join(root, rel), "utf8");
    for (const [, name] of text.matchAll(/\b(?:from|import|require)\s*\(?\s*["']((?:\.\.?|@)\/[^"']+)["']/g)) {
      const target = moduleFile({ rel }, name);
      if (!target || !isHelper(target.rel)) continue;
      if (!helpers.has(target.rel)) {
        helpers.set(target.rel, pattern.test(target.text));
        if (!helpers.get(target.rel)) helpers.set(target.rel, usesHelperNaming(target.rel, pattern));
      }
      if (helpers.get(target.rel)) return true;
    }
    return false;
  }

  return { placesBuilt, usesHelperNaming };
}
