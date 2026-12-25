/**
 * The keys under `metadata.cinatra` of a flow document that core reads or
 * admits, read from core's own source (cinatra#6457 stage 2). Used by
 * scripts/audit/declared-key-lifecycle-gate.mjs, whose header states what is
 * read and what is not.
 *
 * Both readers follow a value, not a file list: an expression IS the cinatra
 * block when it is `<metadata>.cinatra`, a variable or a parameter that was
 * given one, or a call of a function that returns one. A key is then a named
 * access on such an expression.
 */
import { posix } from "node:path";
import ts from "typescript";

const isText = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
const METADATA_NAMES = new Set(["metadata", "meta", "md"]);

const isWrapper = (n) => ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n);

function unwrap(node) {
  let n = node;
  while (isWrapper(n)) n = n.expression;
  return n;
}

/** Whether an access is only written or removed: `x.k = v`, `delete x.k`, a target of `({ a: x.k } = v)`, `[x.k] = v` or `for (x.k of v)`. */
function isWritten(node) {
  let n = node;
  for (;;) {
    const p = n.parent;
    if (!p) return false;
    if (isWrapper(p) || ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) n = p;
    else if (ts.isPropertyAssignment(p) && p.initializer === n) n = p;
    else if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return p.left === n;
    else return ts.isDeleteExpression(p) || ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === n);
  }
}

/** The expressions a value can come from, through `??`, `||`, `&&` and `? :`. */
function* sources(node) {
  const n = unwrap(node);
  if (ts.isConditionalExpression(n)) {
    yield* sources(n.whenTrue);
    yield* sources(n.whenFalse);
  } else if (ts.isBinaryExpression(n) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(n.operatorToken.kind)) {
    yield* sources(n.left);
    yield* sources(n.right);
  } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) yield* sources(n.right);
  else yield n;
}

/** The property a node reads by a plain name: `{ base, name }`, else null. */
function access(n) {
  if (ts.isPropertyAccessExpression(n)) return { base: n.expression, name: n.name.text };
  if (ts.isElementAccessExpression(n) && isText(n.argumentExpression)) return { base: n.expression, name: n.argumentExpression.text };
  return null;
}

const propertyName = (p) => (p && (ts.isIdentifier(p) || isText(p)) ? p.text : null);

function scopeOf(node) {
  let n = node.parent;
  while (n && !(ts.isBlock(n) || ts.isSourceFile(n) || isFn(n) || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isCaseBlock(n) || ts.isModuleBlock(n))) n = n.parent;
  return n;
}

class TsFile {
  constructor(rel, text) {
    this.rel = rel;
    this.sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, /x$/.test(rel) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    this.scopes = new Map();
    this.imports = new Map(); // local name -> { from, name }; name "*" is the whole module
    this.exports = new Map(); // exported name -> { local } or { from, name }
    this.stars = []; // the modules of `export * from`
    this.calls = [];
    this.nodes = [];
    const visit = (n) => {
      this.nodes.push(n);
      if (ts.isVariableDeclaration(n) || ts.isParameter(n)) this.declare(n.name, n, null);
      else if (ts.isFunctionDeclaration(n) && n.name) this.bind(scopeOf(n), n.name.text, { decl: n, key: null });
      else if (ts.isImportDeclaration(n) && n.importClause) this.importsOf(n.importClause, n.moduleSpecifier.text);
      else if (ts.isExportDeclaration(n)) this.exportsOf(n);
      else if (ts.isExportAssignment(n) && !n.isExportEquals) this.exports.set("default", isFn(unwrap(n.expression)) ? { node: unwrap(n.expression) } : { local: unwrap(n.expression).text });
      if (ts.canHaveModifiers(n) && ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
        const isDefault = ts.getModifiers(n).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
        if (ts.isFunctionDeclaration(n)) this.exports.set(isDefault ? "default" : n.name?.text, { node: n });
        else if (ts.isVariableStatement(n)) for (const d of n.declarationList.declarations) if (ts.isIdentifier(d.name)) this.exports.set(d.name.text, { local: d.name.text });
      }
      if (ts.isCallExpression(n)) this.calls.push(n);
      ts.forEachChild(n, visit);
    };
    visit(this.sf);
  }
  importsOf(clause, from) {
    if (clause.name) this.imports.set(clause.name.text, { from, name: "default" });
    const named = clause.namedBindings;
    if (named && ts.isNamespaceImport(named)) this.imports.set(named.name.text, { from, name: "*" });
    else if (named) for (const e of named.elements) this.imports.set(e.name.text, { from, name: (e.propertyName ?? e.name).text });
  }
  exportsOf(n) {
    const from = n.moduleSpecifier?.text;
    if (!n.exportClause) this.stars.push(from);
    else if (ts.isNamedExports(n.exportClause)) {
      for (const e of n.exportClause.elements) {
        const name = (e.propertyName ?? e.name).text;
        this.exports.set(e.name.text, from ? { from, name } : { local: name });
      }
    }
  }
  bind(scope, name, hit) {
    if (!this.scopes.has(scope)) this.scopes.set(scope, new Map());
    this.scopes.get(scope).set(name, hit);
  }
  declare(name, decl, key) {
    if (ts.isIdentifier(name)) this.bind(ts.isParameter(decl) ? decl.parent : scopeOf(decl), name.text, { decl, key }); else if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) if (!el.dotDotDotToken && ts.isIdentifier(el.name)) this.declare(el.name, decl, propertyName(el.propertyName ?? el.name));
    }
  }
  lookup(id) {
    for (let n = id.parent; n; n = n.parent) {
      const hit = this.scopes.get(n)?.get(id.text);
      if (hit) return hit;
    }
    return null;
  }
}

/** Where a module specifier of a file leads: the paths it can stand for, in core's own tree. */
function modulePaths(rel, from, { paths = {}, packages = [] }) {
  if (from.startsWith(".")) return [posix.join(posix.dirname(rel), from)];
  const found = [...(paths[from] ?? [])];
  for (const [pattern, targets] of Object.entries(paths)) {
    const [head, tail] = pattern.split("*");
    if (tail !== undefined && from.startsWith(head) && from.endsWith(tail)) found.push(...targets.map((t) => t.replace("*", from.slice(head.length, from.length - tail.length))));
  }
  for (const { name, dir, main, exports } of packages) {
    if (from !== name && !from.startsWith(`${name}/`)) continue;
    const sub = `.${from.slice(name.length)}`;
    const entry = typeof exports === "string" ? (sub === "." ? exports : null) : exports?.[sub];
    const target = typeof entry === "string" ? entry : (entry?.default ?? entry?.import ?? (sub === "." ? (main ?? "src/index") : sub));
    found.push(posix.join(dir, target));
  }
  return found.map((t) => posix.normalize(t));
}

const ENDINGS = ["", ".ts", ".tsx", ".mts", ".mjs", ".js", ".jsx", ".cts", ".cjs", "/index.ts", "/index.tsx", "/index.mjs", "/index.js"];

/**
 * The keys a set of TypeScript files reads on, or admits in a zod shape for,
 * `metadata.cinatra`. `files`: `[{ rel, text }]`; `modules`: how an import by
 * name is found, the `paths` of core's tsconfig.json and core's own `packages`
 * (`[{ name, dir, main, exports }]`).
 * Returns `{ reads, admits }`, each a Map from the key to its files.
 */
export function tsFlowKeys(files, modules = {}) {
  const texts = new Map(files.map((e) => [e.rel, e.text]));
  const parsed = [];
  const byRel = new Map();
  const returning = new Set(); // the functions whose result is the block
  const params = new Set(); // parameter declarations that receive the block
  const open = (rel) => {
    if (!byRel.has(rel)) {
      byRel.set(rel, new TsFile(rel, texts.get(rel)));
      parsed.push(byRel.get(rel));
    }
    return byRel.get(rel);
  };
  /** Parse each file not parsed yet whose text `wanted` accepts. */
  const take = (wanted) => {
    for (const [rel, text] of texts) if (!byRel.has(rel) && wanted(text)) open(rel);
  };
  // The files that spell the block as a property, then below those that call a
  // function which returns it, or declare one that is given it.
  take((text) => /[.{,([]\s*["'`]?cinatra(?![\w-]|\.ai\b)/.test(text));

  const moduleOf = (f, from) => {
    for (const path of modulePaths(f.rel, from, modules)) {
      const bare = path.replace(/\.[mc]?jsx?$/, "");
      for (const p of [path, bare]) for (const end of ENDINGS) if (texts.has(p + end)) return open(p + end);
    }
    return null;
  };
  /** The function a module exports under a name, also through a re-export. */
  const exported = (f, name, seen = new Set()) => {
    if (!f || seen.has(`${f.rel} ${name}`)) return null;
    seen.add(`${f.rel} ${name}`);
    const e = f.exports.get(name);
    if (e?.node) return e.node;
    if (e?.from) return exported(moduleOf(f, e.from), e.name, seen);
    if (e) return declared(f, f.scopes.get(f.sf)?.get(e.local), e.local, seen);
    if (name !== "default") {
      for (const from of f.stars) {
        const hit = exported(moduleOf(f, from), name, seen);
        if (hit) return hit;
      }
    }
    return null;
  };
  /** The module a value is: `await import("…")`, or the text of its specifier for a namespace import. */
  const importedModule = (node) => {
    const n = node && unwrap(node);
    const c = n && ts.isAwaitExpression(n) ? unwrap(n.expression) : null;
    return c && ts.isCallExpression(c) && c.expression.kind === ts.SyntaxKind.ImportKeyword && c.arguments[0] && isText(c.arguments[0]) ? c.arguments[0].text : null;
  };
  /** The function a declaration (or, without one, an import) of a name gives. */
  const declared = (f, hit, name, seen) => {
    if (!hit) {
      const i = f.imports.get(name);
      return i && i.name !== "*" ? exported(moduleOf(f, i.from), i.name, seen) : null;
    }
    if (ts.isFunctionDeclaration(hit.decl)) return hit.decl;
    const init = hit.decl.initializer && unwrap(hit.decl.initializer);
    if (!init || !ts.isVariableDeclaration(hit.decl)) return null;
    const from = importedModule(init);
    if (from !== null) return hit.key ? exported(moduleOf(f, from), hit.key, seen) : null;
    return !hit.key && isFn(init) ? init : null;
  };
  /** The function a call means: the one its name stands for where the call is, or a module's by `module.name`. */
  const callee = (f, call) => {
    const c = unwrap(call.expression);
    if (ts.isIdentifier(c)) return declared(f, f.lookup(c), c.text);
    const a = access(c);
    if (!a) return null;
    const base = unwrap(a.base);
    let from = importedModule(base);
    if (from === null && ts.isIdentifier(base)) {
      const hit = f.lookup(base);
      const i = hit ? null : f.imports.get(base.text);
      from = hit ? (hit.key || !ts.isVariableDeclaration(hit.decl) ? null : importedModule(hit.decl.initializer)) : i?.name === "*" ? i.from : null;
    }
    return from === null ? null : exported(moduleOf(f, from), a.name);
  };
  /** The names a function can be imported by: its exports' and re-exports', or its module's for a default export. */
  const importNames = (fn) => {
    const names = new Set();
    for (const f of [...parsed]) {
      for (const name of f.exports.keys()) {
        if (!name || exported(f, name) !== fn) continue;
        const base = posix.basename(f.rel).replace(/\.[^.]+$/, "");
        names.add(name !== "default" ? name : base === "index" ? posix.basename(posix.dirname(f.rel)) : base);
      }
    }
    return names;
  };

  const isMetadata = (f, node, depth = 0) => {
    for (const n of sources(node)) {
      const a = access(n);
      if (a) {
        if (a.name === "metadata") return true;
      } else if (ts.isIdentifier(n)) {
        const hit = f.lookup(n);
        if (hit?.key === "metadata") return true;
        if (hit && !hit.key && depth < 5 && ts.isVariableDeclaration(hit.decl) && hit.decl.initializer) {
          if (isMetadata(f, hit.decl.initializer, depth + 1)) return true;
        } else if (METADATA_NAMES.has(n.text)) return true;
      }
    }
    return false;
  };
  const isBlock = (f, node, depth = 0) => {
    for (const n of sources(node)) {
      const a = access(n);
      if (a) {
        if (a.name === "cinatra" && isMetadata(f, a.base)) return true;
      } else if (ts.isIdentifier(n) && depth < 8) {
        const hit = f.lookup(n);
        if (!hit) continue;
        if (params.has(hit.decl) && !hit.key) return true;
        const init = hit.decl.initializer;
        if (init && (hit.key ? hit.key === "cinatra" && isMetadata(f, init) : isBlock(f, init, depth + 1))) return true;
      } else if (ts.isCallExpression(n) && returning.has(callee(f, n))) return true;
    }
    return false;
  };

  for (let changed = true; changed; ) {
    changed = false;
    const before = parsed.length;
    for (const f of [...parsed]) {
      for (const n of f.nodes) {
        let value = null;
        let fn = null;
        if (ts.isReturnStatement(n) && n.expression) {
          value = n.expression;
          fn = n.parent;
          while (fn && !isFn(fn)) fn = fn.parent;
        } else if (ts.isArrowFunction(n) && !ts.isBlock(n.body)) {
          value = n.body;
          fn = n;
        }
        if (value && fn && !returning.has(fn) && isBlock(f, value)) {
          returning.add(fn);
          changed = true;
        }
      }
      for (const call of f.calls) {
        call.arguments.forEach((arg, i) => {
          if (!isBlock(f, arg)) return;
          const p = callee(f, call)?.parameters[i];
          if (!p || params.has(p)) return;
          params.add(p);
          changed = true;
        });
      }
    }
    const names = new Set([...returning].flatMap((fn) => [...importNames(fn)]));
    if (names.size) {
      const word = new RegExp(`(?<![\\w$])(?:${[...names].map((n) => n.replace(/[^\w]/g, "\\$&")).join("|")})(?![\\w$])`);
      take((text) => word.test(text));
    }
    changed ||= parsed.length > before;
  }

  /** What a value is written as: itself, or the initializer of the constant it names. */
  const written = (f, node) => {
    const n = unwrap(node);
    const init = ts.isIdentifier(n) ? f.lookup(n)?.decl.initializer : null;
    return init ? unwrap(init) : n;
  };
  /**
   * The texts a computed key of `base` can be: a constant's, those of a list a
   * loop goes through, or those the callers of its function pass beside the block.
   */
  const keyTexts = (f, node, base) => {
    const n = written(f, node);
    if (isText(n)) return [n.text];
    const hit = ts.isIdentifier(n) ? f.lookup(n) : null;
    if (!hit || hit.key) return [];
    if (ts.isVariableDeclaration(hit.decl)) {
      const loop = hit.decl.parent.parent;
      const list = ts.isForOfStatement(loop) ? written(f, loop.expression) : null;
      return list && ts.isArrayLiteralExpression(list) ? list.elements.filter(isText).map((e) => e.text) : [];
    }
    const { parameters } = hit.decl.parent;
    const i = parameters.indexOf(hit.decl);
    const given = ts.isIdentifier(unwrap(base)) ? parameters.indexOf(f.lookup(unwrap(base))?.decl) : -1;
    const texts = [];
    for (const g of parsed) {
      for (const call of g.calls) {
        const arg = call.arguments[i] && unwrap(call.arguments[i]);
        if (!arg || !isText(arg) || callee(g, call) !== hit.decl.parent) continue;
        if (given < 0 || (call.arguments[given] && isBlock(g, call.arguments[given]))) texts.push(arg.text);
      }
    }
    return texts;
  };

  const reads = new Map();
  const admits = new Map();
  const add = (map, key, f) => map.set(key, new Set([...(map.get(key) ?? []), f.rel]));
  for (const f of parsed) {
    for (const n of f.nodes) {
      const a = access(n);
      if (a) {
        if (!isWritten(n) && isBlock(f, a.base)) add(reads, a.name, f);
      } else if (ts.isElementAccessExpression(n)) {
        if (isWritten(n) || !isBlock(f, n.expression)) continue;
        for (const key of keyTexts(f, n.argumentExpression, n.expression)) add(reads, key, f);
      } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword && isText(n.left)) {
        if (isBlock(f, n.right)) add(reads, n.left.text, f);
      } else if (ts.isCallExpression(n) && n.arguments.length >= 2 && isText(n.arguments[1]) && /\b(hasOwn|hasOwnProperty\.call)$/.test(n.expression.getText(f.sf))) {
        if (isBlock(f, n.arguments[0])) add(reads, n.arguments[1].text, f);
      } else if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer && isBlock(f, n.initializer)) {
        for (const el of n.name.elements) {
          const key = el.dotDotDotToken ? null : propertyName(el.propertyName ?? el.name);
          if (key) add(reads, key, f);
        }
      } else if (ts.isPropertyAssignment(n) && propertyName(n.name) === "cinatra") {
        // A zod shape: `metadata: z.object({ cinatra: z.object({ <key>: … }) })`.
        let up = n.parent;
        while (up && !ts.isPropertyAssignment(up) && !ts.isVariableDeclaration(up)) up = up.parent;
        if (!up || propertyName(up.name) !== "metadata") continue;
        let c = unwrap(n.initializer);
        while (ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression)) {
          const shape = c.arguments[0] && unwrap(c.arguments[0]);
          if (/^(object|strictObject|looseObject|extend)$/.test(c.expression.name.text) && shape && ts.isObjectLiteralExpression(shape)) {
            for (const p of shape.properties) {
              const key = propertyName(p.name);
              if (key) add(admits, key, f);
            }
          }
          c = unwrap(c.expression.expression);
        }
      }
    }
  }
  return { reads, admits };
}

/**
 * The logical lines of a Python file: `{ indent, code }`, a bracketed or
 * continued statement on one line, comments gone, a string over several lines
 * emptied.
 */
export function pyLines(text) {
  const out = [];
  let code = "";
  let depth = 0;
  for (let i = 0; i <= text.length; i += 1) {
    const c = text[i];
    if (c === undefined || (c === "\n" && depth === 0)) {
      if (code.trim()) out.push({ indent: /^\s*/.exec(code)[0].length, code: code.trim() });
      code = "";
    } else if (c === "#") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i += 1;
    } else if (c === '"' || c === "'") {
      const triple = text.startsWith(c.repeat(3), i);
      const mark = triple ? c.repeat(3) : c;
      let j = i + mark.length;
      while (j < text.length && !text.startsWith(mark, j) && (triple || text[j] !== "\n")) j += text[j] === "\\" ? 2 : 1;
      const body = text.slice(i + mark.length, j);
      code += c + (body.includes("\n") || body.includes(c) ? "" : body) + c;
      i = j + mark.length - 1;
    } else if (c === "\\" && text[i + 1] === "\n") i += 1;
    else {
      if ("([{".includes(c)) depth += 1;
      else if (")]}".includes(c)) depth = Math.max(0, depth - 1);
      code += c === "\n" ? " " : c;
    }
  }
  return out;
}

/** The place after the string or the bracket that starts at `i`. */
function pyPast(code, i) {
  const c = code[i];
  if (c === '"' || c === "'") {
    let j = i + 1;
    while (j < code.length && code[j] !== c) j += code[j] === "\\" ? 2 : 1;
    return j + 1;
  }
  if (!"([{".includes(c)) return i + 1;
  let j = i + 1;
  while (j < code.length && !")]}".includes(code[j])) j = pyPast(code, j);
  return j + 1;
}

/** A Python expression cut at each top-level place `word` matches. */
function pySplit(code, word) {
  const parts = [];
  let from = 0;
  for (let i = 0; i < code.length; ) {
    const m = i > 0 && !/\w/.test(code[i - 1]) ? word.exec(code.slice(i)) : null;
    if (m) {
      parts.push(code.slice(from, i).trim());
      i += m[0].length;
      from = i;
    } else i = pyPast(code, i);
  }
  return [...parts, code.slice(from).trim()];
}

/** The expressions a Python value can come from, through `or`, `and`, `a if c else b` and brackets. */
function* pySources(code) {
  const c = code.trim();
  const [then, rest] = pySplit(c, /^if\b/);
  if (rest !== undefined) {
    yield* pySources(then);
    yield* pySources(pySplit(rest, /^else\b/).slice(1).join(" "));
    return;
  }
  const any = pySplit(c, /^or\b/);
  if (any.length > 1) for (const e of any) yield* pySources(e);
  else if (pySplit(c, /^and\b/).length > 1) yield* pySources(pySplit(c, /^and\b/).at(-1));
  else if (c.startsWith("(") && pyPast(c, 0) === c.length) yield* pySources(/^\(\s*\w+\s*:=/.test(c) ? c.slice(c.indexOf(":=") + 2, -1) : c.slice(1, -1));
  else yield c;
}

/** The parts of a Python primary: `a.get("b")["c"]` is `a`, `.get`, `("b")`, `["c"]`; else null. */
function pyChain(code) {
  const parts = [];
  for (let i = 0; i < code.length; ) {
    const m = (i === 0 ? /^\w+/ : /^\s*\.\s*\w+/).exec(code.slice(i));
    const j = m ? i + m[0].length : /[([]/.test(code[i]) ? pyPast(code, i) : i;
    if (j === i) return null;
    parts.push(code.slice(i, j).replace(/\s/g, ""));
    i = j;
  }
  return parts;
}

const PY_KEY = /^["'](\w+)["']/;
/** The key the last part of a chain takes: `.get("k")`, `.setdefault("k", …)`, `["k"]`. Returns `{ key, base }`, else null. */
function pyTaken(parts) {
  const last = parts?.at(-1);
  const key = last ? PY_KEY.exec(last.slice(1))?.[1] : null;
  if (!key) return null;
  if (last.startsWith("[")) return { key, base: parts.slice(0, -1).join("") };
  return /^\.(?:get|setdefault)$/.test(parts.at(-2) ?? "") ? { key, base: parts.slice(0, -2).join("") } : null;
}

/** The keys a set of Python files reads on `metadata.cinatra`, as a Map from the key to its files. */
export function pyFlowKeys(files) {
  const reads = new Map();
  for (const { rel, text } of files) {
    const add = (k) => reads.set(k, new Set([...(reads.get(k) ?? []), rel]));
    // Each line with the function it stands in; a name is looked up outwards.
    const top = { name: null, up: null, blocks: new Set() };
    const stack = [{ indent: -1, fn: top }];
    const lines = [];
    for (const { indent, code } of pyLines(text)) {
      while (stack.at(-1).indent >= indent) stack.pop();
      const def = /^(?:async\s+)?def (\w+)/.exec(code)?.[1];
      lines.push({ code, fn: stack.at(-1).fn });
      if (def) stack.push({ indent, fn: { name: def, up: stack.at(-1).fn, blocks: new Set() } });
    }
    const givers = new Set(); // functions that return a name that holds the block
    const isBlock = (code, fn) => {
      for (const e of pySources(code)) {
        if (/^\w+$/.test(e)) {
          for (let s = fn; s; s = s.up) if (s.blocks.has(e)) return true;
          continue;
        }
        const parts = pyChain(e);
        if (parts?.length === 2 && givers.has(parts[0]) && parts[1].startsWith("(")) return true;
        if (pyTaken(parts)?.key === "cinatra") return true;
      }
      return false;
    };
    for (let changed = true; changed; ) {
      changed = false;
      for (const { code, fn } of lines) {
        const set = /^(\w+)\s*(?::[^=]+)?=(?!=)(.*)$/.exec(code);
        const named = [...(set ? [[set[1], set[2]]] : []), ...[...code.matchAll(/\((\w+)\s*:=/g)].map((m) => [m[1], code.slice(m.index + m[0].length, pyPast(code, m.index) - 1)])];
        for (const [name, value] of named) {
          if (fn.blocks.has(name) || !isBlock(value, fn)) continue;
          fn.blocks.add(name);
          changed = true;
        }
        const back = /^return (.*)$/.exec(code)?.[1];
        if (back && fn.name && !givers.has(fn.name) && [...pySources(back)].some((e) => /^\w+$/.test(e) && isBlock(e, fn))) {
          givers.add(fn.name);
          changed = true;
        }
      }
    }
    for (const { code, fn } of lines) {
      for (const m of code.matchAll(/\.\s*(?:get|setdefault|pop)\(\s*["'](\w+)["']|\[\s*["'](\w+)["']\s*\]/g)) {
        const isIndex = m[2] !== undefined;
        const after = code.slice(m.index + m[0].length);
        if (isIndex && (/^\s*=(?!=)/.test(after) || /^del\b/.test(code) && /^\s*(?:,|$)/.test(after))) continue;
        if (isBlock(pyBefore(code, m.index), fn)) add(m[1] ?? m[2]);
      }
      for (const m of code.matchAll(/["'](\w+)["']\s+(?:not\s+)?in\s+/g)) {
        const rest = code.slice(m.index + m[0].length);
        let end = 0;
        while (end < rest.length && /[\w.([]/.test(rest[end])) end = pyPast(rest, end);
        if (isBlock(rest.slice(0, end), fn)) add(m[1]);
      }
    }
  }
  return reads;
}

/** The primary that ends at `end`: what a `.get(` or an index there is taken of. */
function pyBefore(code, end) {
  // Bracketed parts are found from the left: each place that starts one, with the place after it.
  const starts = new Map();
  const walk = (from, to) => {
    for (let i = from; i < to; ) {
      const j = pyPast(code, i);
      if (j > i + 1 && j <= code.length) {
        starts.set(j, i);
        if ("([{".includes(code[i])) walk(i + 1, j - 1);
      }
      i = j;
    }
  };
  walk(0, code.length);
  let i = end;
  for (;;) {
    while (/\s/.test(code[i - 1] ?? "")) i -= 1;
    if (starts.has(i)) i = starts.get(i);
    else if (/\w/.test(code[i - 1] ?? "")) {
      while (/\w/.test(code[i - 1] ?? "")) i -= 1;
      if (code[i - 1] !== ".") break;
      i -= 1;
      continue;
    } else break;
    if (!/[\w)\]]/.test(code[i - 1] ?? "")) break;
  }
  return code.slice(i, end);
}
