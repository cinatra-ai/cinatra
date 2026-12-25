/**
 * The keys under `metadata.cinatra` of a flow document that core reads or
 * admits, read from core's own source (cinatra#6457 stage 2). Used by
 * scripts/audit/declared-key-lifecycle-gate.mjs, whose header lists the forms
 * that are read: those through which core reads a named key today. A place
 * where the block goes into another form is returned as a note, not as a key.
 */
import { posix } from "node:path";
import ts from "typescript";

const isText = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
const isWrapper = (n) => ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n);
const isScope = (n) => ts.isBlock(n) || ts.isSourceFile(n) || isFn(n) || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isCaseBlock(n) || ts.isModuleBlock(n);
const isAssignment = (n) => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken;

function unwrap(node) {
  let n = node;
  while (isWrapper(n)) n = n.expression;
  return n;
}
/** The first parent that is not a cast or a bracket, with the child it holds. */
function above(node) {
  let n = node;
  while (n.parent && isWrapper(n.parent)) n = n.parent;
  return { child: n, parent: n.parent };
}

/** The expressions a value can come from, through `??` and `? :`. */
function* sources(node) {
  const n = unwrap(node);
  if (ts.isConditionalExpression(n)) {
    yield* sources(n.whenTrue);
    yield* sources(n.whenFalse);
  } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    yield* sources(n.left);
    yield* sources(n.right);
  } else yield n;
}

/** The property a node reads by a plain name or a text: `{ base, name }`, else null. */
function access(n) {
  if (ts.isPropertyAccessExpression(n)) return { base: n.expression, name: n.name.text };
  if (ts.isElementAccessExpression(n) && isText(n.argumentExpression)) return { base: n.expression, name: n.argumentExpression.text };
  return null;
}
/** Whether an access is a read of a key: not the target of `=` or `delete`, and not a method that is called. */
function isRead(node) {
  const { child, parent } = above(node);
  return !(isAssignment(parent) && parent.left === child) && !ts.isDeleteExpression(parent) && !(ts.isCallExpression(parent) && parent.expression === child);
}
/** `block || {}` or `node && block` as a value, and not as a condition. */
function isLogicSource(n) {
  if (!ts.isBinaryExpression(n) || ![ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(n.operatorToken.kind)) return false;
  const { child, parent } = above(n);
  return !ts.isIfStatement(parent) && !ts.isPrefixUnaryExpression(parent) && !ts.isBinaryExpression(parent) && !(ts.isConditionalExpression(parent) && parent.condition === child);
}
const propertyName = (p) => (p && (ts.isIdentifier(p) || isText(p)) ? p.text : null);

class TsFile {
  constructor(rel, text) {
    this.rel = rel;
    this.sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, /x$/.test(rel) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    this.scopes = new Map(); // scope node -> name -> declaration
    this.imports = new Map(); // local name -> { from, name }, of `import { name } from "./…"`
    this.exports = new Map(); // exported name -> function
    this.assigned = new Set(); // declarations a later assignment changes
    this.nodes = [];
    const visit = (n) => {
      this.nodes.push(n);
      if ((ts.isVariableDeclaration(n) || ts.isParameter(n)) && ts.isIdentifier(n.name)) this.bind(n, n.name.text);
      else if (ts.isFunctionDeclaration(n) && n.name) this.bind(n, n.name.text);
      else if (ts.isImportDeclaration(n) && n.importClause?.namedBindings && ts.isNamedImports(n.importClause.namedBindings)) {
        for (const e of n.importClause.namedBindings.elements) this.imports.set(e.name.text, { from: n.moduleSpecifier.text, name: (e.propertyName ?? e.name).text });
      }
      ts.forEachChild(n, visit);
    };
    visit(this.sf);
    for (const n of this.nodes) if (isAssignment(n) && ts.isIdentifier(unwrap(n.left))) this.assigned.add(this.lookup(unwrap(n.left)));
    for (const s of this.sf.statements) {
      if (!ts.canHaveModifiers(s) || !ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      for (const d of ts.isVariableStatement(s) ? s.declarationList.declarations : [s]) if (d.name && functionOf(d)) this.exports.set(d.name.text, functionOf(d));
    }
  }
  bind(decl, name) {
    let scope = decl.parent;
    while (!isScope(scope)) scope = scope.parent;
    if (!this.scopes.has(scope)) this.scopes.set(scope, new Map());
    this.scopes.get(scope).set(name, decl);
  }
  lookup(id) {
    for (let n = id.parent; n; n = n.parent) {
      const hit = this.scopes.get(n)?.get(id.text);
      if (hit) return hit;
    }
    return null;
  }
  at(n) {
    return `${this.rel}:${this.sf.getLineAndCharacterOfPosition(n.getStart(this.sf)).line + 1}`;
  }
}

/** The function a declaration gives: `function f` or `const f = (…) => …`. */
function functionOf(decl) {
  if (ts.isFunctionDeclaration(decl)) return decl;
  const init = ts.isVariableDeclaration(decl) && decl.initializer ? unwrap(decl.initializer) : null;
  return init && isFn(init) ? init : null;
}

/** What a call may do with the block and take no key from it: a test of its form. */
const LOOKS_ONLY = /^(?:is[A-Z]\w*|Array\.isArray|Object\.getPrototypeOf|JSON\.stringify)$/;
const OWN_KEY = /(?:^|\.)hasOwn(?:Key|Property\.call)?$/;

/**
 * The keys a set of TypeScript files reads on `metadata.cinatra`, or admits in
 * a zod shape for it. `files`: `[{ rel, text }]`. Returns `{ keys, notes }`:
 * a Map from the key to its files, and the places where the block goes into a
 * form that is not read.
 */
export function tsFlowKeys(files) {
  const texts = new Map(files.map((e) => [e.rel, e.text]));
  const parsed = new Map();
  const open = (rel) => parsed.get(rel) ?? parsed.set(rel, new TsFile(rel, texts.get(rel))).get(rel);
  /** Parse each file not parsed yet whose text `wanted` matches. */
  const take = (wanted) => {
    for (const [rel, text] of texts) if (!parsed.has(rel) && wanted.test(text)) open(rel);
  };
  take(/[.{,[]\s*["']?cinatra(?![\w-])/);

  const returning = new Map(); // a function whose result is the block -> its name
  const params = new Set(); // parameters that are given the block

  /** The function a call means: one of the file, or of the file a named relative import leads to. */
  const callee = (f, call) => {
    const c = unwrap(call.expression);
    if (!ts.isIdentifier(c)) return null;
    const decl = f.lookup(c);
    if (decl) return functionOf(decl);
    const i = f.imports.get(c.text);
    if (!i?.from.startsWith(".")) return null;
    const path = posix.join(posix.dirname(f.rel), i.from).replace(/\.[mc]?[jt]sx?$/, "");
    const rel = [".ts", ".tsx", ".mjs", "/index.ts"].map((end) => path + end).find((p) => texts.has(p));
    return rel ? (open(rel).exports.get(i.name) ?? null) : null;
  };
  /** Whether a value is what `test` accepts, itself or through a variable that is set once. */
  const comesFrom = (f, node, test, depth = 0) => {
    for (const n of sources(node)) {
      if (test(n)) return true;
      if (!ts.isIdentifier(n) || depth > 8) continue;
      const decl = f.lookup(n);
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer && !f.assigned.has(decl) && comesFrom(f, decl.initializer, test, depth + 1)) return true;
    }
    return false;
  };
  const isMetadata = (f, node) => comesFrom(f, node, (n) => access(n)?.name === "metadata");
  const isBlock = (f, node) =>
    comesFrom(f, node, (n) => {
      const a = access(n);
      if (a) return a.name === "cinatra" && isMetadata(f, a.base);
      if (ts.isIdentifier(n)) return params.has(f.lookup(n));
      return ts.isCallExpression(n) && returning.has(callee(f, n));
    });

  for (let changed = true; changed; ) {
    const before = returning.size + params.size + parsed.size;
    for (const f of [...parsed.values()]) {
      for (const n of f.nodes) {
        if (ts.isCallExpression(n)) {
          n.arguments.forEach((arg, i) => {
            if (!isBlock(f, arg)) return;
            const p = callee(f, n)?.parameters[i];
            if (p && ts.isIdentifier(p.name)) params.add(p);
          });
        }
        const value = ts.isReturnStatement(n) ? n.expression : ts.isArrowFunction(n) && !ts.isBlock(n.body) ? n.body : null;
        if (!value || !isBlock(f, value)) continue;
        let fn = n;
        while (fn && !isFn(fn)) fn = fn.parent;
        const name = fn && (fn.name ?? (ts.isVariableDeclaration(above(fn).parent) ? above(fn).parent.name : null));
        if (name) returning.set(fn, name.getText(f.sf));
      }
    }
    if (returning.size) take(new RegExp(`\\b(?:${[...returning.values()].join("|")})\\b`));
    changed = returning.size + params.size + parsed.size > before;
  }

  const keys = new Map();
  const notes = [];
  const add = (key, f) => keys.set(key, new Set([...(keys.get(key) ?? []), f.rel]));
  /** The texts the callers of a function pass for the parameter it reads the block by (beside the block, where that is a parameter too); null when the key is no parameter. */
  const passedKeys = (f, node, base) => {
    const p = ts.isIdentifier(unwrap(node)) ? f.lookup(unwrap(node)) : null;
    const given = ts.isIdentifier(unwrap(base)) ? f.lookup(unwrap(base)) : null;
    if (!p || !ts.isParameter(p)) return null;
    const [i, j] = [p, given].map((d) => p.parent.parameters.indexOf(d));
    const out = [];
    for (const g of parsed.values()) {
      for (const n of g.nodes) {
        if (ts.isCallExpression(n) && n.arguments[i] && isText(unwrap(n.arguments[i])) && callee(g, n) === p.parent && (j < 0 || isBlock(g, n.arguments[j]))) out.push(unwrap(n.arguments[i]).text);
      }
    }
    return out;
  };

  for (const f of parsed.values()) {
    for (const n of f.nodes) {
      const a = access(n);
      const note = (what) => notes.push(`${f.at(n)}: ${what}`);
      if (a && isBlock(f, a.base)) {
        const { child, parent } = above(n);
        if (isRead(n)) add(a.name, f);
        else if (ts.isCallExpression(parent) && parent.expression === child) note(`a method of the block is called (.${a.name})`);
      } else if (!a && ts.isElementAccessExpression(n) && isRead(n) && isBlock(f, n.expression)) {
        const given = passedKeys(f, n.argumentExpression, n.expression);
        if (given) for (const key of given) add(key, f);
        else note("the block is read by a key that is worked out");
      } else if (ts.isCallExpression(n)) {
        const name = n.expression.getText(f.sf);
        n.arguments.forEach((arg, i) => {
          if (!isBlock(f, ts.isSpreadElement(arg) ? arg.expression : arg)) return;
          if (i === 0 && OWN_KEY.test(name) && n.arguments[1] && isText(n.arguments[1])) add(n.arguments[1].text, f);
          else if (i === 0 && OWN_KEY.test(name) && params.has(f.lookup(unwrap(arg)))) return; // a helper: its callers name the key
          else if (!LOOKS_ONLY.test(name) && !params.has(callee(f, n)?.parameters[i])) note(`the block is handed to ${name}`);
        });
      } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword && isBlock(f, n.right)) {
        if (isText(unwrap(n.left))) add(unwrap(n.left).text, f);
        else note("a key that is worked out is looked for in the block with `in`");
      } else if (isLogicSource(n) && isBlock(f, n.operatorToken.kind === ts.SyntaxKind.BarBarToken ? n.left : n.right)) note("the block is the result of `||` or `&&`");
      else if (isAssignment(n) && isBlock(f, n.right)) note(`the block is assigned to ${n.left.getText(f.sf).slice(0, 40)}`);
      else if (ts.isVariableDeclaration(n) && n.initializer && isBlock(f, n.initializer)) {
        if (!ts.isIdentifier(n.name)) note("the block is taken apart in a declaration");
        else if (f.assigned.has(n)) note(`the block goes into ${n.name.text}, which is assigned again`);
      } else if ((ts.isSpreadAssignment(n) && isBlock(f, n.expression)) || (ts.isPropertyAssignment(n) && isBlock(f, n.initializer))) note("the block goes into an object");
      else if (ts.isPropertyAssignment(n) && propertyName(n.name) === "cinatra") {
        // A zod shape: `metadata: z.object({ cinatra: z.object({ <key>: … }) })`.
        let up = n.parent;
        while (up && !ts.isPropertyAssignment(up) && !ts.isVariableDeclaration(up)) up = up.parent;
        if (!up || propertyName(up.name) !== "metadata") continue;
        for (let c = unwrap(n.initializer); ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression); c = unwrap(c.expression.expression)) {
          const shape = c.arguments[0] && unwrap(c.arguments[0]);
          if (c.expression.name.text !== "object" || !shape) continue;
          if (ts.isObjectLiteralExpression(shape)) for (const p of shape.properties) if (propertyName(p.name)) add(propertyName(p.name), f);
          if (!ts.isObjectLiteralExpression(shape)) note("the schema takes the block's shape from a constant");
        }
      }
    }
  }
  return { keys, notes };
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

/** The expressions a Python value can come from, through `or`, `a if c else b` and brackets. */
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
  else if (c.startsWith("(") && pyPast(c, 0) === c.length) yield* pySources(c.slice(1, -1));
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

const PY_KEY = /^["']([^"']+)["']/;
/** The key the last part of a chain takes: `.get("k")`, `.setdefault("k", …)`, `["k"]`. Returns `{ key, base }`, else null. */
function pyTaken(parts) {
  const last = parts?.at(-1);
  const key = last ? PY_KEY.exec(last.slice(1))?.[1] : null;
  if (!key) return null;
  if (last.startsWith("[")) return { key, base: parts.slice(0, -1).join("") };
  return /^\.(?:get|setdefault)$/.test(parts.at(-2) ?? "") ? { key, base: parts.slice(0, -2).join("") } : null;
}

/**
 * The keys a set of Python files reads on `metadata.cinatra`. Returns
 * `{ keys, notes }` like `tsFlowKeys`.
 */
export function pyFlowKeys(files) {
  const keys = new Map();
  const notes = [];
  for (const { rel, text } of files) {
    const add = (k) => keys.set(k, new Set([...(keys.get(k) ?? []), rel]));
    const givers = new Set(); // functions that return a name that holds the block
    const isBlock = (code, held) => {
      for (const e of pySources(code)) {
        if (/^\w+$/.test(e) ? held.has(e) : false) return true;
        const parts = pyChain(e);
        if (parts?.length === 2 && givers.has(parts[0]) && parts[1].startsWith("(")) return true;
        if (pyTaken(parts)?.key === "cinatra") return true;
      }
      return false;
    };
    const lines = pyLines(text);
    /** Go through the file from the top; a name holds the block from the line that sets it to the line that sets it to something else. */
    const walk = (each) => {
      const stack = [{ indent: -1, name: null, held: new Set(), back: [] }];
      for (const { indent, code } of lines) {
        while (stack.at(-1).indent >= indent) stack.pop();
        const fn = stack.at(-1);
        // Behind a branch that set a name to something else, the name holds the block again.
        while (fn.back.length && fn.back.at(-1).indent > indent) fn.held.add(fn.back.pop().name);
        each(code, fn);
        const set = /^(\w+)\s*(?::[^=]+)?=(?!=)(.*)$/.exec(code);
        if (set && isBlock(set[2], fn.held)) {
          fn.held.add(set[1]);
          fn.sets ??= new Map();
          fn.sets.set(set[1], indent);
        } else if (set && fn.held.has(set[1]) && !/^\s*(?:\{\}|None|dict\(\))\s*$/.test(set[2])) {
          fn.held.delete(set[1]);
          if (indent > fn.sets.get(set[1])) fn.back.push({ indent, name: set[1] });
        }
        const def = /^(?:async\s+)?def (\w+)/.exec(code)?.[1];
        if (def) stack.push({ indent, name: def, held: new Set(), back: [] });
      }
    };
    for (let before = -1; before < givers.size; ) {
      before = givers.size;
      walk((code, fn) => {
        const back = /^return (.*)$/.exec(code)?.[1];
        if (back && fn.name && [...pySources(back)].some((e) => /^\w+$/.test(e) && fn.held.has(e))) givers.add(fn.name);
      });
    }
    walk((code, { held }) => {
      for (const m of code.matchAll(/\.\s*(?:get|setdefault|pop)\(\s*["']([^"']+)["']|\[\s*["']([^"']+)["']\s*\]/g)) {
        const isIndex = m[2] !== undefined;
        const after = code.slice(m.index + m[0].length);
        if (isIndex && (/^\s*=(?!=)/.test(after) || (/^del\b/.test(code) && /^\s*(?:,|$)/.test(after)))) continue;
        if (isBlock(pyBefore(code, m.index), held)) add(m[1] ?? m[2]);
      }
      for (const m of code.matchAll(/["']([^"']+)["']\s+(?:not\s+)?in\s+/g)) {
        const rest = code.slice(m.index + m[0].length);
        let end = 0;
        while (end < rest.length && /[\w.([]/.test(rest[end])) end = pyPast(rest, end);
        if (isBlock(rest.slice(0, end), held)) add(m[1]);
      }
      if (/^for\b/.test(code) && held.size && isBlock(/\sin\s(.*):$/.exec(code)?.[1]?.replace(/\.(?:items|keys)\(\)$/, "") ?? "", held)) notes.push(`${rel}: a loop goes over the block (${code.slice(0, 60)})`);
    });
  }
  return { keys, notes };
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
