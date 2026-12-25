#!/usr/bin/env node
/**
 * One decision before an outward tool call: no second implementation of the
 * publish decision in core (cinatra#6424, first stage).
 *
 * THE RULE. Publishing and sending on a person's behalf go through core's one
 * publish card. The person's answer on that card is the recorded decision, and
 * core uses it up in one place: the MCP boundary's recorded-decision road
 * (`enforceMcpBoundary` in src/lib/authz/mcp-boundary.ts, whose guarded
 * outward run action consumes the decision through `consumeOutwardRunAction`;
 * the deterministic passthrough road takes the same consumption through
 * `consumePassthroughOutwardCall` in src/lib/extension-host-context.ts). A
 * code path in core that calls an outward tool another way is a second
 * implementation of that decision, whatever its component, route, action or
 * file is called. The check reads CALLS, not names of components.
 *
 * WHAT "REACHES AN OUTWARD TOOL" MEANS. It is read from how the product calls a
 * tool in process, never from a word list:
 *   (1) the in-process transport of @cinatra-ai/mcp-client:
 *       `invokePrimitive(transport, { primitiveName })`, and `.invoke({
 *       primitiveName })` on a value that holds
 *       `createInProcessPrimitiveTransport(...)`;
 *   (2) a member of a tool handler map, called: `map[name](...)`,
 *       `map.name(...)`, `map.get(name).handler(...)`, a same-file variable or
 *       destructuring that holds such a member, called. A tool handler map is
 *       the value of `collectAllPrimitiveHandlers()` (the in-process registry,
 *       src/lib/primitive-handlers.ts), of `buildHostSelfPrimitiveHandlers()`
 *       (the host capture of the MCP server's tools, src/lib/mcp-server.ts), of
 *       every handler factory the registry composes (the calls inside the
 *       registry's body, read from its source), of every factory whose result
 *       is handed to `createInProcessPrimitiveTransport(...)` anywhere in core,
 *       and of a same-file function that returns one of these (through
 *       `await`, a variable, `??`, `||`, a promise's `.then`, an object's
 *       property);
 *   (3) `dispatchAuthorizedExtensionPrimitive(...)`, which runs an extension's
 *       tool (src/lib/extension-authorized-dispatch.ts).
 * The tool's name is the string the call gives (a literal, a same-file
 * constant, a `?:` of literals, or the literal arguments of every same-file
 * call of a non-exported function whose parameter carries it; a function in a
 * local export list, `export { call }`, or `export default call` is exported).
 * A factory's result may be held in a same-file variable before it is handed
 * to the transport or spread into the registry's map (`const h = createX();
 * createInProcessPrimitiveTransport(h)`). A call whose
 * name is one of the outward tools reaches an outward tool. The outward tools
 * are `OUTWARD_EFFECT_TOOL_NAMES` as scripts/audit/lib/outward-effect-tool-names.mjs declares it
 * (read from that file's source, never copied). A call whose name the check
 * cannot fix (a parameter of an exported function, a computed value, road (3))
 * can reach any tool of its map, outward tools included, and is read as
 * reaching one.
 *
 * WHAT PASSES. A call that reaches an outward tool passes when the function it
 * stands in (the outermost function around it; the module for a call at the
 * top level) also calls `enforceMcpBoundary` or `consumePassthroughOutwardCall`.
 * Both are anchored: the check fails closed when `enforceMcpBoundary` is not
 * declared in mcp-boundary.ts or `consumePassthroughOutwardCall` not in
 * extension-host-context.ts, when either no longer calls
 * `consumeOutwardRunAction`, when `OUTWARD_EFFECT_TOOL_NAMES` cannot be read,
 * or when a map source or a road is no longer declared where the check reads
 * it. The roads that call through the boundary themselves
 * (`callHostPrimitive`, `callDeclaredStepPrimitive` and the extension port
 * `ctx.mcp.callPrimitive` that they back) pass by this same rule: their bodies
 * hold the boundary call.
 *
 * WHAT IT READS. Tracked `.ts` and `.tsx` files under src/ and packages/ (core
 * and its workspace packages), parsed with the TypeScript parser; tests
 * (`__tests__/`, `tests/`, `*.test.*`, `*.spec.*`), fixtures and `.d.ts` are not
 * read. Extensions live in their own repositories and are not read here.
 *
 * KNOWN CASES. The reaches on main when the check landed are recorded in
 * RECORDED_REL, by file, function, road and tool, each with the number of its
 * call sites (`count`, 1 when absent). The list only shrinks: a reach not on it
 * fails, a further unguarded call in a listed function fails (its call sites
 * outnumber the count), a listed reach that is gone or a count above what is
 * found fails until the entry is removed or lowered, and against the base
 * branch (scripts/audit/lib/floor-base-guard.mjs,
 * OUTWARD_CALL_DECISION_ROAD_BASE, else the pull request's base branch) a new
 * entry or a higher count fails.
 *
 * STATED LIMITS (review standard: a check catches what an ordinary change does;
 * a way around it that needs a deliberate disguise is a limit, written here).
 * A map or a handler carried into another module (an exported wrapper, an
 * argument, a field of an object passed on) is not followed there; a wrapper's
 * caller in another file is read only through the wrapper's own body. A direct
 * import and call of a tool's handler function outside the MCP server's
 * boundary is the handler call rule's matter, not this check's; so are the
 * lower extension dispatch functions under road (3). The tool's name is read
 * from the `primitiveName` the request object writes; an object spread in the
 * same literal that writes it again (`{ primitiveName: "x", ...request }`) is
 * not followed. The check proves the road,
 * not what the boundary decides on it: off a run's frame the boundary asks for
 * no recorded decision, which is the boundary's own rule. An outward effect
 * that is no tool at all (a module that talks to an outside system without a
 * tool) is the outside-system checks' matter. Scope of this stage and the next
 * stage: scripts/audit/extension-coupling-gates.md, section "No second
 * implementation of the publish decision (cinatra#6424)".
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test
 * of record scripts/audit/__tests__/outward-call-decision-road-gate.test.mjs,
 * and on its own with `node scripts/audit/outward-call-decision-road-gate.mjs`
 * (`--census` prints what it finds as list entries).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "outward-call-decision-road";
export const ISSUE = "cinatra#6424";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GATE_REL = "scripts/audit/outward-call-decision-road-gate.mjs";
export const RECORDED_REL = "scripts/audit/outward-call-decision-road-gate.recorded.json";
export const BASE_VAR = "OUTWARD_CALL_DECISION_ROAD_BASE";
const TAG = `[${GATE}]`;

/** Where the check reads each anchor: the one decision, the outward tools, the maps and the roads. */
export const ANCHORS = Object.freeze({
  boundary: "src/lib/authz/mcp-boundary.ts",
  hostContext: "src/lib/extension-host-context.ts",
  registry: "src/lib/primitive-handlers.ts",
  hostCapture: "src/lib/mcp-server.ts",
  transport: "packages/mcp-client/src/index.ts",
  extensionDispatch: "src/lib/extension-authorized-dispatch.ts",
});
/** The functions of the one decision road, each declared in its anchor file, each calling the consumption. */
export const DECISION_ROAD = Object.freeze({ enforceMcpBoundary: ANCHORS.boundary, consumePassthroughOutwardCall: ANCHORS.hostContext });
export const CONSUMPTION = "consumeOutwardRunAction";
export const OUTWARD_SET = "OUTWARD_EFFECT_TOOL_NAMES";
export const OUTWARD_SET_REL = "scripts/audit/lib/outward-effect-tool-names.mjs";
const REGISTRY_FN = "collectAllPrimitiveHandlers";
const HOST_CAPTURE_FN = "buildHostSelfPrimitiveHandlers";
const TRANSPORT_FN = "createInProcessPrimitiveTransport";
const INVOKE_FN = "invokePrimitive";
const EXTENSION_DISPATCH_FN = "dispatchAuthorizedExtensionPrimitive";
/** Methods of a Map or an object that read the map itself; calling one is no tool call. */
const MAP_METHODS = new Set(["get", "has", "set", "delete", "keys", "values", "entries", "forEach", "size", "clear", "then", "catch", "finally", "hasOwnProperty", "toString"]);
const ANY = "(any)";
const MODULE_UNIT = "(module)";

export class ScannerError extends Error {}

// ---------------------------------------------------------------------------
// FILES

/** True when a tracked file is core source this check reads. */
export function isReadFile(rel) {
  if (!/^(src|packages)\//.test(rel) || !/\.tsx?$/.test(rel) || rel.endsWith(".d.ts")) return false;
  if (/(^|\/)(__tests__|tests|__fixtures__|fixtures|e2e|node_modules)\//.test(rel)) return false;
  return !/\.(test|spec)\.tsx?$/.test(rel);
}

function trackedFiles(repoRoot) {
  const out = execFileSync("git", ["ls-files", "-z", "--", "src", "packages"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return out.split("\0").filter(Boolean).filter(isReadFile).sort();
}

function parse(rel, text) {
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

// ---------------------------------------------------------------------------
// SMALL AST HELPERS

function unwrap(n) {
  while (n && (ts.isParenthesizedExpression(n) || ts.isAwaitExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) ||
    ts.isTypeAssertionExpression(n) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(n)))) n = n.expression;
  return n;
}

/** The called name of a call's callee: `f` for `f(...)`, `m.f(...)`, `m?.f(...)`. */
function calleeName(expr) {
  const e = unwrap(expr);
  if (!e) return null;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return null;
}

function isFunctionLike(n) {
  return ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isConstructorDeclaration(n);
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

/** The name a function-like node goes by in its file (a declaration, a variable, a property, a method), or null. */
function functionName(fn) {
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  const p = fn.parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (p && ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return p.name.text;
  return null;
}

/** The outermost function around `node`, or null at module scope. */
function outermostFunction(node) {
  let found = null;
  for (let p = node.parent; p; p = p.parent) if (isFunctionLike(p)) found = p;
  return found;
}

function unitName(fn) {
  if (!fn) return MODULE_UNIT;
  const own = functionName(fn);
  if (own) return own;
  return `(function at line ${fn.getSourceFile().getLineAndCharacterOfPosition(fn.getStart()).line + 1})`;
}

/**
 * True when the declaration of a function is exported from its module: an
 * `export` on its declaration, or its name in a local export list (`export {
 * call }`, `export { call as run }`) or an `export default call`.
 */
function isExported(fn) {
  const hasExport = (n) => Array.isArray(n?.modifiers) && n.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  if (ts.isFunctionDeclaration(fn) && hasExport(fn)) return true;
  const decl = fn.parent;
  if (decl && ts.isVariableDeclaration(decl)) {
    if (hasExport(decl.parent?.parent)) return true;
  } else if (!ts.isFunctionDeclaration(fn)) {
    return true; // a method, a property: reachable from outside the file
  }
  const name = functionName(fn);
  if (!name) return false;
  return fn.getSourceFile().statements.some((st) => {
    if (ts.isExportAssignment(st)) return ts.isIdentifier(unwrap(st.expression)) && unwrap(st.expression).text === name;
    if (!ts.isExportDeclaration(st) || st.moduleSpecifier || !st.exportClause || !ts.isNamedExports(st.exportClause)) return false;
    return st.exportClause.elements.some((el) => (el.propertyName ?? el.name).text === name);
  });
}

// ---------------------------------------------------------------------------
// ONE FILE'S BINDINGS

/** Every same-file binding of a name: variable initializers, later assignments, destructurings, functions, parameters. */
function bindingsOf(sf) {
  const vars = new Map(); // name -> [{ init, node }]
  const pattern = new Map(); // name -> [{ source, key (string|null for computed/rest) }]
  const fns = new Map(); // name -> [fn]
  const params = new Map(); // name -> [{ fn, index }]
  const add = (m, k, v) => (m.get(k) ?? m.set(k, []).get(k)).push(v);
  walk(sf, (n) => {
    if (ts.isVariableDeclaration(n)) {
      if (ts.isIdentifier(n.name)) {
        if (n.initializer) add(vars, n.name.text, n.initializer);
      } else if (ts.isObjectBindingPattern(n.name) && n.initializer) {
        for (const el of n.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          let key = null;
          if (el.dotDotDotToken) key = null;
          else if (!el.propertyName) key = el.name.text;
          else if (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)) key = el.propertyName.text;
          add(pattern, el.name.text, { source: n.initializer, key });
        }
      }
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
      add(vars, n.left.text, n.right);
    } else if (isFunctionLike(n)) {
      const name = functionName(n);
      if (name) add(fns, name, n);
      n.parameters?.forEach((p, index) => { if (ts.isIdentifier(p.name)) add(params, p.name.text, { fn: n, index }); });
    }
  });
  return { vars, pattern, fns, params };
}

/**
 * The declaration an identifier's use names, by its scope: the nearest enclosing
 * `for (... of ...)` head, function parameter list, or block (or the module)
 * that declares it. A `let` or `var` also takes every same-file assignment of
 * the name. Null when nothing in the file declares it (an import, a global).
 */
function scopedBindingIn(sf, id) {
  const name = id.text;
  const assignments = () => {
    const out = [];
    walk(sf, (n) => { if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && n.left.text === name) out.push(n.right); });
    return out;
  };
  for (let p = id.parent; p; p = p.parent) {
    if ((ts.isForOfStatement(p) || ts.isForInStatement(p) || ts.isForStatement(p)) && p.initializer && ts.isVariableDeclarationList(p.initializer)) {
      for (const d of p.initializer.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name) return ts.isForOfStatement(p) ? { kind: "forOf", iterable: p.expression, index: null } : null;
        if (ts.isArrayBindingPattern(d.name) && ts.isForOfStatement(p)) {
          const index = d.name.elements.findIndex((el) => ts.isBindingElement(el) && ts.isIdentifier(el.name) && el.name.text === name && !el.dotDotDotToken);
          if (index >= 0) return { kind: "forOf", iterable: p.expression, index };
        }
      }
    }
    if (isFunctionLike(p)) {
      const index = (p.parameters ?? []).findIndex((q) => ts.isIdentifier(q.name) && q.name.text === name);
      if (index >= 0) return { kind: "param", fn: p, index };
    }
    if (ts.isBlock(p) || ts.isSourceFile(p) || ts.isModuleBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)) {
      for (const st of p.statements) {
        if (!ts.isVariableStatement(st)) continue;
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || d.name.text !== name) continue;
          const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
          return { kind: "var", decl: d, values: [...(d.initializer ? [d.initializer] : []), ...(isConst ? [] : assignments())] };
        }
      }
    }
  }
  return null;
}

/**
 * The factories whose call yields `expr`: the callee of a call, or of every
 * call a same-file variable that `expr` names holds (`const h = createX();`).
 */
function factoryCalls(expr, vars, seen = new Set()) {
  const e = unwrap(expr);
  if (!e) return [];
  if (ts.isCallExpression(e)) {
    const f = calleeName(e.expression);
    return f ? [f] : [];
  }
  if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) {
    return [...factoryCalls(e.left, vars, seen), ...factoryCalls(e.right, vars, seen)];
  }
  if (!ts.isIdentifier(e) || seen.has(e.text)) return [];
  seen.add(e.text);
  return (vars.get(e.text) ?? []).flatMap((i) => factoryCalls(i, vars, seen));
}

// ---------------------------------------------------------------------------
// THE READING OF ONE FILE

/**
 * Read one file. `ctx` carries the outward tools and the names of the map
 * sources (functions whose call yields a tool handler map). Returns the reaches
 * of an outward tool (`{ file, unit, road, tool, line, passes }`) and, for the
 * derivation pass, the factories this file hands to the in-process transport.
 */
export function readFile(rel, text, ctx) {
  const sf = parse(rel, text);
  const b = bindingsOf(sf);
  const mapFns = new Set(ctx.mapSources);
  const scopedBinding = (id) => scopedBindingIn(sf, id);

  // ---- names
  const nameOf = (expr, seen = new Set()) => {
    const e = unwrap(expr);
    if (!e) return null;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return [e.text];
    if (ts.isConditionalExpression(e)) {
      const a = nameOf(e.whenTrue, seen);
      const c = nameOf(e.whenFalse, seen);
      return a && c ? [...a, ...c] : null;
    }
    if (ts.isIdentifier(e)) {
      const bound = scopedBinding(e);
      if (!bound) return null;
      // One visit per binding (not per spelling): a parameter and a loop variable may share a name.
      const at = bound.kind === "param" ? bound.fn : bound.kind === "forOf" ? bound.iterable : bound.decl;
      const key = `${e.text}@${at?.pos ?? -1}`;
      if (seen.has(key)) return null;
      seen.add(key);
      if (bound.kind === "var") {
        const all = bound.values.map((i) => nameOf(i, seen));
        return all.length && all.every(Boolean) ? all.flat() : null;
      }
      if (bound.kind === "forOf") {
        // `for (const name of ["a", "b"])`, `for (const [name, input] of [["a", x], ["b", y]])`
        const arr = unwrap(bound.iterable);
        if (!arr || !ts.isArrayLiteralExpression(arr) || !arr.elements.length) return null;
        const all = arr.elements.map((el) => {
          if (bound.index === null) return nameOf(el, new Set(seen));
          const tuple = unwrap(el);
          return tuple && ts.isArrayLiteralExpression(tuple) && tuple.elements[bound.index] ? nameOf(tuple.elements[bound.index], new Set(seen)) : null;
        });
        return all.every(Boolean) ? all.flat() : null;
      }
      if (bound.kind === "param") {
        // A parameter of a non-exported, named function of this file: the names its same-file calls pass.
        const { fn, index } = bound;
        const name = functionName(fn);
        if (!name || isExported(fn) || (!ts.isFunctionDeclaration(fn) && !(fn.parent && ts.isVariableDeclaration(fn.parent)))) return null;
        const calls = [];
        walk(sf, (n) => { if (ts.isCallExpression(n) && ts.isIdentifier(unwrap(n.expression)) && unwrap(n.expression).text === name) calls.push(n); });
        if (!calls.length) return null;
        const all = calls.map((c) => (c.arguments[index] ? nameOf(c.arguments[index], new Set(seen)) : null));
        return all.every(Boolean) ? all.flat() : null;
      }
      return null;
    }
    return null;
  };

  // ---- map sources: a function whose call yields a tool handler map
  const isMapFn = (expr, seen = new Set()) => {
    const e = unwrap(expr);
    if (!e) return false;
    if (ts.isPropertyAccessExpression(e)) return mapFns.has(e.name.text);
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) {
      return isMapFn(e.left, seen) || isMapFn(e.right, seen);
    }
    if (!ts.isIdentifier(e)) return false;
    if (mapFns.has(e.text)) return true;
    if (seen.has(e.text)) return false;
    seen.add(e.text);
    return (b.vars.get(e.text) ?? []).some((i) => isMapFn(i, seen));
  };

  // ---- map values
  const isMap = (expr, seen = new Set()) => {
    const e = unwrap(expr);
    if (!e) return false;
    if (ts.isCallExpression(e)) {
      if (isMapFn(e.expression)) return true;
      const callee = unwrap(e.expression);
      // `promise.then((m) => m.buildHostSelfPrimitiveHandlers())`
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "then" && e.arguments[0] &&
          (ts.isArrowFunction(e.arguments[0]) || ts.isFunctionExpression(e.arguments[0]))) {
        return returnsMap(e.arguments[0], seen);
      }
      return false;
    }
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) {
      return isMap(e.left, seen) || isMap(e.right, seen);
    }
    if (ts.isConditionalExpression(e)) return isMap(e.whenTrue, seen) || isMap(e.whenFalse, seen);
    if (ts.isIdentifier(e)) {
      if (seen.has(`v:${e.text}`)) return false;
      seen.add(`v:${e.text}`);
      return (b.vars.get(e.text) ?? []).some((i) => isMap(i, seen));
    }
    // `cached.promise`, where `cached` holds `{ promise: <map> }`
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(unwrap(e.expression))) {
      const holder = unwrap(e.expression).text;
      if (seen.has(`p:${holder}.${e.name.text}`)) return false;
      seen.add(`p:${holder}.${e.name.text}`);
      return (b.vars.get(holder) ?? []).some((i) => {
        const o = unwrap(i);
        if (!o || !ts.isObjectLiteralExpression(o)) return false;
        return o.properties.some((p) => ts.isPropertyAssignment(p) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
          p.name.text === e.name.text && isMap(p.initializer, seen));
      });
    }
    return false;
  };
  const returnsMap = (fn, seen = new Set()) => {
    if (!fn.body) return false;
    if (!ts.isBlock(fn.body)) return isMap(fn.body, seen);
    let found = false;
    const visit = (n) => {
      if (found) return;
      if (n !== fn && isFunctionLike(n)) return;
      if (ts.isReturnStatement(n) && n.expression && isMap(n.expression, seen)) found = true;
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(fn.body, visit);
    return found;
  };
  // Same-file wrappers: a named function that returns a map is itself a map source (to a fixed point).
  for (let changed = true, round = 0; changed && round < 8; round += 1) {
    changed = false;
    for (const [name, list] of b.fns) {
      if (mapFns.has(name)) continue;
      if (list.some((fn) => returnsMap(fn))) { mapFns.add(name); changed = true; }
    }
  }

  // ---- handles: a member of a map; its name, or null when the check cannot fix it
  const handleOf = (expr, seen = new Set()) => {
    const e = unwrap(expr);
    if (!e) return undefined;
    if (ts.isPropertyAccessExpression(e)) {
      if (e.name.text === "handler") {
        const inner = handleOf(e.expression, seen);
        if (inner !== undefined) return inner;
      }
      if (!MAP_METHODS.has(e.name.text) && isMap(e.expression)) return [e.name.text];
      return undefined;
    }
    if (ts.isElementAccessExpression(e) && isMap(e.expression)) return nameOf(e.argumentExpression);
    if (ts.isCallExpression(e)) {
      const callee = unwrap(e.expression);
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "get" && isMap(callee.expression)) {
        return e.arguments[0] ? nameOf(e.arguments[0]) : null;
      }
      return undefined;
    }
    if (ts.isIdentifier(e)) {
      if (seen.has(e.text)) return undefined;
      seen.add(e.text);
      for (const i of b.vars.get(e.text) ?? []) {
        const h = handleOf(i, seen);
        if (h !== undefined) return h;
      }
      for (const { source, key } of b.pattern.get(e.text) ?? []) {
        if (isMap(source)) return key === null ? null : [key];
      }
      return undefined;
    }
    return undefined;
  };

  // ---- the transport: `createInProcessPrimitiveTransport(...)` held in a value
  const isTransport = (expr, seen = new Set()) => {
    const e = unwrap(expr);
    if (!e) return false;
    if (ts.isCallExpression(e)) return calleeName(e.expression) === TRANSPORT_FN;
    if (ts.isIdentifier(e)) {
      if (seen.has(e.text)) return false;
      seen.add(e.text);
      return (b.vars.get(e.text) ?? []).some((i) => isTransport(i, seen));
    }
    return false;
  };
  const primitiveNameOf = (arg) => {
    const o = unwrap(arg);
    if (!o || !ts.isObjectLiteralExpression(o)) return null;
    for (const p of o.properties) {
      if (ts.isPropertyAssignment(p) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === "primitiveName") return nameOf(p.initializer);
      if (ts.isShorthandPropertyAssignment(p) && p.name.text === "primitiveName") return nameOf(p.name);
    }
    return null;
  };

  // ---- the calls
  const reaches = [];
  const transportFactories = new Set();
  const decisionUnits = new Set();
  walk(sf, (n) => {
    if (!ts.isCallExpression(n)) return;
    const name = calleeName(n.expression);
    if (name && Object.hasOwn(DECISION_ROAD, name)) decisionUnits.add(outermostFunction(n));
    if (name === TRANSPORT_FN && n.arguments[0]) {
      // `createInProcessPrimitiveTransport(createX())`, or a value that holds `createX()`.
      for (const f of factoryCalls(n.arguments[0], b.vars)) transportFactories.add(f);
    }
    let road = null;
    let names;
    if (name === INVOKE_FN && n.arguments.length >= 2) {
      road = "in-process transport";
      names = primitiveNameOf(n.arguments[1]);
    } else if (name === "invoke" && ts.isPropertyAccessExpression(unwrap(n.expression)) && isTransport(unwrap(n.expression).expression) && n.arguments[0]) {
      road = "in-process transport";
      names = primitiveNameOf(n.arguments[0]);
    } else if (name === EXTENSION_DISPATCH_FN) {
      road = "extension dispatch";
      names = null;
    } else {
      const h = handleOf(n.expression);
      if (h === undefined) return;
      road = "handler map";
      names = h;
    }
    const tools = names === null ? [ANY] : names.filter((t) => ctx.outward.has(t));
    for (const tool of tools) {
      const fn = outermostFunction(n);
      const at = sf.getLineAndCharacterOfPosition(n.getStart());
      reaches.push({ file: rel, unit: unitName(fn), road, tool, line: at.line + 1, column: at.character + 1, fnNode: fn });
    }
  });
  for (const r of reaches) {
    r.passes = decisionUnits.has(r.fnNode);
    delete r.fnNode;
  }
  return { reaches, transportFactories, mapSources: mapFns };
}

// ---------------------------------------------------------------------------
// THE ANCHORS

function readText(repoRoot, rel) {
  try {
    return readFileSync(join(repoRoot, rel), "utf8");
  } catch {
    throw new ScannerError(`${rel} cannot be read: the check reads its anchor there and fails closed`);
  }
}

/** The declaration of function `name` in `sf`, or null. */
function declaredFunction(sf, name) {
  let found = null;
  walk(sf, (n) => { if (!found && isFunctionLike(n) && functionName(n) === name && outermostFunction(n) === null) found = n; });
  return found;
}

function callsIn(node, name) {
  let found = false;
  walk(node, (n) => { if (!found && ts.isCallExpression(n) && calleeName(n.expression) === name) found = true; });
  return found;
}

/** The outward tools as the shared list declares them: `OUTWARD_EFFECT_TOOL_NAMES = new Set([...literals])`. */
export function readOutwardTools(text, rel = OUTWARD_SET_REL) {
  const sf = parse(rel, text);
  let names = null;
  walk(sf, (n) => {
    if (names || !ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || n.name.text !== OUTWARD_SET || !n.initializer) return;
    const init = unwrap(n.initializer);
    const arr = init && ts.isNewExpression(init) && init.arguments?.[0] ? unwrap(init.arguments[0]) : null;
    if (!arr || !ts.isArrayLiteralExpression(arr)) return;
    const out = [];
    for (const el of arr.elements) {
      if (!ts.isStringLiteral(el) && !ts.isNoSubstitutionTemplateLiteral(el)) throw new ScannerError(`${rel}: ${OUTWARD_SET} holds an entry that is not a string literal; the check fails closed`);
      out.push(el.text);
    }
    names = out;
  });
  if (!names || !names.length) throw new ScannerError(`${rel}: ${OUTWARD_SET} is not declared as \`new Set([...])\` of string literals; the check fails closed`);
  return new Set(names);
}

/** Read the anchors: the decision road, the outward tools, the map sources the registry composes. */
export function readAnchors(repoRoot) {
  const outward = readOutwardTools(readText(repoRoot, OUTWARD_SET_REL));
  for (const [fnName, rel] of Object.entries(DECISION_ROAD)) {
    const fn = declaredFunction(parse(rel, readText(repoRoot, rel)), fnName);
    if (!fn) throw new ScannerError(`${rel} declares no \`${fnName}\`: the one decision road moved; the check fails closed`);
    if (!callsIn(fn, CONSUMPTION)) throw new ScannerError(`${rel}: \`${fnName}\` no longer calls \`${CONSUMPTION}\`, so it no longer uses the person's decision up; the check fails closed`);
  }
  const registrySf = parse(ANCHORS.registry, readText(repoRoot, ANCHORS.registry));
  const registry = declaredFunction(registrySf, REGISTRY_FN);
  if (!registry) throw new ScannerError(`${ANCHORS.registry} declares no \`${REGISTRY_FN}\`; the check fails closed`);
  // The factories the registry composes: a call spread into its map (`...createX()`), or a call whose map one of its
  // entries reads a member of (`createX().tool_name`).
  // A spread factory's result may be held in a same-file variable first (`const x = createX(); return { ...x }`).
  const mapSources = new Set([REGISTRY_FN, HOST_CAPTURE_FN]);
  const registryVars = bindingsOf(registrySf).vars;
  walk(registry, (n) => {
    let found = [];
    if (ts.isSpreadAssignment(n) || ts.isSpreadElement(n)) found = factoryCalls(n.expression, registryVars);
    else if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && ts.isCallExpression(unwrap(n.expression))) {
      const f = calleeName(unwrap(n.expression).expression);
      if (f) found = [f];
    }
    for (const f of found) mapSources.add(f);
  });
  for (const [rel, fnName] of [[ANCHORS.hostCapture, HOST_CAPTURE_FN], [ANCHORS.transport, TRANSPORT_FN], [ANCHORS.transport, INVOKE_FN], [ANCHORS.extensionDispatch, EXTENSION_DISPATCH_FN]]) {
    if (!declaredFunction(parse(rel, readText(repoRoot, rel)), fnName)) throw new ScannerError(`${rel} declares no \`${fnName}\`: a road of a tool call moved; the check fails closed`);
  }
  return { outward, mapSources };
}

// ---------------------------------------------------------------------------
// THE SCAN

/** Every reach of an outward tool in core, with whether it passes. */
export function scan(repoRoot = REPO_ROOT, files = trackedFiles(repoRoot)) {
  const { outward, mapSources } = readAnchors(repoRoot);
  const texts = new Map(files.map((rel) => [rel, readFileSync(join(repoRoot, rel), "utf8")]));
  // Pass 1: the factories handed to the in-process transport anywhere in core are map sources too.
  for (const [rel, text] of texts) {
    if (!text.includes(TRANSPORT_FN)) continue;
    for (const f of readFile(rel, text, { outward, mapSources }).transportFactories) mapSources.add(f);
  }
  const hint = [...mapSources, INVOKE_FN, EXTENSION_DISPATCH_FN, TRANSPORT_FN];
  const reaches = [];
  for (const [rel, text] of texts) {
    if (!hint.some((h) => text.includes(h))) continue;
    for (const r of readFile(rel, text, { outward, mapSources }).reaches) reaches.push(r);
  }
  return { reaches, filesRead: texts.size, outward: outward.size, mapSources: [...mapSources].sort() };
}

// ---------------------------------------------------------------------------
// THE LIST

export const keyOf = (e) => `${e.file} ${e.unit} [${e.road}] ${e.tool}`;
/** How many call sites an entry records (`count`, 1 when absent). */
export const countOf = (e) => (e && e.count !== undefined ? e.count : 1);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const ISSUE_RE = /^cinatra#\d+$/;

export function dataProblems(recorded) {
  if (!isPlainObject(recorded) || !Array.isArray(recorded.reaches)) return ["the list needs a `reaches` array"];
  const out = [];
  const seen = new Set();
  recorded.reaches.forEach((e, i) => {
    if (!isPlainObject(e) || ["file", "unit", "road", "tool"].some((k) => typeof e[k] !== "string")) { out.push(`reaches[${i}] needs file, unit, road and tool (strings)`); return; }
    if (typeof e.issue !== "string" || !ISSUE_RE.test(e.issue)) out.push(`reaches[${i}] names no issue (cinatra#<n>)`);
    if (e.count !== undefined && (!Number.isInteger(e.count) || e.count < 1)) out.push(`reaches[${i}] has a count that is no whole number of 1 or more`);
    if (seen.has(keyOf(e))) out.push(`reaches[${i}] records ${keyOf(e)} a second time`);
    seen.add(keyOf(e));
  });
  return out;
}

/** The growth of the list against the base's copy: an entry the base does not hold, or a count above the base's. */
export function recordedGrowth(base, head) {
  const have = new Map((isPlainObject(base) && Array.isArray(base.reaches) ? base.reaches : []).map((e) => [keyOf(e), countOf(e)]));
  const out = [];
  for (const e of Array.isArray(head?.reaches) ? head.reaches : []) {
    if (!have.has(keyOf(e))) out.push(`${keyOf(e)} (new)`);
    else if (countOf(e) > have.get(keyOf(e))) out.push(`${keyOf(e)} (count ${have.get(keyOf(e))} -> ${countOf(e)})`);
  }
  return out.sort();
}

const WHAT_TO_DO =
  "Call the outward tool through the one decision: the MCP boundary (`callHostPrimitive`, `callDeclaredStepPrimitive`, " +
  "or `enforceMcpBoundary` in the same function), so the person's recorded decision on the publish card is used up once before the effect. " +
  "A second dialog, route or action that calls the tool another way is a second implementation of that decision.";

/** Run the check. Returns `{ ok, lines, counts }`; a failure line starts with `[outward-call-decision-road] FAIL`. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env, files } = {}) {
  const lines = [];
  const fail = (title, items, mark) => {
    if (!items.length) return;
    lines.push(`${TAG} FAIL — ${title}:`);
    for (const i of items) lines.push(`  ${mark} ${i}`);
  };
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} cannot be read: ${e?.message ?? e}`], counts: null };
  }
  const shape = dataProblems(recorded);
  if (shape.length) {
    fail(`${RECORDED_REL} is not well formed`, shape, "!");
    return { ok: false, lines, counts: null };
  }

  const guard = compareFloorWithBase({
    gate: GATE, envVar: BASE_VAR, floorPath: RECORDED_REL, headFloor: recorded,
    parse: (text) => JSON.parse(text), grown: recordedGrowth, repoRoot, env,
  });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => {
      const r = readFileAtBase(repoRoot, guard.ref, path);
      return !r.ok && r.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(RECORDED_REL)) {
      guardOk = true;
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${RECORDED_REL} (the change that introduces the check); the list is not compared on this run.`);
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);

  let found;
  try {
    found = scan(repoRoot, files);
  } catch (e) {
    return { ok: false, lines: [...lines, `${TAG} scanner error (never a pass): ${e?.message ?? e}`], counts: null };
  }
  // Each failing CALL SITE counts: a second unguarded call in a function already on the list is a new reach.
  const failing = new Map(); // key -> Map(call site -> reach)
  for (const r of found.reaches) {
    if (r.passes) continue;
    const sites = failing.get(keyOf(r)) ?? failing.set(keyOf(r), new Map()).get(keyOf(r));
    sites.set(`${r.line}:${r.column}`, r);
  }
  const listed = new Map(recorded.reaches.map((e) => [keyOf(e), countOf(e)]));
  const linesOf = (sites) => [...sites.values()].map((r) => r.line).sort((a, c) => a - c).join(", ");
  fail(`a call in core reaches an outward tool without the one decision road and is not on the list. ${WHAT_TO_DO}`,
    [...failing.entries()].filter(([k]) => !listed.has(k)).map(([k, sites]) => `${k} (line ${linesOf(sites)})`), "+");
  fail(`a listed function has more calls that reach the outward tool without the one decision road than its entry records. ${WHAT_TO_DO}`,
    [...failing.entries()].filter(([k, sites]) => listed.has(k) && sites.size > listed.get(k))
      .map(([k, sites]) => `${k}: ${sites.size} calls, recorded ${listed.get(k)} (line ${linesOf(sites)})`), "+");
  fail(`a listed reach is gone (remove its entry from ${RECORDED_REL}; the list only shrinks)`, [...listed.keys()].filter((k) => !failing.has(k)), "-");
  fail(`a listed function has fewer such calls than its entry records (lower its count in ${RECORDED_REL}; the list only shrinks)`,
    [...failing.entries()].filter(([k, sites]) => listed.has(k) && sites.size < listed.get(k))
      .map(([k, sites]) => `${k}: ${sites.size} calls, recorded ${listed.get(k)}`), "-");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const failingSites = [...failing.values()].reduce((sum, sites) => sum + sites.size, 0);
  const counts = { filesRead: found.filesRead, outwardTools: found.outward, reaches: found.reaches.length, passing: found.reaches.filter((r) => r.passes).length, failing: failingSites, recorded: recorded.reaches.length };
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — files read ${counts.filesRead}, outward tools ${counts.outwardTools}; calls that reach an outward tool ${counts.reaches} ` +
    `(through the decision road ${counts.passing}, without it ${counts.failing}); recorded ${counts.recorded}. See scripts/audit/extension-coupling-gates.md (${ISSUE}).`);
  return { ok, lines, counts, reaches: found.reaches };
}

/** The failing reaches, as list entries (`--census`); a recorded entry keeps its issue. */
export function census(repoRoot = REPO_ROOT) {
  const recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
  const byKey = new Map(recorded.reaches.map((e) => [keyOf(e), e]));
  const out = new Map();
  const sites = new Map();
  for (const r of scan(repoRoot).reaches) {
    if (r.passes) continue;
    const e = { file: r.file, unit: r.unit, road: r.road, tool: r.tool };
    (sites.get(keyOf(e)) ?? sites.set(keyOf(e), new Set()).get(keyOf(e))).add(`${r.line}:${r.column}`);
    out.set(keyOf(e), { ...(byKey.get(keyOf(e)) ?? { ...e, issue: ISSUE }) });
  }
  for (const [k, e] of out) {
    delete e.count;
    if (sites.get(k).size > 1) e.count = sites.get(k).size;
  }
  return { reaches: [...out.values()] };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--census")) {
    console.log(JSON.stringify(census(), null, 2));
  } else {
    const r = runCheck();
    for (const l of r.lines) (r.ok ? console.log : console.error)(l);
    process.exit(r.ok ? 0 : 1);
  }
}
