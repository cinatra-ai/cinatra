#!/usr/bin/env node
// CI gate: CORE HOLDS NO LIST OF TOOL NAMES THAT DECIDES WHETHER A CALL WRITES TO AN
// OUTSIDE SYSTEM; ONLY THE TOOL'S OWN MARKING DECIDES (cinatra#6473, first stage; part of
// cinatra#5056).
//
// During an agent run core's MCP server holds a call that writes to an outside system for
// a person's confirmation. Whether a call writes is decided by the tool's own marking
// (`readOnlyHint` and the other markings of the MCP standard, and, until cinatra#6471
// removes it, the registration's `outward` statement). This check fails when a source
// file of core holds a list of tool names that decides it instead. It keeps no list of
// tool names and no data about any extension: it finds such a list by its STRUCTURE.
// The list that stands on main when the check lands is recorded once, with the issue
// that removes it, and the record only shrinks.
//
// WHAT IT READS (the stated scope of this stage; see outward-tool-name-list-gate.md):
//   FILES: the code files (.ts .tsx .mts .js .mjs) under `src/lib/authz/`,
//     `packages/mcp-server/src/` and `packages/agents/src/`, without tests, fixtures,
//     mocks and declaration files. A list these files import by a relative or `@/` path
//     is read in the file that declares it (one hop), exported there by `export const` or by
//     a local `export { X }` / `export { X as Y }`.
//   A NAME LIST: a variable whose value is an array literal of string literals, a
//     `new Set([...])` or `new Map([...])` of such an array (a Map's entries keyed by a
//     string literal; tuple entries count only in a Map), or an object literal with plain keys (also wrapped in
//     parentheses, `as`, `as const`, `satisfies`, `!` or `Object.freeze`), or such a
//     literal written in place.
//   A LOOKUP of a name list: `L.has(x)`, `L.includes(x)`, `L.indexOf(x)`, `L.get(x)`,
//     `L.hasOwnProperty(x)` and `Object.hasOwn(L, x)`, and for an object literal `x in L`
//     and `L[x]`; also, one hop, a same-function or module `const` whose value holds such
//     a lookup, and a call of a same-file function whose returned value holds one.
//   A LOOKUP THAT DECIDES A WRITE (a consult), in one of three shapes:
//     (a) the lookup and a reading of the marking are operands of one logical
//         expression (`&&`, `||`, `??`, also negated or in parentheses), as in
//         `!LIST.has(name) && declaresOutward !== true`. The marking is read through a
//         name of core's marking contract (MARKING_NAMES) or a call of one of core's
//         marking readers (MARKING_READERS); a reading inside the arguments of another
//         call is not an operand of that expression;
//     (b) the lookup gives the value of a marking: a property, variable, assignment or
//         parameter default named in MARKING_NAMES, an argument of the hold function
//         (`needsRecordedDecision`), or an argument of a same-file function whose
//         parameter at that position has such a name;
//     (c) the lookup stands in the condition of an `if` or a `? :` whose own branches
//         hold the call (`RECORDED_DECISION_REQUIRED_REASON`, its text, or the hold
//         function) or set a marking as in (b), also in shorthand (`{ readOnlyHint }`).
//
// DATA (beside this script): outward-tool-name-list-gate.recorded.json, `lists`, each
//   `{ file, name, consults, issue }` sorted by file and name: the declaring file, the
//   list's name in that file, how many consults read it (each lookup counts once, by its
//   position, so two on one line count twice), and the issue whose work removes it.
//
// JUDGMENT: a list that is consulted and not recorded fails; a recorded list that is no
//   longer consulted fails until its entry is removed; a recorded list that is consulted
//   in more places fails as widened, in fewer places until its entry is lowered. Against
//   the base branch (scripts/audit/lib/floor-base-guard.mjs, OUTWARD_TOOL_NAME_LIST_BASE,
//   else the pull request's base branch) a new or widened entry fails. A base that holds
//   neither this script nor the list is the change that introduces the check.
//
// NOT A FINDING (a different rule): a list of tools that are refused on an agent run's
//   frame whatever a person decides (`NEVER_ADMITTED_ON_RUN_FRAME`). It does not decide
//   whether a call writes; it refuses more of the calls the marking already holds. It is
//   consulted beside the hold function, never beside a reading of the marking, and its
//   branch refuses without asking a person.
//
// STATED LIMITS (also in the documentation): places outside the three folders (for
//   example the passthrough route under `src/app/`, which consults the recorded list) are
//   the next stage; a list imported through a package name or more than one hop away; a
//   list built at run time (`.add`, a spread of a call, `concat`); a `switch` over a tool
//   name and a comparison with a single string literal; a lookup that reaches the marking
//   through more than one hop (a variable of a variable, a function in another file);
//   shadowed names; deliberate disguise (for example a marking read through a computed
//   key, or a list renamed into a function that hides it).

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import tsDefault from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
export const GATE = "outward-tool-name-list";
export const ISSUE = "cinatra#6473";
const TAG = `[${GATE}]`;

export const GATE_REL = "scripts/audit/outward-tool-name-list-gate.mjs";
export const RECORDED_REL = "scripts/audit/outward-tool-name-list-gate.recorded.json";
export const BASE_VAR = "OUTWARD_TOOL_NAME_LIST_BASE";
export const ISSUE_RE = /^cinatra#\d+$/;

/** The folders of core this stage reads. */
export const SCOPE_DIRS = Object.freeze(["src/lib/authz", "packages/mcp-server/src", "packages/agents/src"]);

/**
 * Core's marking contract: the markings of the MCP standard that say whether a tool
 * writes (`readOnlyHint`, `destructiveHint`, `openWorldHint`, the WordPress form
 * `readonly`) and Cinatra's own `outward` statement with the names core's MCP server
 * carries it under (`declaresOutward`, `declaredOutward`).
 */
export const MARKING_NAMES = new Set([
  "readOnlyHint",
  "destructiveHint",
  "openWorldHint",
  "readonly",
  "outward",
  "declaresOutward",
  "declaredOutward",
]);
/** Core's readers of the marking. */
export const MARKING_READERS = new Set(["readOutwardStatement", "readDeclaredOutward", "classifyAnnotations"]);
/** Core's hold of a call for a person's decision: the reason it answers with and the function that decides it. */
export const HOLD_NAMES = new Set(["RECORDED_DECISION_REQUIRED_REASON", "needsRecordedDecision"]);
export const HOLD_FUNCTION = "needsRecordedDecision";
export const HOLD_REASON = "outward_effect_requires_recorded_decision";

const LOOKUP_METHODS_LIST = new Set(["has", "includes", "indexOf", "get"]);
const LOOKUP_METHODS_OBJECT = new Set(["hasOwnProperty"]);

// ---------------------------------------------------------------------------
// FILES

const CODE_FILE_RE = /\.(?:ts|tsx|mts|js|mjs)$/;
const EXEMPT_RE =
  /(?:\.(?:test|spec|stories)\.[mc]?[tj]sx?$|\.d\.ts$|(?:^|\/)(?:__tests__|__fixtures__|__mocks__|__stubs__|node_modules)\/)/;

/** Is `rel` a code file this stage reads? */
export function isScanFile(rel) {
  if (!CODE_FILE_RE.test(rel) || EXEMPT_RE.test(rel)) return false;
  return SCOPE_DIRS.some((d) => rel.startsWith(`${d}/`));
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
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) walk(root, r, acc);
    else if (e.isFile() && isScanFile(r)) acc.push(r);
  }
}

/** The files the check reads (repo-relative, sorted). */
export function listScanFiles(repoRoot) {
  const acc = [];
  for (const d of SCOPE_DIRS) walk(repoRoot, d, acc);
  return acc.sort();
}

function scriptKind(rel) {
  if (rel.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (/\.m?js$/.test(rel)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function makeReader(repoRoot) {
  const cache = new Map();
  return (rel) => {
    if (cache.has(rel)) return cache.get(rel);
    let sf = null;
    const abs = join(repoRoot, rel);
    if (existsSync(abs)) {
      try {
        sf = ts.createSourceFile(rel, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true, scriptKind(rel));
      } catch {
        sf = null;
      }
    }
    cache.set(rel, sf);
    return sf;
  };
}

// ---------------------------------------------------------------------------
// SYNTAX HELPERS

function unwrap(e) {
  let n = e;
  for (;;) {
    if (!n) return n;
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression?.(n)) n = n.expression;
    else if (ts.isSatisfiesExpression?.(n)) n = n.expression;
    else if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === "Object" &&
      n.expression.name.text === "freeze" &&
      n.arguments.length === 1
    )
      n = n.arguments[0];
    else return n;
  }
}

const isStr = (e) => !!e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e));
const isFnLike = (n) =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) ||
  ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);

function each(node, fn) {
  const visit = (n) => {
    fn(n);
    ts.forEachChild(n, visit);
  };
  visit(node);
}

/**
 * The shape of a name-list literal, or null: `{ kind: "list" | "object", names }`. An array
 * whose every element is a string literal (or a spread), with at least one string; a Set of
 * such an array; a Map whose entries are `[string, ...]` (tuple entries count only there);
 * an object literal whose every property has a plain key, with at least one.
 */
export function listShape(expr, { mapEntries = false } = {}) {
  const e = unwrap(expr);
  if (!e) return null;
  if (ts.isArrayLiteralExpression(e)) {
    const names = [];
    for (const raw of e.elements) {
      if (ts.isSpreadElement(raw) || ts.isOmittedExpression(raw)) continue;
      const el = unwrap(raw);
      if (isStr(el)) names.push(el.text);
      else if (mapEntries && ts.isArrayLiteralExpression(el) && el.elements.length > 0 && isStr(unwrap(el.elements[0]))) names.push(unwrap(el.elements[0]).text);
      else return null;
    }
    return names.length ? { kind: "list", names } : null;
  }
  if (ts.isNewExpression(e) && ts.isIdentifier(e.expression) && (e.expression.text === "Set" || e.expression.text === "Map")) {
    const arg = e.arguments?.[0];
    if (!arg) return null;
    const inner = listShape(arg, { mapEntries: e.expression.text === "Map" });
    return inner && inner.kind === "list" ? inner : null;
  }
  if (ts.isObjectLiteralExpression(e)) {
    const names = [];
    for (const p of e.properties) {
      if (!(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))) return null;
      if (ts.isComputedPropertyName(p.name)) return null;
      if (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) names.push(p.name.text);
      else return null;
    }
    return names.length ? { kind: "object", names } : null;
  }
  return null;
}

/** The name of the function that holds `n`, or `<module>`. */
function siteName(n) {
  for (let p = n.parent; p; p = p.parent) {
    if (!isFnLike(p)) continue;
    if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return p.name.text;
    if (ts.isConstructorDeclaration(p)) return "constructor";
    const v = p.parent;
    if (v && ts.isVariableDeclaration(v) && ts.isIdentifier(v.name)) return v.name.text;
    if (v && ts.isPropertyAssignment(v) && (ts.isIdentifier(v.name) || ts.isStringLiteral(v.name))) return v.name.text;
    return "<function>";
  }
  return "<module>";
}

function enclosingScope(n) {
  for (let p = n.parent; p; p = p.parent) if (isFnLike(p) || ts.isSourceFile(p)) return p;
  return null;
}

function isAncestor(a, n) {
  for (let p = n; p; p = p.parent) if (p === a) return true;
  return false;
}

// ---------------------------------------------------------------------------
// RESOLUTION (same file, then one import hop)

function fileIndex(sf) {
  if (sf.__outwardIndex) return sf.__outwardIndex;
  const vars = new Map(); // name -> [VariableDeclaration]
  const fns = new Map(); // name -> FunctionDeclaration | VariableDeclaration (arrow / function expression)
  const params = new Map(); // name -> [ParameterDeclaration]
  const imports = new Map(); // local name -> { spec, imported }
  each(sf, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      if (!vars.has(n.name.text)) vars.set(n.name.text, []);
      vars.get(n.name.text).push(n);
      const init = n.initializer && unwrap(n.initializer);
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && !fns.has(n.name.text)) fns.set(n.name.text, init);
    } else if (ts.isFunctionDeclaration(n) && n.name && !fns.has(n.name.text)) {
      fns.set(n.name.text, n);
    } else if (ts.isParameter(n) && ts.isIdentifier(n.name)) {
      if (!params.has(n.name.text)) params.set(n.name.text, []);
      params.get(n.name.text).push(n);
    } else if (ts.isImportDeclaration(n) && isStr(n.moduleSpecifier) && n.importClause && !n.importClause.isTypeOnly) {
      const nb = n.importClause.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (el.isTypeOnly) continue;
          imports.set(el.name.text, { spec: n.moduleSpecifier.text, imported: (el.propertyName ?? el.name).text });
        }
      }
    }
  });
  sf.__outwardIndex = { vars, fns, params, imports };
  return sf.__outwardIndex;
}

/** The innermost variable declaration of `name` visible at `use` in its file, or null (a parameter shadows). */
function localDecl(sf, name, use) {
  const idx = fileIndex(sf);
  let best = null;
  let bestDepth = -1;
  const consider = (decl, isParam) => {
    const scope = isParam ? decl.parent : enclosingScope(decl);
    if (!scope || !isAncestor(scope, use)) return;
    let depth = 0;
    for (let p = scope; p; p = p.parent) depth += 1;
    if (depth > bestDepth) {
      best = isParam ? null : decl;
      bestDepth = depth;
    }
  };
  for (const d of idx.vars.get(name) ?? []) consider(d, false);
  for (const d of idx.params.get(name) ?? []) consider(d, true);
  return best;
}

function resolveModule(repoRoot, fromRel, spec) {
  let base;
  if (spec.startsWith("./") || spec.startsWith("../")) base = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  else if (spec.startsWith("@/")) base = posix.join("src", spec.slice(2));
  else return null;
  const stem = base.replace(/\.(?:js|mjs)$/, "");
  const tries = [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.js`, `${stem}.mjs`, `${stem}/index.ts`, `${stem}/index.tsx`];
  for (const t of tries) if (CODE_FILE_RE.test(t) && existsSync(join(repoRoot, t))) return t;
  return null;
}

/** A top-level variable declaration `name` of `sf`, with or without an `export` modifier, or null. */
function topLevelDecl(sf, name, exportedOnly) {
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    if (exportedOnly && !st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name) return d;
  }
  return null;
}

/**
 * The top-level variable declaration `sf` exports as `name`, or null: `export const name`,
 * or a local `export { name }` / `export { local as name }` (no module specifier) of a
 * top-level variable of the same file.
 */
function exportedDecl(sf, name) {
  const direct = topLevelDecl(sf, name, true);
  if (direct) return direct;
  for (const st of sf.statements) {
    if (!ts.isExportDeclaration(st) || st.moduleSpecifier || st.isTypeOnly || !st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
    for (const el of st.exportClause.elements) {
      if (el.isTypeOnly || el.name.text !== name) continue;
      const local = topLevelDecl(sf, (el.propertyName ?? el.name).text, false);
      if (local) return local;
    }
  }
  return null;
}

/**
 * The name list an expression stands for, or null: `{ file, name, shape }`. A literal in
 * place, an identifier bound to a list in its file (also through one same-file alias), or
 * a list imported by a relative or `@/` path from the file that declares it.
 */
function resolveList(ctx, rel, sf, expr, depth = 0) {
  const e = unwrap(expr);
  if (!e) return null;
  const inPlace = listShape(e);
  if (inPlace) return { file: rel, name: `<in place in ${siteName(e)}>`, shape: inPlace };
  if (!ts.isIdentifier(e) || depth > 1) return null;
  const decl = localDecl(sf, e.text, e);
  if (decl) {
    if (!decl.initializer) return null;
    const shape = listShape(decl.initializer);
    if (shape) return { file: rel, name: e.text, shape };
    const init = unwrap(decl.initializer);
    if (init && ts.isIdentifier(init)) return resolveList(ctx, rel, sf, init, depth + 1);
    return null;
  }
  const imp = fileIndex(sf).imports.get(e.text);
  if (!imp) return null;
  const target = resolveModule(ctx.repoRoot, rel, imp.spec);
  if (!target) return null;
  const tsf = ctx.read(target);
  if (!tsf) return null;
  const d = exportedDecl(tsf, imp.imported);
  if (!d || !d.initializer) return null;
  const shape = listShape(d.initializer);
  return shape ? { file: target, name: d.name.text, shape } : null;
}

// ---------------------------------------------------------------------------
// LOOKUPS

/** The name list a node looks a value up in, or null. */
function directLookup(ctx, rel, sf, n) {
  if (ts.isCallExpression(n) && n.arguments.length >= 1) {
    const callee = n.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      if (ts.isIdentifier(callee.expression) && callee.expression.text === "Object" && method === "hasOwn" && n.arguments.length >= 2) {
        const list = resolveList(ctx, rel, sf, n.arguments[0]);
        return list && list.shape.kind === "object" ? list : null;
      }
      if (LOOKUP_METHODS_LIST.has(method)) {
        const list = resolveList(ctx, rel, sf, callee.expression);
        return list && list.shape.kind === "list" ? list : null;
      }
      if (LOOKUP_METHODS_OBJECT.has(method)) {
        const list = resolveList(ctx, rel, sf, callee.expression);
        return list && list.shape.kind === "object" ? list : null;
      }
    }
    return null;
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword) {
    const list = resolveList(ctx, rel, sf, n.right);
    return list && list.shape.kind === "object" ? list : null;
  }
  if (ts.isElementAccessExpression(n) && !isStr(unwrap(n.argumentExpression)) && !ts.isNumericLiteral(unwrap(n.argumentExpression))) {
    const list = resolveList(ctx, rel, sf, n.expression);
    return list && list.shape.kind === "object" ? list : null;
  }
  return null;
}

/** Every direct lookup inside `node`, not entering nested functions. */
function lookupsIn(ctx, rel, sf, node) {
  const out = [];
  const visit = (n) => {
    if (n !== node && isFnLike(n)) return;
    const l = directLookup(ctx, rel, sf, n);
    if (l) out.push(l);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

/** The returned expressions of a function (an arrow's expression body included), not entering nested functions. */
function returnedExpressions(fn) {
  if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return [fn.body];
  const out = [];
  const visit = (n) => {
    if (n !== fn && isFnLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return out;
}

/**
 * The name lists a node stands for as a lookup: a direct lookup; one hop, an identifier
 * bound to a `const` whose value holds a direct lookup, or a call of a same-file function
 * whose returned value holds one.
 */
function lookupOf(ctx, rel, sf, n) {
  const direct = directLookup(ctx, rel, sf, n);
  if (direct) return [direct];
  if (ts.isIdentifier(n) && !isDeclarationName(n)) {
    const decl = localDecl(sf, n.text, n);
    if (decl && decl.initializer && ts.isVariableDeclarationList(decl.parent) && decl.parent.flags & ts.NodeFlags.Const) {
      const init = unwrap(decl.initializer);
      if (init && !isFnLike(init) && !listShape(init)) return lookupsIn(ctx, rel, sf, decl.initializer);
    }
    return [];
  }
  if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
    const fn = fileIndex(sf).fns.get(n.expression.text);
    if (!fn || isAncestor(fn, n)) return [];
    return returnedExpressions(fn).flatMap((r) => lookupsIn(ctx, rel, sf, r));
  }
  return [];
}

function isDeclarationName(id) {
  const p = id.parent;
  if (!p) return false;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isBindingElement(p)) && p.name === id) return true;
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p)) && p.name === id) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return true;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isExportSpecifier(p)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// THE MARKING AND THE HOLD

const markingName = (n) => {
  if (!n) return null;
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isPrivateIdentifier?.(n)) return MARKING_NAMES.has(n.text) ? n.text : null;
  return null;
};

/** Does `node` read the marking, not entering nested functions or the arguments of a call (its callee is read)? One hop through a same-scope `const`. */
function readsMarking(sf, node, depth = 0) {
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (n !== node && isFnLike(n)) return;
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : null;
      if (name && MARKING_READERS.has(name)) {
        found = true;
        return;
      }
      visit(c);
      return;
    }
    if (ts.isIdentifier(n) && MARKING_NAMES.has(n.text)) {
      found = true;
      return;
    }
    if (ts.isElementAccessExpression(n) && isStr(unwrap(n.argumentExpression)) && MARKING_NAMES.has(unwrap(n.argumentExpression).text)) {
      found = true;
      return;
    }
    if (depth === 0 && ts.isIdentifier(n) && !isDeclarationName(n)) {
      const decl = localDecl(sf, n.text, n);
      if (decl && decl.initializer && ts.isVariableDeclarationList(decl.parent) && decl.parent.flags & ts.NodeFlags.Const && readsMarking(sf, decl.initializer, 1)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

const LOGICAL = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);
const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);
const isBoolLiteral = (n) => !!n && (n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword);
const isTransparent = (n) =>
  ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) ||
  (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken);

/** The top of the logical expression a lookup stands in (the lookup itself when none), and every operand of it. */
function logicalChain(node) {
  let top = node;
  for (;;) {
    const p = top.parent;
    if (!p) break;
    if (isTransparent(p)) top = p;
    else if (ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind)) top = p;
    else if (ts.isBinaryExpression(p) && EQUALITY.has(p.operatorToken.kind) && isBoolLiteral(p.left === top ? p.right : p.left)) top = p;
    else break;
  }
  const operands = [];
  const flat = (n) => {
    if (isTransparent(n)) return flat(ts.isPrefixUnaryExpression(n) ? n.operand : n.expression);
    if (ts.isBinaryExpression(n) && LOGICAL.has(n.operatorToken.kind)) {
      flat(n.left);
      flat(n.right);
      return;
    }
    operands.push(n);
  };
  flat(top);
  return { top, operands };
}

/** Does `node` (a branch) hold the call: the hold's names or reason text, or a marking set as in (b)? Nested functions are read. */
function holdsTheCall(node) {
  let found = false;
  each(node, (n) => {
    if (found) return;
    if (ts.isIdentifier(n) && HOLD_NAMES.has(n.text)) found = true;
    else if (isStr(n) && n.text.startsWith(HOLD_REASON)) found = true;
    else if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && markingName(n.name)) found = true;
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const l = n.left;
      if ((ts.isIdentifier(l) && markingName(l)) || (ts.isPropertyAccessExpression(l) && markingName(l.name))) found = true;
    }
  });
  return found;
}

/** The parameter names of a same-file function a call names, or null. */
function calleeParams(sf, call) {
  if (!ts.isIdentifier(call.expression)) return null;
  const fn = fileIndex(sf).fns.get(call.expression.text);
  if (!fn || !fn.parameters) return null;
  return fn.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : null));
}

/**
 * The shape in which a lookup decides a write, or null: "a" (beside a reading of the
 * marking in one logical expression), "b" (it gives a marking its value), "c" (it decides
 * a branch that holds the call).
 */
function consultShape(sf, node) {
  const { top, operands } = logicalChain(node);
  // (a) beside a reading of the marking.
  if (operands.length > 1) {
    for (const op of operands) {
      if (isAncestor(op, node)) continue;
      if (readsMarking(sf, op)) return "a";
    }
  }
  // (b) the value of a marking: climb through the expression that carries the value.
  let v = top;
  for (;;) {
    const p = v.parent;
    if (!p) break;
    if (ts.isConditionalExpression(p) || isTransparent(p) || (ts.isBinaryExpression(p) && (LOGICAL.has(p.operatorToken.kind) || EQUALITY.has(p.operatorToken.kind)))) {
      v = p;
      continue;
    }
    if (ts.isPropertyAssignment(p) && p.initializer === v && markingName(p.name)) return "b";
    if (ts.isVariableDeclaration(p) && p.initializer === v && markingName(p.name)) return "b";
    if (ts.isParameter(p) && p.initializer === v && markingName(p.name)) return "b";
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === v) {
      const l = p.left;
      if ((ts.isIdentifier(l) && markingName(l)) || (ts.isPropertyAccessExpression(l) && markingName(l.name))) return "b";
    }
    if (ts.isCallExpression(p) && p.arguments.includes(v)) {
      const name = ts.isIdentifier(p.expression) ? p.expression.text : ts.isPropertyAccessExpression(p.expression) ? p.expression.name.text : null;
      if (name === HOLD_FUNCTION) return "b";
      const params = calleeParams(sf, p);
      const at = p.arguments.indexOf(v);
      if (params && params[at] && MARKING_NAMES.has(params[at])) return "b";
    }
    break;
  }
  // (c) the condition of a branch that holds the call.
  const p = top.parent;
  if (p && ts.isIfStatement(p) && p.expression === top) {
    if (holdsTheCall(p.thenStatement) || (p.elseStatement && holdsTheCall(p.elseStatement))) return "c";
  }
  if (p && ts.isConditionalExpression(p) && p.condition === top) {
    if (holdsTheCall(p.whenTrue) || holdsTheCall(p.whenFalse)) return "c";
  }
  return null;
}

// ---------------------------------------------------------------------------
// SCAN

/**
 * Read the scope. Returns `{ lists, errors, counts }`: `lists` one
 * `{ file, name, consults, sites }` per name list a consult reads (sorted by file and
 * name), `sites` each `<file>:<line> (<function>, shape a|b|c)`.
 */
export function scan(repoRoot, { files } = {}) {
  const read = makeReader(repoRoot);
  const ctx = { repoRoot, read };
  const scanFiles = files ?? listScanFiles(repoRoot);
  const byKey = new Map();
  const errors = [];
  let lookups = 0;
  for (const rel of scanFiles) {
    const sf = read(rel);
    if (!sf) {
      errors.push(`${rel}: cannot be read`);
      continue;
    }
    const seen = new Set();
    each(sf, (n) => {
      const lists = lookupOf(ctx, rel, sf, n);
      if (!lists.length) return;
      lookups += 1;
      const shape = consultShape(sf, n);
      if (!shape) return;
      const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
      for (const l of lists) {
        const key = `${l.file} :: ${l.name}`;
        const site = `${rel}:${line}`;
        // Each lookup is one consult: keyed by its position, so two on one line count twice.
        const at = `${key} @ ${n.getStart(sf)}`;
        if (seen.has(at)) continue;
        seen.add(at);
        if (!byKey.has(key)) byKey.set(key, { file: l.file, name: l.name, consults: 0, sites: [] });
        const entry = byKey.get(key);
        entry.consults += 1;
        entry.sites.push(`${site} (${siteName(n)}, shape ${shape})`);
      }
    });
  }
  const lists = [...byKey.values()].sort((a, b) => listKey(a).localeCompare(listKey(b)));
  return { lists, errors, counts: { filesRead: scanFiles.length, lookups, lists: lists.length } };
}

export const listKey = (e) => `${e.file} :: ${e.name}`;

// ---------------------------------------------------------------------------
// THE RECORDED LIST

/** The problems of the recorded list's shape (empty when it is well formed). */
export function dataProblems(recorded) {
  const out = [];
  if (!recorded || typeof recorded !== "object" || Array.isArray(recorded)) return ["the list is not an object"];
  if (!Array.isArray(recorded.lists)) return ['the list has no array "lists"'];
  const keys = [];
  for (const e of recorded.lists) {
    if (!e || typeof e !== "object" || typeof e.file !== "string" || typeof e.name !== "string" || !e.file || !e.name) {
      out.push(`an entry names no file and name: ${JSON.stringify(e)}`);
      continue;
    }
    if (!Number.isInteger(e.consults) || e.consults < 1) out.push(`${listKey(e)}: "consults" is not a whole number of at least 1`);
    if (typeof e.issue !== "string" || !ISSUE_RE.test(e.issue)) out.push(`${listKey(e)}: names no issue (such as "cinatra#123")`);
    keys.push(listKey(e));
  }
  if (new Set(keys).size !== keys.length) out.push("the list names an entry twice");
  if (keys.some((k, i) => i > 0 && keys[i - 1].localeCompare(k) > 0)) out.push("the list is not sorted by file and name");
  return out;
}

/** Judge what the scan found against the recorded list. */
export function judge(found, recorded) {
  const rec = new Map(recorded.lists.map((e) => [listKey(e), e]));
  const got = new Map(found.lists.map((e) => [listKey(e), e]));
  const newItems = [];
  const widened = [];
  const narrowed = [];
  const goneItems = [];
  for (const [k, e] of got) {
    const r = rec.get(k);
    if (!r) newItems.push(`${k} (consulted at ${e.sites.join("; ")})`);
    else if (e.consults > r.consults) widened.push(`${k} (widened: consults ${r.consults} -> ${e.consults}; at ${e.sites.join("; ")})`);
    else if (e.consults < r.consults) narrowed.push(`${k} (consults ${r.consults} -> ${e.consults})`);
  }
  for (const k of rec.keys()) if (!got.has(k)) goneItems.push(`${k} (no longer consulted)`);
  return { newItems, widened, narrowed, goneItems };
}

/** Growth of the head list against the base list: a new entry, or more consults. */
export function recordedGrowth(base, head) {
  const was = new Map((base?.lists ?? []).map((e) => [listKey(e), e]));
  const out = [];
  for (const e of head.lists) {
    const b = was.get(listKey(e));
    if (!b) out.push(`${listKey(e)} (new)`);
    else if (e.consults > b.consults) out.push(`${listKey(e)} (widened: consults ${b.consults} -> ${e.consults})`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// RUN

/** Run the check over the tree at `repoRoot`. Returns `{ ok, lines, counts, found }`. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  const fail = (title, items, mark) => {
    if (!items.length) return;
    lines.push(`${TAG} FAIL — ${title}:`);
    for (const i of items) lines.push(`  ${mark} ${i}`);
  };
  const recordedPath = join(repoRoot, RECORDED_REL);
  if (!existsSync(recordedPath)) return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} must exist.`], counts: null, found: null };
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(recordedPath, "utf8"));
  } catch (err) {
    return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} does not parse: ${err.message}`], counts: null, found: null };
  }
  const shape = dataProblems(recorded);
  if (shape.length) {
    fail(`${RECORDED_REL} is not well formed`, shape, "!");
    return { ok: false, lines, counts: null, found: null };
  }

  const guard = compareFloorWithBase({
    gate: GATE,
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
    "core holds a list of tool names that decides whether a call writes to an outside system and is not on the list " +
      "(decide by the tool's own marking, readOnlyHint, never by its name)",
    v.newItems,
    "+",
  );
  fail("a recorded list is consulted in more places than its entry (it may only shrink)", v.widened, "+");
  fail(`a recorded list is gone (remove its entry from ${RECORDED_REL})`, v.goneItems, "-");
  fail(`a recorded list is consulted in fewer places than its entry (lower its entry in ${RECORDED_REL})`, v.narrowed, "-");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const counts = { ...found.counts, recorded: recorded.lists.length };
  lines.push(
    `${TAG} ${ok ? "OK" : "FAILED"} — files read ${counts.filesRead}; lookups of a name list ${counts.lookups}; ` +
      `lists that decide a write ${counts.lists}; recorded ${counts.recorded}. See scripts/audit/outward-tool-name-list-gate.md (${ISSUE}).`,
  );
  return { ok, lines, counts, found };
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--root");
  const repoRoot = at >= 0 && args[at + 1] ? args[at + 1] : REPO_ROOT;
  if (args.includes("--census")) {
    console.log(JSON.stringify(scan(repoRoot), null, 2));
    return;
  }
  const result = runCheck({ repoRoot });
  for (const line of result.lines) (line.includes("FAIL") ? console.error : console.log)(line);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
