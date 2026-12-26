#!/usr/bin/env node
// CI gate: CORE KEEPS NO RULE THAT DRAWS A FIELD BY ITS NAME, A TOOL OR A DOMAIN KIND
// (cinatra#5849, part of cinatra#5056).
//
// Core decides how some agent inputs are drawn by rules keyed to one domain: a field
// renderer condition that reads the field's name, a kind table and a translator table
// whose keys are domain kinds, and an enricher keyed by property names. This check finds
// them by their STRUCTURE. It keeps no list of names and no data about any extension.
// The rules that stand on main when the check lands are recorded once, each with its
// issue, and that record only shrinks.
//
// FOUR READINGS (the stated scope; see core-domain-keyed-rule-gate.md):
//   (a) conditions: every function core declares with the type `FieldRendererCondition`
//       (a `const` annotated with it, or the function returned by a factory whose return
//       type is it), and every `condition` of a `fieldRendererRegistry.register({...})`
//       call (an inline function, a same-file or imported function, or the function a
//       called factory returns). A condition is an item when it is not a strict-id
//       condition AND it reads its first parameter (the field name) or compares a value
//       that is not the binding id with a string literal or a literal list. A strict-id
//       condition returns true only when the schema's `x-renderer` equals an id.
//   (b) kinds: every key of a top-level object-literal table whose declared type names
//       one of core's drawing contract types (`FieldRendererProps`,
//       `FieldRendererCondition`, `MidRunTranslator`) and that is not a component of the
//       renderer's own catalogue. The catalogue is read from its declaration in the
//       surface reader (`packages/agent-ui-protocol/src/a2ui-surface-reader.ts`): the
//       member names of the `default` and `custom` parts of `A2UI_SURFACE_CATALOGUE`.
//       A name counts only when the surface renderer also draws it: a member name of
//       `A2UI_SURFACE_DRAWERS` (`packages/agents/src/a2ui-surface-renderer.tsx`). A
//       declared name the renderer does not draw fails.
//   (c) property-keyed: every lookup of a JSON schema's PROPERTY NAME in a literal: the
//       key of `Object.entries` / `Object.keys` / `for...in` over `<x>.properties` (also
//       through a same-file const, or a parameter that a same-file call passes it to),
//       followed into the values derived from it and one hop into a same-file function it
//       is passed to, compared with a string literal or looked up in a literal list or an
//       object-literal table.
//   (d) kind literals: every string literal (also a template literal without a
//       substitution) whose text is a kind item of (b), outside the key position of the
//       tables (b) reads and outside a module specifier (static and dynamic import,
//       export-from, import type, import-equals, `require`, `require.resolve`, a
//       `declare module` name); and every string literal inside a value of such a table (for
//       example a kind's bare aliases). A literal is keyed by its file, the declaration
//       or function that holds it, and its text, with the number of times it stands there.
//
// DATA (beside this script): core-domain-keyed-rule-gate.recorded.json, sections
//   `conditions` ({ file, name, readsFieldName, literals, comparisons, issue }),
//   `kinds` ({ file, table, key, issue }), `propertyKeyed` ({ file, name, literals,
//   lookups, issue }) and `kindLiterals` ({ file, where, literal, count, issue }).
//
// JUDGMENT: an item not on the list fails; a listed item that is gone fails (remove it);
//   a listed condition or property-keyed rule that reads more (a new literal, more
//   comparisons, the field name newly read) fails as widened; one that reads less fails
//   until its entry is lowered. Against the base branch (scripts/audit/lib/floor-base-guard.mjs,
//   CORE_DOMAIN_KEYED_RULE_BASE, else the pull request's base branch) a new entry or a
//   widened entry fails. A base that holds neither this script nor the list is the change
//   that introduces the check. A section the base list does not hold is introduced by
//   that change: its entries are not compared on that run (once on the base, it is).
//
// NOT READ (stated limits, written into the documentation): a condition declared without
//   the type and reached other than by a register call; a table without a declared type
//   naming a contract type, or built by a function; a computed lookup; a wrapper in
//   another file (more than the one hop); a list imported more than one hop away;
//   shadowed names; the message-shape rule of the context selector (no structural
//   reading tells it from a generic message check); a register call's `condition` written
//   as a shorthand, a method, a ternary, a logical expression or a property-access factory
//   call; a kind that is not a key of a table (b) reads; a literal built at run time;
//   deliberate disguise (for example a kind's text spelled with escapes, which the raw-text
//   prefilter of (d) does not see).

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import tsDefault from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
const TAG = "[core-domain-keyed-rule]";

export const RECORDED_REL = "scripts/audit/core-domain-keyed-rule-gate.recorded.json";
export const GATE_REL = "scripts/audit/core-domain-keyed-rule-gate.mjs";
export const BASE_VAR = "CORE_DOMAIN_KEYED_RULE_BASE";
/** The module that declares the catalogue (the surface reader): the components the reader accepts and the renderer draws. */
export const CATALOGUE_REL = "packages/agent-ui-protocol/src/a2ui-surface-reader.ts";
/** The catalogue's declaration in that module (its `default` and `custom` parts). */
export const CATALOGUE_NAME = "A2UI_SURFACE_CATALOGUE";
/** The surface renderer, and its one map from a component name to its drawing. */
export const DRAWINGS_REL = "packages/agents/src/a2ui-surface-renderer.tsx";
export const DRAWINGS_NAME = "A2UI_SURFACE_DRAWERS";
export const ISSUE_RE = /^cinatra#\d+$/;

/** Core's own contract types for drawing a field or a surface (reading b). */
const DRAWING_TYPES = new Set(["FieldRendererProps", "FieldRendererCondition", "MidRunTranslator"]);
const CONDITION_TYPE = "FieldRendererCondition";
const REGISTRY = "fieldRendererRegistry";
/** The schema keyword that names the binding id (core's own contract). */
const ID_KEY = "x-renderer";
const ID_PROP = "xRenderer";
const LOOKUP_METHODS = new Set(["includes", "has", "indexOf", "startsWith", "endsWith"]);
const EQUALITY_METHODS = new Set(["includes", "has"]);
const ITERATING_METHODS = new Set(["forEach", "map", "filter", "some", "every", "find", "flatMap", "reduce"]);

// ---------------------------------------------------------------------------
// FILES

const CODE_FILE_RE = /\.(?:ts|tsx|mts|js|mjs)$/;
const EXEMPT_RE =
  /(?:\.(?:test|spec|stories)\.[mc]?[tj]sx?$|\.d\.ts$|(?:^|\/)(?:__tests__|__fixtures__|__mocks__|__stubs__|node_modules)\/|^src\/lib\/generated\/|^src\/app\/design-fixtures\/)/;

/** Is `rel` a core code file this check reads? */
export function isScanFile(rel) {
  if (!CODE_FILE_RE.test(rel) || EXEMPT_RE.test(rel)) return false;
  return rel.startsWith("src/") || /^packages\/[^/]+\/src\//.test(rel);
}

function walk(root, rel, acc) {
  let entries;
  try {
    entries = readdirSync(join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(root, r, acc);
    else if (e.isFile() && isScanFile(r)) acc.push(r);
  }
}

/** The core code files the check reads (repo-relative, sorted). */
export function listScanFiles(repoRoot) {
  const acc = [];
  walk(repoRoot, "src", acc);
  let pkgs = [];
  try {
    pkgs = readdirSync(join(repoRoot, "packages"), { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    pkgs = [];
  }
  for (const p of pkgs) walk(repoRoot, `packages/${p.name}/src`, acc);
  return acc.sort();
}

function scriptKind(rel) {
  if (rel.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (rel.endsWith(".js") || rel.endsWith(".mjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function makeReader(repoRoot) {
  const cache = new Map();
  return (rel) => {
    if (cache.has(rel)) return cache.get(rel);
    let sf = null;
    const abs = join(repoRoot, rel);
    if (existsSync(abs)) {
      const text = readFileSync(abs, "utf8");
      sf = { text, sf: ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel)) };
    }
    cache.set(rel, sf);
    return sf;
  };
}

// ---------------------------------------------------------------------------
// SYNTAX HELPERS

function unwrap(e) {
  let x = e;
  for (;;) {
    if (!x) return x;
    if (
      ts.isParenthesizedExpression(x) ||
      ts.isAsExpression(x) ||
      ts.isNonNullExpression(x) ||
      ts.isTypeAssertionExpression(x) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(x))
    ) {
      x = x.expression;
      continue;
    }
    return x;
  }
}

/** Unwrap and also read through `Object.freeze(x)`. */
function unwrapValue(e) {
  const x = unwrap(e);
  if (
    x &&
    ts.isCallExpression(x) &&
    ts.isPropertyAccessExpression(x.expression) &&
    ts.isIdentifier(x.expression.expression) &&
    x.expression.expression.text === "Object" &&
    x.expression.name.text === "freeze" &&
    x.arguments.length === 1
  ) {
    return unwrap(x.arguments[0]);
  }
  return x;
}

const isStr = (e) => !!e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e));
const isFn = (e) => !!e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e));
const isFnLike = (n) =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n);

function lastName(n) {
  if (ts.isIdentifier(n)) return n.text;
  if (ts.isQualifiedName(n)) return n.right.text;
  if (ts.isPropertyAccessExpression(n)) return n.name.text;
  return null;
}

function typeNames(t, out = new Set()) {
  if (!t) return out;
  const visit = (n) => {
    if (ts.isTypeReferenceNode(n)) {
      const nm = lastName(n.typeName);
      if (nm) out.add(nm);
    }
    ts.forEachChild(n, visit);
  };
  visit(t);
  return out;
}

/** Is identifier `id` a reference (not a property name, a key or a declaration name)? */
function isReference(id) {
  const p = id.parent;
  if (!p) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p)) && p.name === id) return false;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isBindingElement(p)) && p.name === id) return false;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p)) return false;
  return true;
}

function enclosingFunction(n) {
  let p = n.parent;
  while (p && !isFnLike(p)) p = p.parent;
  return p ?? null;
}

function fnName(fn) {
  if (!fn) return "(module)";
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  const p = fn.parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (p && ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return p.name.text;
  // An anonymous function (a callback) is named by the nearest named function around it.
  for (let up = enclosingFunction(fn); up; up = enclosingFunction(up)) {
    const n = fnName(up);
    if (!n.startsWith("(")) return n;
  }
  return `(function at line ${fn.getSourceFile().getLineAndCharacterOfPosition(fn.getStart()).line + 1})`;
}

/** The local `const`/`let` declarations of a function body, by name (block scope ignored). */
function localDecls(fn) {
  const out = new Map();
  if (!fn || !fn.body) return out;
  const visit = (n) => {
    if (n !== fn && isFnLike(n)) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) out.set(n.name.text, n.initializer);
    ts.forEachChild(n, visit);
  };
  visit(fn.body);
  return out;
}

/** Top-level declarations and imports of a source file. */
function moduleScope(sf) {
  const decls = new Map(); // name -> { init?, fn? }
  const imports = new Map(); // local -> { spec, name }
  const exportAs = new Map(); // exported name -> local
  const reexports = new Map(); // exported name -> { spec, name }
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) {
          decls.set(d.name.text, { init: d.initializer, decl: d });
          if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) exportAs.set(d.name.text, d.name.text);
        }
      }
    } else if (ts.isFunctionDeclaration(st) && st.name) {
      decls.set(st.name.text, { fn: st, decl: st });
      if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) exportAs.set(st.name.text, st.name.text);
    } else if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.importClause) {
      const spec = st.moduleSpecifier.text;
      const nb = st.importClause.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (el.isTypeOnly) continue;
          imports.set(el.name.text, { spec, name: (el.propertyName ?? el.name).text });
        }
      }
    } else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        const exported = el.name.text;
        const local = (el.propertyName ?? el.name).text;
        if (st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) reexports.set(exported, { spec: st.moduleSpecifier.text, name: local });
        else exportAs.set(exported, local);
      }
    }
  }
  return { decls, imports, exportAs, reexports };
}

// ---------------------------------------------------------------------------
// RESOLUTION (same file, one import hop; a workspace package through its src/index)

function makeResolver(repoRoot, read) {
  const scopes = new Map();
  const scopeOf = (rel) => {
    if (!scopes.has(rel)) {
      const r = read(rel);
      scopes.set(rel, r ? moduleScope(r.sf) : null);
    }
    return scopes.get(rel);
  };
  let pkgDirs = null;
  const packageDir = (name) => {
    if (!pkgDirs) {
      pkgDirs = new Map();
      try {
        for (const d of readdirSync(join(repoRoot, "packages"), { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          try {
            const pj = JSON.parse(readFileSync(join(repoRoot, "packages", d.name, "package.json"), "utf8"));
            if (typeof pj.name === "string") pkgDirs.set(pj.name, `packages/${d.name}`);
          } catch {
            /* a package without a readable manifest is not resolved */
          }
        }
      } catch {
        /* no packages */
      }
    }
    return pkgDirs.get(name) ?? null;
  };
  const fileFor = (base) => {
    const stem = base.replace(/\.(?:js|mjs)$/, "");
    for (const c of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.mjs`, `${stem}.js`, `${stem}/index.ts`, `${stem}/index.tsx`]) {
      if (existsSync(join(repoRoot, c)) && read(c)) return c;
    }
    return null;
  };
  /** The repo file a module specifier names from `fromRel`, or null. */
  const resolveSpec = (fromRel, spec) => {
    if (spec.startsWith("./") || spec.startsWith("../")) return fileFor(posix.normalize(posix.join(posix.dirname(fromRel), spec)));
    if (spec.startsWith("@/")) return fileFor(`src/${spec.slice(2)}`);
    const dir = packageDir(spec);
    return dir ? fileFor(`${dir}/src/index`) : null;
  };
  /**
   * Resolve a name exported by `rel`: { rel, init?, fn? } or null. Follows one
   * `export { x } from "./y"` re-export.
   */
  const exported = (rel, name, hops = 0) => {
    const s = scopeOf(rel);
    if (!s) return null;
    const local = s.exportAs.get(name);
    if (local && s.decls.has(local)) return { rel, ...s.decls.get(local) };
    const re = s.reexports.get(name);
    if (re && hops < 1) {
      const target = resolveSpec(rel, re.spec);
      return target ? exported(target, re.name, hops + 1) : null;
    }
    return null;
  };
  /** Resolve identifier `name` at module level of `rel` (a local declaration or one import hop). */
  const moduleName = (rel, name) => {
    const s = scopeOf(rel);
    if (!s) return null;
    if (s.decls.has(name)) return { rel, ...s.decls.get(name) };
    const imp = s.imports.get(name);
    if (!imp) return null;
    const target = resolveSpec(rel, imp.spec);
    return target ? exported(target, imp.name) : null;
  };
  return { moduleName, scopeOf, resolveSpec };
}

/** The function a declaration holds (`function f` or `const f = () => ...`), or null. */
function fnOf(res) {
  if (!res) return null;
  if (res.fn) return res.fn;
  const v = unwrap(res.init);
  return isFn(v) ? v : null;
}

/** A literal string list: an array literal of strings, `new Set([...])`, through a const. */
function literalList(expr, ctx, depth = 0) {
  const x = unwrapValue(expr);
  if (!x || depth > 3) return null;
  if (ts.isArrayLiteralExpression(x)) {
    if (!x.elements.length || !x.elements.every((el) => isStr(unwrap(el)))) return null;
    return x.elements.map((el) => unwrap(el).text);
  }
  if (ts.isNewExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === "Set" && x.arguments?.length === 1) {
    return literalList(x.arguments[0], ctx, depth + 1);
  }
  if (ts.isIdentifier(x)) {
    const local = ctx.fn ? localDecls(ctx.fn).get(x.text) : undefined;
    if (local) return literalList(local, ctx, depth + 1);
    const res = ctx.resolver.moduleName(ctx.rel, x.text);
    if (res?.init) return literalList(res.init, { ...ctx, rel: res.rel, fn: null }, depth + 1);
  }
  return null;
}

/** The keys of an object-literal table named by `expr` (through a const), or null. */
function tableKeys(expr, ctx) {
  const x = unwrapValue(expr);
  if (!x || !ts.isIdentifier(x)) return null;
  const local = ctx.fn ? localDecls(ctx.fn).get(x.text) : undefined;
  const res = local ? { init: local } : ctx.resolver.moduleName(ctx.rel, x.text);
  const obj = res?.init ? unwrapValue(res.init) : null;
  if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
  const keys = [];
  for (const m of obj.properties) {
    const k = memberName(m);
    if (k === null) return null;
    keys.push(k);
  }
  return keys;
}

/** The fixed name of an object-literal member, or null. */
function memberName(m) {
  if (ts.isSpreadAssignment(m)) return null;
  if (ts.isShorthandPropertyAssignment(m)) return m.name.text;
  if (ts.isSetAccessorDeclaration(m)) return undefined;
  const n = m.name;
  if (!n) return null;
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n) || ts.isPrivateIdentifier(n)) return n.text;
  if (ts.isComputedPropertyName(n) && isStr(unwrap(n.expression))) return unwrap(n.expression).text;
  return null;
}

// ---------------------------------------------------------------------------
// (a) CONDITIONS

/** Does `expr` read the binding id (`schema["x-renderer"]`, `.xRenderer`, a local alias, a same-file helper)? */
function readsId(expr, ctx, seen = new Set()) {
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (ts.isElementAccessExpression(n) && isStr(unwrap(n.argumentExpression)) && unwrap(n.argumentExpression).text === ID_KEY) {
      found = true;
      return;
    }
    if (ts.isPropertyAccessExpression(n) && n.name.text === ID_PROP) {
      found = true;
      return;
    }
    if (ts.isIdentifier(n) && isReference(n) && !seen.has(n.text)) {
      const local = ctx.locals.get(n.text);
      if (local) {
        seen.add(n.text);
        if (readsId(local, ctx, seen)) found = true;
        return;
      }
    }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && !seen.has(`fn:${n.expression.text}`)) {
      seen.add(`fn:${n.expression.text}`);
      const res = ctx.resolver.moduleName(ctx.rel, n.expression.text);
      const f = res && res.rel === ctx.rel ? fnOf(res) : null;
      if (f?.body && readsId(f.body, { ...ctx, locals: localDecls(f) }, seen)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return found;
}

const EQ_OPS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);
const POSITIVE_EQ = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken]);

/** Is `e` a positive equality test on the binding id? */
function isIdEquality(e, ctx) {
  const x = unwrap(e);
  if (ts.isBinaryExpression(x) && POSITIVE_EQ.has(x.operatorToken.kind)) {
    const l = unwrap(x.left);
    const r = unwrap(x.right);
    if (ts.isTypeOfExpression(l) || ts.isTypeOfExpression(r)) return false;
    return readsId(l, ctx) || readsId(r, ctx);
  }
  if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && EQUALITY_METHODS.has(x.expression.name.text)) {
    return x.arguments.length >= 1 && readsId(x.arguments[0], ctx);
  }
  return false;
}

/** Does `e` hold only when the binding id matches (an id equality, or a `&&` chain holding one)? */
function requiresId(e, ctx) {
  const x = unwrap(e);
  if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return requiresId(x.left, ctx) || requiresId(x.right, ctx);
  }
  return isIdEquality(x, ctx);
}

const isReturnFalse = (s) => {
  if (ts.isBlock(s) && s.statements.length === 1) return isReturnFalse(s.statements[0]);
  return ts.isReturnStatement(s) && !!s.expression && unwrap(s.expression).kind === ts.SyntaxKind.FalseKeyword;
};

/**
 * A STRICT-ID condition returns true only when the binding id matches: its body is
 * one expression that requires the id, or a block of declarations and `if (...) return
 * false;` guards that ends in `return <expression that requires the id>`.
 */
function isStrictId(fn, ctx) {
  if (!fn.body) return false;
  if (!ts.isBlock(fn.body)) return requiresId(fn.body, ctx);
  const sts = fn.body.statements;
  if (!sts.length) return false;
  for (let i = 0; i < sts.length - 1; i++) {
    const s = sts[i];
    if (ts.isVariableStatement(s)) continue;
    if (ts.isIfStatement(s) && !s.elseStatement && isReturnFalse(s.thenStatement)) continue;
    return false;
  }
  const last = sts[sts.length - 1];
  return ts.isReturnStatement(last) && !!last.expression && requiresId(last.expression, ctx);
}

/**
 * Judge ONE node (not its children): when it compares a subject value that is not the
 * binding id with a string literal, a literal list or the keys of an object-literal
 * table, the literals it compares with; else null. A `typeof` test is never one.
 */
function literalComparisonAt(n, ctx, isSubject) {
  if (ts.isBinaryExpression(n) && EQ_OPS.has(n.operatorToken.kind)) {
    const l = unwrap(n.left);
    const r = unwrap(n.right);
    if (ts.isTypeOfExpression(l) || ts.isTypeOfExpression(r)) return null;
    const lit = isStr(l) ? l : isStr(r) ? r : null;
    const other = lit === l ? r : l;
    return lit && !isStr(other) && !readsId(other, ctx) && isSubject(other) ? [lit.text] : null;
  }
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && LOOKUP_METHODS.has(n.expression.name.text)) {
    const recv = n.expression.expression;
    const arg = n.arguments[0];
    if (!arg || readsId(recv, ctx) || readsId(arg, ctx)) return null;
    const list = literalList(recv, ctx);
    if (list) return isSubject(arg) ? [...list, ...(isStr(unwrap(arg)) ? [unwrap(arg).text] : [])] : null;
    return isStr(unwrap(arg)) && isSubject(recv) ? [unwrap(arg).text] : null;
  }
  if (ts.isElementAccessExpression(n)) {
    const a = n.argumentExpression;
    if (isStr(unwrap(a)) || !isSubject(a) || readsId(a, ctx)) return null;
    const keys = tableKeys(n.expression, ctx);
    return keys && keys.length ? keys : null;
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword) {
    if (!isSubject(n.left)) return null;
    const keys = tableKeys(n.right, ctx);
    return keys && keys.length ? keys : null;
  }
  if (ts.isSwitchStatement(n)) {
    if (readsId(n.expression, ctx) || !isSubject(n.expression)) return null;
    const labels = n.caseBlock.clauses.filter((c) => ts.isCaseClause(c) && isStr(unwrap(c.expression))).map((c) => unwrap(c.expression).text);
    return labels.length ? labels : null;
  }
  return null;
}

/** The literal comparisons of a body on values that are not the binding id. */
function literalComparisons(body, ctx, isSubject = () => true) {
  const literals = [];
  let count = 0;
  const visit = (n) => {
    const hit = literalComparisonAt(n, ctx, isSubject);
    if (hit) {
      count += 1;
      literals.push(...hit);
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return { literals: [...new Set(literals)].sort(), count };
}

/** Does the body read identifier `name` (the field-name parameter)? */
function readsName(body, name) {
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text === name && isReference(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return found;
}

/** Judge one condition function: an item, or null. */
export function judgeCondition(fn, ctx) {
  const c = { ...ctx, fn, locals: localDecls(fn) };
  if (isStrictId(fn, c)) return null;
  const p0 = fn.parameters[0];
  const readsFieldName = !!(p0 && ts.isIdentifier(p0.name) && fn.body && readsName(fn.body, p0.name.text));
  const cmp = fn.body ? literalComparisons(fn.body, c) : { literals: [], count: 0 };
  if (!readsFieldName && cmp.count === 0) return null;
  return { readsFieldName, literals: cmp.literals, comparisons: cmp.count };
}

/** The functions a factory returns (its expression body, or each direct `return <function>`). */
function returnedFunctions(fn) {
  const out = [];
  if (!fn.body) return out;
  if (!ts.isBlock(fn.body)) {
    const v = unwrap(fn.body);
    if (isFn(v)) out.push(v);
    return out;
  }
  const visit = (n) => {
    if (isFnLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression && isFn(unwrap(n.expression))) out.push(unwrap(n.expression));
    ts.forEachChild(n, visit);
  };
  for (const s of fn.body.statements) visit(s);
  return out;
}

/** Is type node `t` the condition type itself (`FieldRendererCondition`, also qualified)? */
function isConditionType(t) {
  return !!t && ts.isTypeReferenceNode(t) && lastName(t.typeName) === CONDITION_TYPE;
}

function isRegistryRegister(call) {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "register") return false;
  return lastName(callee.expression) === REGISTRY;
}

/** Collect the conditions of one file into `out` (a Map keyed `file :: name`). */
function collectConditions(rel, sf, resolver, out) {
  const ctxFor = (r) => ({ rel: r, resolver });
  const put = (r, name, fn) => {
    const key = `${r} :: ${name}`;
    let k = key;
    for (let i = 2; out.has(k) && out.get(k).fn !== fn; i++) k = `${key} #${i}`;
    if (!out.has(k)) out.set(k, { file: r, name: k.slice(r.length + 4), fn, ctx: ctxFor(r) });
  };
  const putFactory = (r, name, factory) => {
    const fns = returnedFunctions(factory);
    fns.forEach((f, i) => put(r, i === 0 ? name : `${name} #${i + 1}`, f));
  };
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.type && isFn(unwrap(n.initializer))) {
      // `const c: FieldRendererCondition = (...) => ...` is a condition;
      // `const f: (...) => FieldRendererCondition = (...) => ...` is a factory.
      if (isConditionType(n.type)) put(rel, n.name.text, unwrap(n.initializer));
      else if (ts.isFunctionTypeNode(n.type) && isConditionType(n.type.type)) putFactory(rel, n.name.text, unwrap(n.initializer));
    }
    if (isFnLike(n) && n.type && isConditionType(n.type)) {
      putFactory(rel, fnName(n), n);
    }
    if (ts.isCallExpression(n) && isRegistryRegister(n) && n.arguments[0] && ts.isObjectLiteralExpression(unwrap(n.arguments[0]))) {
      const obj = unwrap(n.arguments[0]);
      const prop = obj.properties.find((p) => ts.isPropertyAssignment(p) && memberName(p) === "condition");
      const idProp = obj.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && memberName(p) === "id");
      const idText = idProp ? (ts.isPropertyAssignment(idProp) ? idProp.initializer.getText() : "id") : "?";
      if (prop) {
        const v = unwrap(prop.initializer);
        if (isFn(v)) put(rel, `register(${idText})`, v);
        else if (ts.isIdentifier(v)) {
          const enclosing = enclosingFunction(n);
          const local = enclosing ? localDecls(enclosing).get(v.text) : undefined;
          if (local && isFn(unwrap(local))) put(rel, v.text, unwrap(local));
          else {
            const res = resolver.moduleName(rel, v.text);
            const f = fnOf(res);
            if (f) put(res.rel, v.text === fnName(f) ? v.text : fnName(f), f);
          }
        } else if (ts.isCallExpression(v) && ts.isIdentifier(v.expression)) {
          const res = resolver.moduleName(rel, v.expression.text);
          const f = fnOf(res);
          if (f) putFactory(res.rel, fnName(f), f);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

// ---------------------------------------------------------------------------
// (b) KINDS

/**
 * The renderer's own catalogue: the member names of the `default` and `custom`
 * parts of the top-level `A2UI_SURFACE_CATALOGUE` object literal declared in the
 * surface reader (the reader and the renderer both take their components from
 * it). Fails closed when the module, the declaration or a part is absent, a part
 * is not an object literal, or a part has a member without a fixed name.
 */
export function readCatalogue(repoRoot, read = makeReader(repoRoot)) {
  const r = read(CATALOGUE_REL);
  if (!r) return { ok: false, reason: `${CATALOGUE_REL} is absent` };
  let decl = null;
  for (const st of r.sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === CATALOGUE_NAME) decl = d;
  }
  const obj = decl ? unwrapValue(decl.initializer) : null;
  if (!obj || !ts.isObjectLiteralExpression(obj)) return { ok: false, reason: `${CATALOGUE_REL} declares no ${CATALOGUE_NAME} object literal` };
  const names = new Set();
  for (const part of ["default", "custom"]) {
    const prop = obj.properties.find((p) => ts.isPropertyAssignment(p) && memberName(p) === part);
    const value = prop ? unwrapValue(prop.initializer) : null;
    if (!value || !ts.isObjectLiteralExpression(value)) return { ok: false, reason: `${CATALOGUE_NAME} has no \`${part}\` object literal` };
    for (const m of value.properties) {
      const k = memberName(m);
      if (k === undefined) continue;
      if (k === null) return { ok: false, reason: `a member of ${CATALOGUE_NAME}.${part} has no fixed name` };
      names.add(k);
    }
  }
  if (!names.size) return { ok: false, reason: `${CATALOGUE_NAME} names no component` };
  return { ok: true, names: [...names].sort() };
}

/**
 * The names the surface renderer draws: the member names of the top-level
 * `A2UI_SURFACE_DRAWERS` object literal in the renderer module (through `as`,
 * `satisfies` and `Object.freeze(...)`). Fails closed when the module or the
 * declaration is absent, it is not an object literal, or a member has no fixed name.
 */
export function readDrawings(repoRoot, read = makeReader(repoRoot)) {
  const r = read(DRAWINGS_REL);
  if (!r) return { ok: false, reason: `${DRAWINGS_REL} is absent` };
  let decl = null;
  for (const st of r.sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === DRAWINGS_NAME) decl = d;
  }
  const obj = decl ? unwrapValue(decl.initializer) : null;
  if (!obj || !ts.isObjectLiteralExpression(obj)) return { ok: false, reason: `${DRAWINGS_REL} declares no ${DRAWINGS_NAME} object literal` };
  const names = new Set();
  for (const m of obj.properties) {
    const k = memberName(m);
    if (k === undefined) continue;
    if (k === null) return { ok: false, reason: `a member of ${DRAWINGS_NAME} has no fixed name` };
    names.add(k);
  }
  return { ok: true, names: [...names].sort() };
}

/**
 * The drawing tables of one file: [{ table, keys, unreadable, members }]; `members`
 * holds each fixed-name member's key, its name node and its value node (for (d)).
 */
function collectTables(rel, sf) {
  const out = [];
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer) continue;
      const types = typeNames(d.type);
      let x = d.initializer;
      for (;;) {
        if (ts.isAsExpression(x) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(x))) typeNames(x.type, types);
        if (ts.isTypeAssertionExpression(x)) typeNames(x.type, types);
        const inner = ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isTypeAssertionExpression(x) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(x)) || ts.isNonNullExpression(x) ? x.expression : null;
        if (!inner) break;
        x = inner;
      }
      if (![...types].some((t) => DRAWING_TYPES.has(t))) continue;
      const obj = unwrapValue(d.initializer);
      if (!obj || !ts.isObjectLiteralExpression(obj)) continue;
      const keys = [];
      const unreadable = [];
      const members = [];
      for (const m of obj.properties) {
        const k = memberName(m);
        if (k === undefined) continue;
        if (k === null) unreadable.push(`line ${sf.getLineAndCharacterOfPosition(m.getStart()).line + 1}`);
        else {
          keys.push(k);
          members.push({ key: k, nameNode: m.name ?? null, value: m });
        }
      }
      out.push({ table: d.name.text, keys: [...new Set(keys)], unreadable, members });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// (c) PROPERTY-KEYED

/** Is `expr` a schema's `properties` map (directly, through a const, or a parameter a same-file call passes it to)? */
function isPropertiesExpr(expr, fn, rel, resolver, sf, depth = 0) {
  let x = unwrap(expr);
  if (!x || depth > 3) return false;
  if (ts.isBinaryExpression(x) && (x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || x.operatorToken.kind === ts.SyntaxKind.BarBarToken)) x = unwrap(x.left);
  if (ts.isPropertyAccessExpression(x) && x.name.text === "properties") return true;
  if (ts.isElementAccessExpression(x) && isStr(unwrap(x.argumentExpression)) && unwrap(x.argumentExpression).text === "properties") return true;
  if (!ts.isIdentifier(x)) return false;
  for (let f = fn; f; f = enclosingFunction(f)) {
    const local = localDecls(f).get(x.text);
    if (local) return isPropertiesExpr(local, f, rel, resolver, sf, depth + 1);
    const pi = f.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === x.text);
    if (pi >= 0) {
      const name = fnName(f);
      return callArgs(sf, name, pi).some((a) => isPropertiesExpr(a.arg, a.fn, rel, resolver, sf, depth + 1));
    }
  }
  const res = resolver.moduleName(rel, x.text);
  return !!(res && res.rel === rel && res.init && isPropertiesExpr(res.init, null, rel, resolver, sf, depth + 1));
}

/** The arguments at `index` of every same-file call of `name`: [{ arg, fn }]. */
function callArgs(sf, name, index) {
  const out = [];
  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name && n.arguments[index]) {
      out.push({ arg: n.arguments[index], fn: enclosingFunction(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** The key names bound by an iteration over a schema's properties in one file: [{ name, fn }]. */
function propertyKeySources(rel, sf, resolver) {
  const out = [];
  const firstName = (binding, entries) => {
    if (!binding) return null;
    if (!entries && ts.isIdentifier(binding)) return binding.text;
    if (entries && ts.isArrayBindingPattern(binding)) {
      const el = binding.elements[0];
      return el && ts.isBindingElement(el) && ts.isIdentifier(el.name) ? el.name.text : null;
    }
    return null;
  };
  const objectCall = (e) => {
    const x = unwrap(e);
    if (!x || !ts.isCallExpression(x) || !ts.isPropertyAccessExpression(x.expression)) return null;
    const recv = x.expression.expression;
    const m = x.expression.name.text;
    if (!ts.isIdentifier(recv) || recv.text !== "Object" || (m !== "entries" && m !== "keys") || !x.arguments[0]) return null;
    return { entries: m === "entries", arg: x.arguments[0] };
  };
  const visit = (n) => {
    if (ts.isForOfStatement(n) && ts.isVariableDeclarationList(n.initializer)) {
      const oc = objectCall(n.expression);
      const fn = enclosingFunction(n);
      if (oc && isPropertiesExpr(oc.arg, fn, rel, resolver, sf)) {
        const name = firstName(n.initializer.declarations[0]?.name, oc.entries);
        if (name) out.push({ name, fn: fn ?? null, scope: n.statement });
      }
    } else if (ts.isForInStatement(n) && ts.isVariableDeclarationList(n.initializer)) {
      const fn = enclosingFunction(n);
      if (isPropertiesExpr(n.expression, fn, rel, resolver, sf)) {
        const name = firstName(n.initializer.declarations[0]?.name, false);
        if (name) out.push({ name, fn: fn ?? null, scope: n.statement });
      }
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ITERATING_METHODS.has(n.expression.name.text)) {
      const oc = objectCall(n.expression.expression);
      const cb = n.arguments[0] && unwrap(n.arguments[0]);
      if (oc && isFn(cb) && isPropertiesExpr(oc.arg, enclosingFunction(n), rel, resolver, sf)) {
        const name = firstName(cb.parameters[n.expression.name.text === "reduce" ? 1 : 0]?.name, oc.entries);
        if (name) out.push({ name, fn: cb, scope: cb.body });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const NEGATIVE_EQ = new Set([ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

/** Does statement `s` leave without selecting (`return`, `return false|null|[]`, `continue`)? */
function isExit(s) {
  if (ts.isBlock(s) && s.statements.length === 1) return isExit(s.statements[0]);
  if (ts.isContinueStatement(s)) return true;
  if (!ts.isReturnStatement(s)) return false;
  const v = s.expression && unwrap(s.expression);
  return !v || v.kind === ts.SyntaxKind.FalseKeyword || v.kind === ts.SyntaxKind.NullKeyword || (ts.isArrayLiteralExpression(v) && !v.elements.length);
}

/**
 * Does the lookup at `n` SELECT a property when the name is in the literal (an allow
 * list), rather than leave it out (a deny list)? The polarity starts positive (negative
 * for `!==`/`!=`), flips under `!`, keeps through `&&`/`||` and parentheses, and an
 * `if` whose branch only leaves flips it once more: `if (!LIST.has(name)) return false`
 * selects; `LIST.includes(k)` negated inside a `filter` callback leaves names out.
 */
function selects(n, stopAt) {
  let p = ts.isBinaryExpression(n) && NEGATIVE_EQ.has(n.operatorToken.kind) ? -1 : 1;
  let cur = n;
  for (let parent = cur.parent; parent && cur !== stopAt; cur = parent, parent = parent.parent) {
    if (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent)) continue;
    if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) {
      p = -p;
      continue;
    }
    if (
      ts.isBinaryExpression(parent) &&
      (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      continue;
    }
    if (ts.isIfStatement(parent) && parent.expression === cur) return (isExit(parent.thenStatement) ? -p : p) > 0;
    break;
  }
  return p > 0;
}

/** Collect the property-keyed lookups of one file into `out` (a Map keyed `file :: name`). */
function collectPropertyKeyed(rel, sf, resolver, out) {
  const sources = propertyKeySources(rel, sf, resolver);
  if (!sources.length) return;
  const seenNodes = new Set();
  const judgeScope = (scopeNode, fn, derived, hops) => {
    // The values derived from the key in this function: a const whose initializer reads one.
    const locals = localDecls(fn);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [name, init] of locals) {
        if (!derived.has(name) && [...derived].some((d) => readsName(init, d))) {
          derived.add(name);
          grew = true;
        }
      }
    }
    const isSubject = (e) => [...derived].some((d) => readsName(e, d));
    const ctx = { rel, resolver, fn, locals };
    // Each node is judged once, on its own; the scope is walked node by node (a
    // nested function other than the scope's own is not entered).
    const visit = (n) => {
      if (n !== scopeNode && n !== fn && isFnLike(n)) return;
      if (!seenNodes.has(n)) {
        seenNodes.add(n);
        const hit = literalComparisonAt(n, ctx, isSubject);
        if (hit && selects(n, fn)) {
          const name = fnName(fn);
          const key = `${rel} :: ${name}`;
          const cur = out.get(key) ?? { file: rel, name, literals: new Set(), lookups: 0 };
          hit.forEach((l) => cur.literals.add(l));
          cur.lookups += 1;
          out.set(key, cur);
        }
      }
      if (hops < 1 && ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        n.arguments.forEach((a, i) => {
          if (!isSubject(a)) return;
          const res = resolver.moduleName(rel, n.expression.text);
          const f = res && res.rel === rel ? fnOf(res) : null;
          const p = f?.parameters[i];
          if (f?.body && p && ts.isIdentifier(p.name)) judgeScope(f.body, f, new Set([p.name.text]), hops + 1);
        });
      }
      ts.forEachChild(n, visit);
    };
    visit(scopeNode);
  };
  for (const s of sources) {
    if (!s.fn) continue;
    judgeScope(s.scope, s.fn, new Set([s.name]), 0);
  }
}

// ---------------------------------------------------------------------------
// (d) KIND LITERALS

/**
 * Where a literal stands: the function that holds it (a callback is named by the
 * nearest named function around it), else the top-level declaration, else `(module)`.
 */
function literalWhere(n) {
  const fn = enclosingFunction(n);
  if (fn) return fnName(fn);
  for (let p = n.parent; p; p = p.parent) {
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
    if ((ts.isClassDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p)) && p.name) return p.name.text;
  }
  return "(module)";
}

/**
 * Is string literal `n` a module specifier: it names a module, not a kind. The module
 * syntax forms are those that `moduleSpecifiersOf` in scripts/ci/core-extension-border-gate.mjs
 * reads (static `import … from` and `export … from`, `import x = require("…")`, a dynamic
 * `import("…")`, an `import("…")` type), plus the first argument of a call of `require` or
 * `require.resolve` and the name of a `declare module "…"` declaration. A string in
 * `new URL("…", import.meta.url)` is not a module specifier and stays read.
 */
function isModuleSpecifier(n) {
  const p = n.parent;
  if (!p) return false;
  if ((ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) && p.moduleSpecifier === n) return true;
  if (ts.isExternalModuleReference(p) && p.expression === n) return true;
  if (ts.isLiteralTypeNode(p) && p.parent && ts.isImportTypeNode(p.parent) && p.parent.argument === p) return true;
  if (ts.isModuleDeclaration(p) && p.name === n) return true;
  if (ts.isCallExpression(p) && p.arguments[0] === n) {
    const callee = p.expression;
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return true;
    if (ts.isIdentifier(callee) && callee.text === "require") return true;
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "require" && callee.name.text === "resolve") return true;
  }
  return false;
}

/**
 * The kind literals of one file into `out` (a Map keyed `file :: where :: literal`):
 * a string literal whose text is in `kindKeys`, outside the key position of a drawing
 * table (`skipNodes`), and every string literal inside a value of a drawing table of
 * this file (`tables`, keyed `<table>.<key>`). A literal in a table's value is counted
 * once, there.
 */
function collectKindLiterals(rel, sf, kindKeys, tables, out) {
  const add = (where, literal) => {
    const key = `${rel} :: ${where} :: ${literal}`;
    const cur = out.get(key) ?? { file: rel, where, literal, count: 0 };
    cur.count += 1;
    out.set(key, cur);
  };
  const skip = new Set();
  for (const t of tables) {
    for (const m of t.members) {
      if (m.nameNode) skip.add(m.nameNode);
      const where = `${t.table}.${m.key}`;
      const visit = (n) => {
        if (n === m.nameNode) return;
        skip.add(n);
        if (isStr(n)) add(where, n.text);
        ts.forEachChild(n, visit);
      };
      ts.forEachChild(m.value, visit);
    }
  }
  if (!kindKeys.size) return;
  const visit = (n) => {
    if (skip.has(n)) return;
    if (isStr(n) && kindKeys.has(n.text) && !isModuleSpecifier(n)) add(literalWhere(n), n.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

// ---------------------------------------------------------------------------
// THE SCAN

/**
 * Scan a tree. Returns { conditions, kinds, propertyKeyed, errors, counts } with
 * items as the recorded list writes them (without `issue`).
 */
export function scan(repoRoot, { files } = {}) {
  const read = makeReader(repoRoot);
  const resolver = makeResolver(repoRoot, read);
  const errors = [];
  const catalogue = readCatalogue(repoRoot, read);
  if (!catalogue.ok) errors.push(`the renderer's catalogue cannot be read: ${catalogue.reason}`);
  // A name counts as a catalogue component only when the catalogue declares it AND the
  // renderer's map draws it; a declared name the renderer does not draw fails.
  const drawings = readDrawings(repoRoot, read);
  if (!drawings.ok) errors.push(`the renderer's drawings cannot be read: ${drawings.reason}`);
  const drawn = new Set(drawings.ok ? drawings.names : []);
  const catalogueNames = new Set((catalogue.ok ? catalogue.names : []).filter((n) => drawn.has(n)));
  if (catalogue.ok && drawings.ok) {
    for (const n of catalogue.names) {
      if (!drawn.has(n)) errors.push(`${CATALOGUE_NAME} declares "${n}", which ${DRAWINGS_NAME} in ${DRAWINGS_REL} does not draw (a catalogue component is declared and drawn)`);
    }
  }
  const list = files ?? listScanFiles(repoRoot);
  const condMap = new Map();
  const kinds = [];
  const keyedMap = new Map();
  let tablesRead = 0;
  let conditionsRead = 0;
  const tablesOf = new Map();
  for (const rel of list) {
    const r = read(rel);
    if (!r) continue;
    if (r.text.includes(CONDITION_TYPE) || r.text.includes(REGISTRY)) collectConditions(rel, r.sf, resolver, condMap);
    if ([...DRAWING_TYPES].some((t) => r.text.includes(t))) {
      const tables = collectTables(rel, r.sf);
      if (tables.length) tablesOf.set(rel, tables);
      for (const t of tables) {
        tablesRead += 1;
        for (const u of t.unreadable) errors.push(`${rel} :: ${t.table}: a member at ${u} has no fixed name (a spread or a computed key)`);
        for (const key of t.keys) if (!catalogueNames.has(key)) kinds.push({ file: rel, table: t.table, key });
      }
    }
    if (r.text.includes("properties")) collectPropertyKeyed(rel, r.sf, resolver, keyedMap);
  }
  // (d) The kind items of (b) are the texts read; a catalogue component is not one.
  const kindKeys = new Set(kinds.map((k) => k.key));
  const literalMap = new Map();
  for (const rel of list) {
    const r = read(rel);
    if (!r) continue;
    const tables = tablesOf.get(rel) ?? [];
    if (!tables.length && ![...kindKeys].some((k) => r.text.includes(k))) continue;
    collectKindLiterals(rel, r.sf, kindKeys, tables, literalMap);
  }
  const conditions = [];
  for (const c of [...condMap.values()]) {
    conditionsRead += 1;
    const j = judgeCondition(c.fn, c.ctx);
    if (j) conditions.push({ file: c.file, name: c.name, ...j });
  }
  const propertyKeyed = [...keyedMap.values()].map((v) => ({ file: v.file, name: v.name, literals: [...v.literals].sort(), lookups: v.lookups }));
  const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  conditions.sort((a, b) => byKey(condKey(a), condKey(b)));
  kinds.sort((a, b) => byKey(kindKey(a), kindKey(b)));
  propertyKeyed.sort((a, b) => byKey(condKey(a), condKey(b)));
  const kindLiterals = [...literalMap.values()].sort((a, b) => byKey(literalKey(a), literalKey(b)));
  return {
    conditions,
    kinds,
    propertyKeyed,
    kindLiterals,
    errors,
    counts: { filesRead: list.length, conditionsRead, tablesRead, catalogue: catalogueNames.size },
  };
}

export const condKey = (e) => `${e.file} :: ${e.name}`;
export const kindKey = (e) => `${e.file} :: ${e.table} :: ${e.key}`;
export const literalKey = (e) => `${e.file} :: ${e.where} :: ${e.literal}`;

// ---------------------------------------------------------------------------
// THE RECORDED LIST

export const SECTIONS = ["conditions", "kinds", "propertyKeyed", "kindLiterals"];

/** Shape problems of the recorded list (one line each). */
export function dataProblems(recorded) {
  const out = [];
  if (!recorded || typeof recorded !== "object" || Array.isArray(recorded)) return ["the recorded list is not an object"];
  const isStrList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
  const isCount = (v) => Number.isInteger(v) && v >= 0;
  const FIELDS = {
    conditions: "file, name, readsFieldName, literals, comparisons",
    kinds: "file, table, key",
    propertyKeyed: "file, name, literals, lookups",
    kindLiterals: "file, where, literal, count (at least 1)",
  };
  const shapeOk = (s, e) => {
    if (s === "kinds") return typeof e.table === "string" && typeof e.key === "string";
    if (s === "kindLiterals") return typeof e.where === "string" && typeof e.literal === "string" && isCount(e.count) && e.count > 0;
    if (typeof e.name !== "string" || !isStrList(e.literals)) return false;
    return s === "conditions" ? typeof e.readsFieldName === "boolean" && isCount(e.comparisons) : isCount(e.lookups);
  };
  for (const s of SECTIONS) {
    if (!Array.isArray(recorded[s])) {
      out.push(`"${s}" must be an array`);
      continue;
    }
    const seen = new Set();
    for (const e of recorded[s]) {
      const ok = e && typeof e.file === "string" && typeof e.issue === "string" && ISSUE_RE.test(e.issue) && shapeOk(s, e);
      if (!ok) {
        out.push(`${s}: ${JSON.stringify(e)} needs ${FIELDS[s]} and an issue "cinatra#<n>"`);
        continue;
      }
      const k = s === "kinds" ? kindKey(e) : s === "kindLiterals" ? literalKey(e) : condKey(e);
      if (seen.has(k)) out.push(`${s}: ${k} is recorded twice`);
      seen.add(k);
    }
  }
  return out;
}

/** How a found rule reads more or less than its entry: { wider: [...], narrower: [...] }. */
function compareRule(found, entry, countField) {
  const wider = [];
  const narrower = [];
  if (countField === "count") {
    // A kind literal: only the number of times it stands there.
    if (found.count > entry.count) wider.push(`count ${entry.count} -> ${found.count}`);
    if (found.count < entry.count) narrower.push(`count ${entry.count} -> ${found.count}`);
    return { wider, narrower };
  }
  const recLits = new Set(entry.literals);
  const foundLits = new Set(found.literals);
  for (const l of found.literals) if (!recLits.has(l)) wider.push(`compares with "${l}"`);
  for (const l of entry.literals) if (!foundLits.has(l)) narrower.push(`no longer compares with "${l}"`);
  if (found[countField] > entry[countField]) wider.push(`${countField} ${entry[countField]} -> ${found[countField]}`);
  if (found[countField] < entry[countField]) narrower.push(`${countField} ${entry[countField]} -> ${found[countField]}`);
  if (countField === "comparisons") {
    if (found.readsFieldName && !entry.readsFieldName) wider.push("reads the field name");
    if (!found.readsFieldName && entry.readsFieldName) narrower.push("no longer reads the field name");
  }
  return { wider, narrower };
}

/** Judge a scan against the recorded list. */
export function judge(found, recorded) {
  const v = { newItems: [], goneItems: [], widened: [], narrowed: [] };
  const sectionFor = (s, keyOf, countField) => {
    const rec = new Map(recorded[s].map((e) => [keyOf(e), e]));
    const seen = new Set();
    for (const f of found[s]) {
      const k = keyOf(f);
      seen.add(k);
      const e = rec.get(k);
      if (!e) {
        v.newItems.push(`${s} ${k}${countField ? ` (${describeRule(f, countField)})` : ""}`);
        continue;
      }
      if (countField) {
        const c = compareRule(f, e, countField);
        if (c.wider.length) v.widened.push(`${s} ${k}: ${c.wider.join("; ")}`);
        if (c.narrower.length) v.narrowed.push(`${s} ${k}: ${c.narrower.join("; ")}`);
      }
    }
    for (const k of rec.keys()) if (!seen.has(k)) v.goneItems.push(`${s} ${k}`);
  };
  sectionFor("conditions", condKey, "comparisons");
  sectionFor("kinds", kindKey, null);
  sectionFor("propertyKeyed", condKey, "lookups");
  sectionFor("kindLiterals", literalKey, "count");
  return v;
}

function describeRule(f, countField) {
  if (countField === "count") return `count ${f.count}`;
  const parts = [];
  if (countField === "comparisons" && f.readsFieldName) parts.push("reads the field name");
  if (f.literals.length) parts.push(`compares with ${f.literals.map((l) => `"${l}"`).join(", ")}`);
  parts.push(`${countField} ${f[countField]}`);
  return parts.join("; ");
}

/**
 * The growth of a recorded list against the base's copy (one line each). A section the
 * base list does not hold (no array of that name) is introduced by this change: its
 * entries are not compared. Once the section is on the base, even empty, a new or
 * widened entry is growth.
 */
export function recordedGrowth(base, head) {
  const out = [];
  const sec = (l, s) => (l && Array.isArray(l[s]) ? l[s] : []);
  const each = (s, keyOf, countField) => {
    if (base && typeof base === "object" && !Array.isArray(base[s])) return;
    const b = new Map(sec(base, s).map((e) => [keyOf(e), e]));
    for (const e of sec(head, s)) {
      const k = keyOf(e);
      const be = b.get(k);
      if (!be) {
        out.push(`${s} ${k} (new)`);
        continue;
      }
      if (countField) {
        const c = compareRule(e, { literals: be.literals ?? [], [countField]: be[countField] ?? 0, readsFieldName: be.readsFieldName === true }, countField);
        if (c.wider.length) out.push(`${s} ${k} (widened: ${c.wider.join("; ")})`);
      }
    }
  };
  each("conditions", condKey, "comparisons");
  each("kinds", kindKey, null);
  each("propertyKeyed", condKey, "lookups");
  each("kindLiterals", literalKey, "count");
  return out.sort();
}

// ---------------------------------------------------------------------------
// THE CHECK

/** Run the whole check on one tree. Returns { ok, lines, counts }; failures start with FAIL. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  const fail = (title, items, mark) => {
    if (!items.length) return;
    lines.push(`${TAG} FAIL — ${title}:`);
    for (const i of items) lines.push(`  ${mark} ${i}`);
  };
  const recordedPath = join(repoRoot, RECORDED_REL);
  if (!existsSync(recordedPath)) return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} must exist.`], counts: null };
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(recordedPath, "utf8"));
  } catch (err) {
    return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} does not parse: ${err.message}`], counts: null };
  }
  const shape = dataProblems(recorded);
  if (shape.length) {
    fail(`${RECORDED_REL} is not well formed`, shape, "!");
    return { ok: false, lines, counts: null };
  }

  const guard = compareFloorWithBase({
    gate: "core-domain-keyed-rule",
    envVar: BASE_VAR,
    floorPath: RECORDED_REL,
    headFloor: recorded,
    parse: (text) => JSON.parse(text),
    grown: recordedGrowth,
    repoRoot,
    env,
  });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    // The change that introduces this check: neither the check nor its list is on the base.
    const notOnBase = (path) => {
      const r = readFileAtBase(repoRoot, guard.ref, path);
      return !r.ok && r.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(RECORDED_REL)) {
      guardOk = true;
      lines.push(
        `${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${RECORDED_REL} ` +
          "(the change that introduces the check); the recorded list is not compared on this run.",
      );
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);

  const found = scan(repoRoot);
  fail("the check cannot read what it needs (a scanner error is never a pass)", found.errors, "!");
  const v = judge(found, recorded);
  fail(
    "core holds a rule that draws a field by its name, a literal or a domain kind and is not on the list (draw it " +
      "through the binding id the schema names, or a component of the renderer's own catalogue)",
    v.newItems,
    "+",
  );
  fail("a listed rule reads more than its entry (it may only shrink)", v.widened, "+");
  fail(`a listed rule is gone (remove its entry from ${RECORDED_REL})`, v.goneItems, "-");
  fail(`a listed rule reads less than its entry (lower its entry in ${RECORDED_REL})`, v.narrowed, "-");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const counts = {
    ...found.counts,
    conditions: found.conditions.length,
    kinds: found.kinds.length,
    propertyKeyed: found.propertyKeyed.length,
    kindLiterals: found.kindLiterals.length,
    recorded: SECTIONS.reduce((n, s) => n + recorded[s].length, 0),
  };
  lines.push(
    `${TAG} ${ok ? "OK" : "FAILED"} — files read ${counts.filesRead}; conditions read ${counts.conditionsRead}, items ${counts.conditions}; ` +
      `drawing tables read ${counts.tablesRead}, kind items ${counts.kinds} (catalogue ${counts.catalogue} components); ` +
      `property-keyed items ${counts.propertyKeyed}; kind literals ${counts.kindLiterals}; recorded ${counts.recorded}. ` +
      `See scripts/audit/core-domain-keyed-rule-gate.md (cinatra#5849).`,
  );
  return { ok, lines, counts };
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--root");
  const repoRoot = at >= 0 && args[at + 1] ? args[at + 1] : REPO_ROOT;
  if (args.includes("--census")) {
    const f = scan(repoRoot);
    const issue = "cinatra#5849";
    const out = {
      conditions: f.conditions.map((e) => ({ ...e, issue })),
      kinds: f.kinds.map((e) => ({ ...e, issue })),
      propertyKeyed: f.propertyKeyed.map((e) => ({ ...e, issue })),
      kindLiterals: f.kindLiterals.map((e) => ({ ...e, issue })),
      errors: f.errors,
      counts: f.counts,
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  const result = runCheck({ repoRoot });
  for (const line of result.lines) (line.includes("FAIL") ? console.error : console.log)(line);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
