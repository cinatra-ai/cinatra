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
import ts from "typescript";

const isText = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
const METADATA_NAMES = new Set(["metadata", "meta", "md"]);

function unwrap(node) {
  let n = node;
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n)) n = n.expression;
  return n;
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
    this.imports = new Map();
    this.fns = [];
    this.calls = [];
    this.nodes = [];
    const visit = (n) => {
      this.nodes.push(n);
      if (ts.isVariableDeclaration(n) || ts.isParameter(n)) this.declare(n.name, n, null);
      else if (ts.isImportSpecifier(n)) this.imports.set(n.name.text, (n.propertyName ?? n.name).text);
      if (ts.isCallExpression(n)) this.calls.push(n);
      if (isFn(n)) {
        const name = n.name ? propertyName(n.name) : ts.isVariableDeclaration(n.parent) ? propertyName(n.parent.name) : null;
        this.fns.push({ node: n, name });
      }
      ts.forEachChild(n, visit);
    };
    visit(this.sf);
  }
  declare(name, decl, key) {
    if (ts.isIdentifier(name)) {
      const scope = ts.isParameter(decl) ? decl.parent : scopeOf(decl);
      if (!this.scopes.has(scope)) this.scopes.set(scope, new Map());
      this.scopes.get(scope).set(name.text, { decl, key });
    } else if (ts.isObjectBindingPattern(name)) {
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

/**
 * The keys a set of TypeScript files reads on, or admits in a zod shape for,
 * `metadata.cinatra`. `files`: `[{ rel, text }]`. Returns `{ reads, admits }`,
 * each a Map from the key to its files.
 */
export function tsFlowKeys(files) {
  const parsed = [];
  const returning = new Set(); // function names whose result is the block
  const params = new Set(); // parameter declarations that receive the block
  const byName = new Map();
  const taken = new Set();
  /** Parse each file not parsed yet whose text `wanted` accepts. */
  const take = (wanted) => {
    for (const { rel, text } of files) {
      if (taken.has(rel) || !wanted(text)) continue;
      taken.add(rel);
      const f = new TsFile(rel, text);
      parsed.push(f);
      for (const fn of f.fns) if (fn.name) byName.set(fn.name, [...(byName.get(fn.name) ?? []), { f, fn }]);
    }
  };
  // The files that spell the block as a property, then below those that call a
  // function which returns it, or declare one that is given it.
  take((text) => /[.{,([]\s*["'`]?cinatra(?![\w-]|\.ai\b)/.test(text));
  /** The functions a called name means: one of the same file, else the one it imports. */
  const callees = (f, call) => {
    const c = unwrap(call.expression);
    if (!ts.isIdentifier(c)) return [];
    const own = (byName.get(c.text) ?? []).filter((e) => e.f === f);
    return own.length || !f.imports.has(c.text) ? own : (byName.get(f.imports.get(c.text)) ?? []);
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
      } else if (ts.isCallExpression(n) && callees(f, n).some((e) => returning.has(e.fn.node))) return true;
    }
    return false;
  };

  for (let changed = true; changed; ) {
    changed = false;
    const givers = new Set();
    const takers = new Set();
    for (const f of parsed) {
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
          const name = f.fns.find((e) => e.node === fn)?.name;
          if (name) givers.add(name);
          changed = true;
        }
      }
      for (const call of f.calls) {
        call.arguments.forEach((arg, i) => {
          if (!isBlock(f, arg)) return;
          const c = unwrap(call.expression);
          if (ts.isIdentifier(c) && f.imports.has(c.text)) takers.add(f.imports.get(c.text));
          for (const e of callees(f, call)) {
            const p = e.fn.node.parameters[i];
            if (!p || params.has(p)) continue;
            params.add(p);
            changed = true;
          }
        });
      }
    }
    const before = parsed.length;
    const any = (names) => `(?:${[...names].join("|")})`;
    if (givers.size) take((text) => new RegExp(`\\b${any(givers)}\\b`).test(text));
    if (takers.size) take((text) => new RegExp(`\\bexport\\s+(?:async\\s+)?(?:function|const)\\s+${any(takers)}\\b`).test(text));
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
        if (!arg || !isText(arg) || !callees(g, call).some((e) => e.fn.node === hit.decl.parent)) continue;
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
        let outer = n;
        while (outer.parent && unwrap(outer.parent) === unwrap(n) && outer.parent !== n) outer = outer.parent;
        const p = outer.parent;
        const isWrite = (p && ts.isBinaryExpression(p) && p.left === outer && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) || (p && ts.isDeleteExpression(p));
        if (!isWrite && isBlock(f, a.base)) add(reads, a.name, f);
      } else if (ts.isElementAccessExpression(n)) {
        if (ts.isDeleteExpression(n.parent) || !isBlock(f, n.expression)) continue;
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

/** The keys a set of Python files reads on `metadata.cinatra`, as a Map from the key to its files. */
export function pyFlowKeys(files) {
  const reads = new Map();
  for (const { rel, text } of files) {
    // Whole-line comments go; a docstring holds no read of the forms below.
    const lines = text.split("\n").filter((l) => !/^\s*#/.test(l));
    const flat = lines.join("\n").replace(/\(\s*\n\s*/g, "(").replace(/\n\s*\)/g, ")");
    const GET = String.raw`\.(?:get|setdefault)\(\s*["']cinatra["']`;
    const blocks = flat.split(/\n(?=(?:async\s+)?def |class )/);
    // Functions whose returned name was taken from `.get("cinatra")`.
    const givers = [];
    for (const b of blocks) {
      const name = /^(?:async\s+)?def (\w+)/.exec(b)?.[1];
      const v = [...b.matchAll(new RegExp(String.raw`(\w+)\s*(?::[^=\n]+)?=[^\n]*${GET}`, "g"))].map((m) => m[1]);
      if (name && v.some((x) => new RegExp(String.raw`return ${x}(?:\s+if\b|\s*$)`, "m").test(b))) givers.push(name);
    }
    const from = givers.length ? `(?:${GET}|\\b(?:${givers.join("|")})\\()` : GET;
    const add = (k) => reads.set(k, new Set([...(reads.get(k) ?? []), rel]));
    for (const b of blocks) {
      const vars = new Set([...b.matchAll(new RegExp(String.raw`(\w+)\s*(?::[^=\n]+)?=(?!=)[^\n]*${from}`, "g"))].map((m) => m[1]));
      for (const v of vars) {
        for (const m of b.matchAll(new RegExp(String.raw`\b${v}(?:\.get\(\s*|\[)["'](\w+)["']`, "g"))) add(m[1]);
        for (const m of b.matchAll(new RegExp(String.raw`["'](\w+)["'] (?:not )?in ${v}\b`, "g"))) add(m[1]);
      }
      for (const m of b.matchAll(new RegExp(String.raw`${from}[^\n]*?\)(?:\s*or \{\}\))?(?:\.get\(\s*|\[)["'](\w+)["']`, "g"))) add(m[1]);
      for (const m of b.matchAll(/\["cinatra"\](?:\.get\(\s*|\[)["'](\w+)["'](?!\]\s*=)/g)) add(m[1]);
    }
  }
  return reads;
}
