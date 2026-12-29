#!/usr/bin/env node
/**
 * Every tool call during an agent run passes core's MCP server boundary
 * (cinatra#6474; part of the border checks of cinatra#5056).
 *
 * THE RULE. Core's MCP server stops every write of an agent run to an outside
 * system and a person confirms it on one confirmation card. That stop exists
 * only in the MCP server: core registers each tool's handler on the server
 * (`server.registerTool(name, config, handler)`), and the server runs every
 * registered handler behind its boundary (`enforceMcpBoundary`,
 * src/lib/authz/mcp-boundary.ts, called from
 * packages/mcp-server/src/runtime-server.ts). Code that imports a tool handler
 * and calls it skips that boundary. This check fails when a source file that
 * runs an agent's tool calls does so.
 *
 * WHAT A TOOL HANDLER IS. The check keeps no list of tool names or handler
 * names. It reads where core registers handlers and takes the handlers from
 * there:
 *   (1) A REGISTRATION FILE is a code file under `src/` or `packages/<dir>/src/`
 *       (no tests) that calls `<server>.registerTool(...)`. Its third argument
 *       is the tool's handler.
 *   (2) A HANDLER MAP FACTORY is a function that a registration file imports and
 *       calls to get the map whose members it registers: the handler argument
 *       calls a same-file variable that holds a member of the map (`M[name]`,
 *       `M.name`, the value of `for (const [name, handler] of
 *       Object.entries(M))` or of `Object.values(M)`), and `M` is, through
 *       same-file variables, `as`, `await`, `?:` and object spreads, the call of
 *       an imported function (`create...Handlers()` in every case on main). An
 *       imported variable in that place is a HANDLER MAP. An imported function
 *       passed by its name as the handler argument is a HANDLER FUNCTION.
 *   (3) DERIVED, to a fixed point over the same files: a function whose
 *       returned value is a handler map (the factory's call, or an object that
 *       spreads one, as `collectAllPrimitiveHandlers()` does) is a handler map
 *       factory too, and a top-level variable whose value is a handler map is a
 *       handler map (`export const handlers = create...Handlers()`).
 *   A handler is found by its defining file and name; an import reaches it
 *   through relative paths, `@/` (src/), the `@cinatra-ai/<package>` export
 *   map of packages/<dir>/package.json, and `export { } from` / `export * from`
 *   re-exports.
 *
 * WHAT IT READS (scope of this stage). The code files (.ts .tsx .mts .js .mjs
 * .jsx) under `packages/agents/src/`, `packages/mcp-server/src/` and
 * `src/lib/authz/` without tests, mocks, fixtures and declaration files. A
 * registration file is the boundary itself and is not read. In the others, the
 * names bound by a static `import { a as b }` or `import * as ns` of a handler,
 * a handler map or a handler map factory, and (derived in the same file) a
 * same-file variable or top-level function whose value is a handler map, a
 * same-file alias of a factory (`const make = create...Handlers; make()`), and a
 * name destructured from a map (`const { some_tool } = create...Handlers()`,
 * `const { ...rest } = M`). The typed form `server.registerTool<Input>(...)` is a
 * registration too. Test-only files are not read, by the rule of the other
 * border checks: `*.test.*` / `*.spec.*` files and files under a `__tests__`,
 * `__fixtures__`, `__mocks__`, `__stubs__`, `test(s)`, `mock(s)` or `fixture(s)`
 * folder. An item is a call that:
 *   - CALLS a tool handler: `M[name](...)`, `M.name(...)`, a same-file variable
 *     that holds such a member or the value of a `for ... of Object.entries(M)`
 *     / `Object.values(M)`, or an imported handler function; or
 *   - HANDS one to other code: a handler map or a handler is an argument of a
 *     call or `new` (as `createInProcessPrimitiveTransport(create...Handlers())`
 *     does), except `Object.keys`, `Object.entries` and `Object.values`, which
 *     only list or walk the map.
 * Reading the tool names of a map (`Object.keys(M)`, `name in M`) is no item.
 *
 * KNOWN CASES. The items on main when the check landed are recorded in
 * RECORDED_REL, each with its file, its line at that time, the handler and the
 * use. An item matches an entry by file, handler and use (a line that moved is
 * no failure; `--census` prints the current lines). The list only shrinks: an
 * item not on it fails, a listed item that is gone fails until its entry is
 * removed, and against the base branch (scripts/audit/lib/floor-base-guard.mjs,
 * TOOL_HANDLER_BOUNDARY_BASE, else the pull request's base branch) a new entry
 * fails.
 *
 * STATED LIMITS (review standard: a check catches what an ordinary change does).
 * A dynamic `await import(...)` of a handler module is not read in this stage.
 * A handler reached through a function parameter, a class field, a callback of
 * `Object.entries(M).forEach(...)`, a computed import or an alias made through
 * another module than an export is not followed; shadowing of a name is not
 * modelled. A handler called as a constructor (`new handler(input)`) is not read
 * as a call: a tool handler is a function, not a constructor, so that form needs
 * a deliberate disguise. A tool handler written in place at its registration is the
 * registration's own code; the functions it calls are core's services, not
 * handlers. Core naming an extension's handler module is the coupling gates'
 * matter. Scope and next stage: scripts/audit/extension-coupling-gates.md,
 * section "Every tool call during a run passes core's MCP server boundary
 * (cinatra#6474)".
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test
 * of record scripts/audit/__tests__/tool-handler-boundary-gate.test.mjs, and on
 * its own with `node scripts/audit/tool-handler-boundary-gate.mjs` (`--census`
 * prints what it finds as list entries).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "tool-handler-boundary";
export const ISSUE = "cinatra#6474";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GATE_REL = "scripts/audit/tool-handler-boundary-gate.mjs";
export const RECORDED_REL = "scripts/audit/tool-handler-boundary-gate.recorded.json";
export const BASE_VAR = "TOOL_HANDLER_BOUNDARY_BASE";
const TAG = `[${GATE}]`;

/** The folders of core's source that run an agent's tool calls: the files read. */
export const SCAN_DIRS = Object.freeze(["packages/agents/src", "packages/mcp-server/src", "src/lib/authz"]);

export const USES = Object.freeze(new Set(["calls", "hands"]));
const LISTING_CALLS = new Set(["Object.keys", "Object.entries", "Object.values"]);
const CODE_RE = /\.(?:ts|tsx|mts|js|mjs|jsx)$/;
// Test-only folders and files are not read, by the rule of the other border checks
// (scripts/audit/core-outside-system-gate.mjs HOST_TEST_PATH_RE, application-border-gate.mjs TEST_PATH_RE).
const TEST_DIRS = ["__tests__", "__fixtures__", "__mocks__", "__stubs__", "test", "tests", "mock", "mocks", "fixture", "fixtures"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", ...TEST_DIRS]);
const TEST_PATH_RE = /(?:\.(?:test|spec)\.[mc]?[tj]sx?$|(?:^|\/)(?:__tests__|__fixtures__|__mocks__|__stubs__|tests?|mocks?|fixtures?)\/)/;
// A text prefilter only: the syntax reading decides. `\b` also lets the typed form `server.registerTool<Input>(...)` through.
const REGISTER_RE = /\.registerTool\b/;

export const WHAT_TO_DO =
  "Core's MCP server stops every write of an agent run for a person's confirmation; a tool handler called directly skips it. " +
  "Call the tool through core's MCP server (an MCP client, or callHostPrimitive of src/lib/extension-self-mcp.ts, which applies the boundary).";

class ScannerError extends Error {}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const isTestRel = (rel) => TEST_PATH_RE.test(rel) || /\.d\.[cm]?ts$/.test(rel);

// ---------------------------------------------------------------------------
// FILES

function walk(root, rel, acc) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return acc;
  for (const entry of readdirSync(abs).sort()) {
    const childRel = `${rel}/${entry}`;
    const st = statSync(join(root, childRel));
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(entry)) walk(root, childRel, acc);
    } else if (CODE_RE.test(entry) && !isTestRel(childRel)) {
      acc.push(childRel);
    }
  }
  return acc;
}

/** The code files the handlers are taken from: `src/` and every `packages/<dir>/src/`. */
function sourceFiles(root) {
  const out = walk(root, "src", []);
  const pk = join(root, "packages");
  if (existsSync(pk)) for (const dir of readdirSync(pk).sort()) if (statSync(join(pk, dir)).isDirectory()) walk(root, `packages/${dir}/src`, out);
  return out;
}

/** The files of a tree by path: text, parsed form and workspace packages, each read once. */
export function makeContext(root) {
  const texts = new Map();
  const sfs = new Map();
  const indexes = new Map();
  let packages = null;
  const ctx = {
    root,
    text(rel) {
      if (!texts.has(rel)) texts.set(rel, readFileSync(join(root, rel), "utf8"));
      return texts.get(rel);
    },
    sf(rel) {
      if (!sfs.has(rel)) {
        const kind = /\.[jt]sx$/.test(rel) ? ts.ScriptKind.TSX : rel.endsWith(".mjs") || rel.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS;
        sfs.set(rel, ts.createSourceFile(rel, ctx.text(rel), ts.ScriptTarget.Latest, true, kind));
      }
      return sfs.get(rel);
    },
    index(rel) {
      if (!indexes.has(rel)) indexes.set(rel, fileIndex(ctx.sf(rel)));
      return indexes.get(rel);
    },
    packages() {
      if (!packages) packages = readPackages(root);
      return packages;
    },
  };
  return ctx;
}

function readPackages(root) {
  const out = new Map();
  const pk = join(root, "packages");
  if (!existsSync(pk)) return out;
  for (const dir of readdirSync(pk).sort()) {
    const path = join(pk, dir, "package.json");
    if (!existsSync(path)) continue;
    try {
      const pkg = JSON.parse(readFileSync(path, "utf8"));
      if (typeof pkg?.name === "string") out.set(pkg.name, { dir: `packages/${dir}`, pkg });
    } catch {
      // a package.json that does not parse names no module
    }
  }
  return out;
}

/** The first file path of an export map target (a string, or the import / default / first condition). */
function exportTarget(t) {
  if (typeof t === "string") return t;
  if (isPlainObject(t)) for (const k of ["import", "default", "node", "types", ...Object.keys(t)]) if (k in t) {
    const r = exportTarget(t[k]);
    if (r) return r;
  }
  return null;
}

function tryFile(root, base) {
  const stem = base.replace(/\.(?:js|mjs|jsx)$/, "");
  const tries = [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.js`, `${stem}.mjs`, `${stem}/index.ts`, `${stem}/index.tsx`, `${stem}/index.js`];
  for (const t of tries) if (CODE_RE.test(t) && existsSync(join(root, t)) && statSync(join(root, t)).isFile()) return t;
  return null;
}

/** The repo-relative file a module specifier names, or null (an outside package, or not found). */
export function resolveModule(ctx, fromRel, spec) {
  if (spec.startsWith("./") || spec.startsWith("../")) return tryFile(ctx.root, posix.normalize(posix.join(posix.dirname(fromRel), spec)));
  if (spec.startsWith("@/")) return tryFile(ctx.root, posix.join("src", spec.slice(2)));
  const m = /^(@[^/]+\/[^/]+)(\/.*)?$/.exec(spec);
  if (!m) return null;
  const entry = ctx.packages().get(m[1]);
  if (!entry) return null;
  const sub = m[2] ? `.${m[2]}` : ".";
  const { exports: map } = entry.pkg;
  let target = null;
  if (typeof map === "string" || (isPlainObject(map) && !Object.keys(map).some((k) => k.startsWith(".")))) {
    if (sub === ".") target = exportTarget(map);
  } else if (isPlainObject(map)) {
    if (sub in map) target = exportTarget(map[sub]);
    else {
      for (const [k, v] of Object.entries(map)) {
        const star = k.indexOf("*");
        if (star < 0) continue;
        const pre = k.slice(0, star);
        const post = k.slice(star + 1);
        if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= pre.length + post.length) {
          const t = exportTarget(v);
          if (t) target = t.replaceAll("*", sub.slice(pre.length, sub.length - post.length));
          break;
        }
      }
    }
  } else if (sub === ".") {
    target = entry.pkg.module ?? entry.pkg.main ?? "./src/index.ts";
  }
  if (!target) return null;
  return tryFile(ctx.root, posix.normalize(posix.join(entry.dir, target)));
}

// ---------------------------------------------------------------------------
// ONE FILE

const isStr = (n) => n && ts.isStringLiteralLike(n);

function unwrap(e) {
  while (
    e &&
    (ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e)) || ts.isTypeAssertionExpression(e))
  ) e = e.expression;
  return e;
}

const isFunctionLike = (n) =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) ||
  ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);

function each(node, fn) {
  const visit = (n) => {
    fn(n);
    ts.forEachChild(n, visit);
  };
  visit(node);
}

const hasExport = (n) => !!n.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** What a file binds and exports. */
function fileIndex(sf) {
  const imports = new Map(); // local -> { spec, imported } ("*" for a namespace)
  const exportsLocal = new Map(); // exported name -> local name
  const reexports = []; // { spec, names: Map(exported -> imported) | null for `export *` }
  const top = new Map(); // top-level name -> FunctionDeclaration | VariableDeclaration
  const vars = new Map(); // name -> [VariableDeclaration] (any scope)
  const params = new Map(); // name -> [ParameterDeclaration]
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && isStr(st.moduleSpecifier) && st.importClause && !st.importClause.isTypeOnly) {
      const spec = st.moduleSpecifier.text;
      const nb = st.importClause.namedBindings;
      if (st.importClause.name) imports.set(st.importClause.name.text, { spec, imported: "default" });
      if (nb && ts.isNamespaceImport(nb)) imports.set(nb.name.text, { spec, imported: "*" });
      if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) if (!el.isTypeOnly) imports.set(el.name.text, { spec, imported: (el.propertyName ?? el.name).text });
    } else if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
      if (st.moduleSpecifier && isStr(st.moduleSpecifier)) {
        if (!st.exportClause) reexports.push({ spec: st.moduleSpecifier.text, names: null });
        else if (ts.isNamedExports(st.exportClause)) {
          const names = new Map();
          for (const el of st.exportClause.elements) if (!el.isTypeOnly) names.set(el.name.text, (el.propertyName ?? el.name).text);
          reexports.push({ spec: st.moduleSpecifier.text, names });
        }
      } else if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) if (!el.isTypeOnly) exportsLocal.set(el.name.text, (el.propertyName ?? el.name).text);
      }
    } else if (ts.isFunctionDeclaration(st) && st.name) {
      top.set(st.name.text, st);
      if (hasExport(st)) exportsLocal.set(st.name.text, st.name.text);
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        top.set(d.name.text, d);
        if (hasExport(st)) exportsLocal.set(d.name.text, d.name.text);
      }
    }
  }
  each(sf, (n) => {
    if (ts.isVariableDeclaration(n)) {
      const names = [];
      const bind = (b) => {
        if (ts.isIdentifier(b)) names.push(b.text);
        else if (ts.isObjectBindingPattern(b) || ts.isArrayBindingPattern(b)) for (const el of b.elements) if (ts.isBindingElement(el)) bind(el.name);
      };
      bind(n.name);
      for (const name of names) {
        if (!vars.has(name)) vars.set(name, []);
        vars.get(name).push(n);
      }
    } else if (ts.isParameter(n)) {
      const bind = (b) => {
        if (ts.isIdentifier(b)) {
          if (!params.has(b.text)) params.set(b.text, []);
          params.get(b.text).push(n);
        } else if (ts.isObjectBindingPattern(b) || ts.isArrayBindingPattern(b)) for (const el of b.elements) if (ts.isBindingElement(el)) bind(el.name);
      };
      bind(n.name);
    }
  });
  return { sf, imports, exportsLocal, reexports, top, vars, params };
}

const isScope = (n) => ts.isSourceFile(n) || ts.isBlock(n) || isFunctionLike(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isForStatement(n) || ts.isCaseBlock(n);
function enclosingScope(n) {
  for (let p = n.parent; p; p = p.parent) {
    if (ts.isVariableDeclarationList(p) && p.parent && (ts.isForOfStatement(p.parent) || ts.isForInStatement(p.parent) || ts.isForStatement(p.parent))) return p.parent;
    if (isScope(p)) return p;
  }
  return null;
}
const contains = (outer, inner) => inner.pos >= outer.pos && inner.end <= outer.end && inner.getSourceFile() === outer.getSourceFile();

/** The innermost variable declaration of `name` visible at `use`, or null (none, or a parameter is nearer). */
function localDecl(idx, name, use) {
  let best = null;
  let bestDepth = -1;
  const consider = (decl, isParam) => {
    const scope = isParam ? decl.parent : enclosingScope(decl);
    if (!scope || !contains(scope, use)) return;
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

/** The key `<file>#<name>` an exported name of `rel` stands for, following re-exports; null when not found. */
function canonicalOf(ctx, rel, name, seen = new Set()) {
  const mark = `${rel}#${name}`;
  if (seen.has(mark)) return null;
  seen.add(mark);
  const idx = ctx.index(rel);
  if (idx.exportsLocal.has(name)) {
    const local = idx.exportsLocal.get(name);
    const imp = idx.imports.get(local);
    if (imp && imp.imported !== "*") {
      const target = resolveModule(ctx, rel, imp.spec);
      return target ? canonicalOf(ctx, target, imp.imported, seen) : null;
    }
    return `${rel}#${local}`;
  }
  for (const re of idx.reexports) {
    if (re.names && !re.names.has(name)) continue;
    const target = resolveModule(ctx, rel, re.spec);
    if (!target) continue;
    const r = canonicalOf(ctx, target, re.names ? re.names.get(name) : name, seen);
    if (r) return r;
  }
  if (idx.top.has(name)) return `${rel}#${name}`;
  return null;
}

/** What an identifier or `ns.name` refers to: `{ key, imported }`, or null. */
function refOf(ctx, rel, e) {
  e = unwrap(e);
  if (!e) return null;
  const idx = ctx.index(rel);
  if (ts.isIdentifier(e)) {
    const imp = idx.imports.get(e.text);
    if (imp) {
      if (imp.imported === "*") return null;
      if (localDecl(idx, e.text, e)) return null; // a nearer same-named variable
      const target = resolveModule(ctx, rel, imp.spec);
      const key = target ? canonicalOf(ctx, target, imp.imported) : null;
      return key ? { key, imported: true } : null;
    }
    if (idx.top.has(e.text)) {
      const d = localDecl(idx, e.text, e);
      if (d && d !== idx.top.get(e.text)) return null;
      return { key: `${rel}#${e.text}`, imported: false };
    }
    return null;
  }
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
    const imp = idx.imports.get(e.expression.text);
    if (imp?.imported === "*") {
      const target = resolveModule(ctx, rel, imp.spec);
      const key = target ? canonicalOf(ctx, target, e.name.text) : null;
      return key ? { key, imported: true } : null;
    }
  }
  return null;
}

/** `Object.keys` / `Object.entries` / `Object.values`, or null. */
function objectMethod(e) {
  e = unwrap(e);
  if (e && ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "Object") return `Object.${e.name.text}`;
  return null;
}

/**
 * The expression readers of one file over the known handlers. `allow(ref)`
 * decides which references count (in the files read, a same-file original
 * factory does not: only an import, or a same-file derived one).
 */
function readers(ctx, rel, known, allow) {
  const idx = ctx.index(rel);
  const kindOf = (e) => {
    const ref = refOf(ctx, rel, e);
    if (!ref || !allow(ref)) return null;
    const k = known.get(ref.key);
    return k ? { kind: k.kind, key: ref.key } : null;
  };
  /** The handler map factory key an expression is, following same-file aliases (`const make = createXHandlers`), or null. */
  const factoryOf = (e, seen = new Set()) => {
    e = unwrap(e);
    if (!e) return null;
    const k = kindOf(e);
    if (k) return k.kind === "factory" ? k.key : null;
    if (ts.isConditionalExpression(e)) return factoryOf(e.whenTrue, seen) ?? factoryOf(e.whenFalse, seen);
    if (!ts.isIdentifier(e)) return null;
    const d = localDecl(idx, e.text, e);
    if (!d || seen.has(d) || !d.initializer || !ts.isIdentifier(d.name)) return null;
    seen.add(d);
    return factoryOf(d.initializer, seen);
  };
  /** The handler map key a destructured name of `d` yields: `const { ...rest } = M` is a map, `const { name } = M` a member. */
  const bindingOf = (d, name) => {
    if (!d?.initializer || !ts.isObjectBindingPattern(d.name)) return null;
    const el = d.name.elements.find((b) => ts.isIdentifier(b.name) && b.name.text === name);
    return el ? { rest: !!el.dotDotDotToken, map: el } : null;
  };
  /** The handler map key an expression yields, or null. */
  const mapOf = (e, seen = new Set()) => {
    e = unwrap(e);
    if (!e) return null;
    if (ts.isCallExpression(e)) return factoryOf(e.expression);
    if (ts.isConditionalExpression(e)) return mapOf(e.whenTrue, seen) ?? mapOf(e.whenFalse, seen);
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) return mapOf(e.left, seen) ?? mapOf(e.right, seen);
    if (ts.isObjectLiteralExpression(e)) {
      for (const p of e.properties) if (ts.isSpreadAssignment(p)) {
        const r = mapOf(p.expression, seen);
        if (r) return r;
      }
      return null;
    }
    if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) {
      const k = kindOf(e);
      if (k?.kind === "map") return k.key;
      if (!ts.isIdentifier(e)) return null;
      const d = localDecl(idx, e.text, e);
      if (!d || seen.has(d) || !d.initializer) return null;
      seen.add(d);
      if (ts.isIdentifier(d.name)) return mapOf(d.initializer, seen);
      // `const { ...rest } = M`: the rest is the map too.
      return bindingOf(d, e.text)?.rest ? mapOf(d.initializer, seen) : null;
    }
    return null;
  };
  /** The handler key a (callee) expression is a tool handler of, or null. */
  const handlerOf = (e, seen = new Set()) => {
    e = unwrap(e);
    if (!e) return null;
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      const r = mapOf(e.expression);
      if (r) return r;
    }
    if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) {
      const k = kindOf(e);
      if (k?.kind === "fn") return k.key;
    }
    if (!ts.isIdentifier(e)) return null;
    const d = localDecl(idx, e.text, e);
    if (!d || seen.has(d)) return null;
    seen.add(d);
    if (d.initializer && ts.isIdentifier(d.name)) return handlerOf(d.initializer, seen);
    // `const { some_tool } = createXHandlers()` / `const { some_tool: run } = M`: a member of the map.
    const b = bindingOf(d, e.text);
    if (b && !b.rest) return mapOf(d.initializer);
    // `for (const [name, handler] of Object.entries(M))` / `for (const handler of Object.values(M))`
    const list = d.parent;
    const loop = list?.parent;
    if (list && ts.isVariableDeclarationList(list) && loop && ts.isForOfStatement(loop)) {
      const it = unwrap(loop.expression);
      if (it && ts.isCallExpression(it) && it.arguments.length === 1) {
        const m = objectMethod(it.expression);
        const valueBound =
          (m === "Object.values" && ts.isIdentifier(d.name) && d.name.text === e.text) ||
          (m === "Object.entries" && ts.isArrayBindingPattern(d.name) && d.name.elements.length > 1 &&
            ts.isBindingElement(d.name.elements[1]) && ts.isIdentifier(d.name.elements[1].name) && d.name.elements[1].name.text === e.text);
        if (valueBound) return mapOf(it.arguments[0]);
      }
    }
    return null;
  };
  return { mapOf, handlerOf, factoryOf };
}

// ---------------------------------------------------------------------------
// THE HANDLERS: registrations, then derived

/** The registration calls of a file: `<x>.registerTool(...)`. */
function registrationCalls(sf) {
  const out = [];
  each(sf, (n) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "registerTool") out.push(n);
  });
  return out;
}

/** The handlers one registration file takes: adds `{ kind, via }` entries to `known`. */
function handlersOfRegistration(ctx, rel, known) {
  const idx = ctx.index(rel);
  const add = (ref, kind) => {
    if (!ref || known.has(ref.key)) return;
    known.set(ref.key, { kind, via: rel, derived: false });
  };
  const seenDecl = new Set();
  const traceMap = (e) => {
    e = unwrap(e);
    if (!e) return;
    if (ts.isCallExpression(e)) {
      const ref = refOf(ctx, rel, e.expression);
      if (ref?.imported) add(ref, "factory");
      else if (ref) {
        // a same-file function: its returned values
        const fn = idx.top.get(ref.key.slice(rel.length + 1));
        for (const r of returnedOf(fn)) traceMap(r);
      }
      return;
    }
    if (ts.isConditionalExpression(e)) return traceMap(e.whenTrue), traceMap(e.whenFalse);
    if (ts.isBinaryExpression(e)) return traceMap(e.left), traceMap(e.right);
    if (ts.isObjectLiteralExpression(e)) {
      for (const p of e.properties) if (ts.isSpreadAssignment(p)) traceMap(p.expression);
      return;
    }
    if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) {
      const ref = refOf(ctx, rel, e);
      if (ref?.imported) return add(ref, "map");
      if (!ts.isIdentifier(e)) return;
      const d = localDecl(idx, e.text, e);
      if (d && !seenDecl.has(d) && d.initializer && ts.isIdentifier(d.name)) {
        seenDecl.add(d);
        traceMap(d.initializer);
      }
    }
  };
  const traceHandler = (e, at) => {
    e = unwrap(e);
    if (!e) return;
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) return traceMap(e.expression);
    if (!ts.isIdentifier(e)) return;
    const d = localDecl(idx, e.text, at ?? e);
    if (!d || seenDecl.has(d)) return;
    seenDecl.add(d);
    if (d.initializer && ts.isIdentifier(d.name)) return traceHandler(d.initializer);
    const list = d.parent;
    const loop = list?.parent;
    if (list && ts.isVariableDeclarationList(list) && loop && ts.isForOfStatement(loop)) {
      const it = unwrap(loop.expression);
      if (it && ts.isCallExpression(it) && it.arguments.length === 1 && ["Object.entries", "Object.values"].includes(objectMethod(it.expression))) traceMap(it.arguments[0]);
    }
  };
  for (const call of registrationCalls(ctx.sf(rel))) {
    const arg = call.arguments[2];
    if (!arg) continue;
    const a = unwrap(arg);
    if (ts.isIdentifier(a) || ts.isPropertyAccessExpression(a)) {
      const ref = refOf(ctx, rel, a);
      if (ref?.imported) add(ref, "fn");
      else traceHandler(a);
      continue;
    }
    // A handler written in place: the same-file variables it calls hold the registered handler (`handler(...)`).
    each(a, (n) => {
      if (!ts.isCallExpression(n)) return;
      const callee = unwrap(n.expression);
      if (callee && ts.isIdentifier(callee)) traceHandler(callee, callee);
    });
  }
}

/** The returned values of a function (its own `return`s, not those of nested functions; an expression body). */
function returnedOf(fn) {
  if (!fn) return [];
  let body = fn;
  if (ts.isVariableDeclaration(fn)) {
    const init = unwrap(fn.initializer);
    if (!init || !(ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return [];
    body = init;
  }
  if (!body.body) return [];
  if (!ts.isBlock(body.body)) return [body.body];
  const out = [];
  const visit = (n) => {
    if (n !== body.body && isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, visit);
  };
  visit(body.body);
  return out;
}

const isFunctionDecl = (d) => ts.isFunctionDeclaration(d) || (ts.isVariableDeclaration(d) && d.initializer && (ts.isArrowFunction(unwrap(d.initializer)) || ts.isFunctionExpression(unwrap(d.initializer))));

/** Derive, to a fixed point over `files`: functions that return a handler map, and top-level variables that hold one. */
function derive(ctx, files, known) {
  // The names a file must hold to be read: each handler's own name, and a name it is exported or re-exported under.
  const names = new Set();
  for (let round = 0; round < 50; round += 1) {
    let changed = false;
    for (const k of known.keys()) {
      const n = k.slice(k.lastIndexOf("#") + 1);
      if (!names.has(n)) names.add(n);
    }
    for (const rel of files) {
      const text = ctx.text(rel);
      let hit = false;
      for (const n of names) if (text.includes(n)) { hit = true; break; }
      if (!hit) continue;
      const idx = ctx.index(rel);
      const { mapOf, factoryOf } = readers(ctx, rel, known, () => true);
      for (const [name, decl] of idx.top) {
        const key = `${rel}#${name}`;
        if (known.has(key)) continue;
        let via = null;
        if (isFunctionDecl(decl)) {
          for (const r of returnedOf(decl)) if ((via = mapOf(r))) break;
          if (via) known.set(key, { kind: "factory", via, derived: true });
        } else if (ts.isVariableDeclaration(decl) && decl.initializer) {
          via = mapOf(decl.initializer);
          if (via) known.set(key, { kind: "map", via, derived: true });
          else if ((via = factoryOf(decl.initializer))) known.set(key, { kind: "factory", via, derived: true });
        }
        if (via) changed = true;
      }
      const exported = [...idx.exportsLocal.keys(), ...idx.reexports.flatMap((re) => (re.names ? [...re.names.keys()] : []))];
      for (const name of exported) {
        if (names.has(name)) continue;
        const key = canonicalOf(ctx, rel, name);
        if (key && known.has(key)) {
          names.add(name);
          changed = true;
        }
      }
    }
    if (!changed) return;
  }
  throw new ScannerError("deriving the handler maps did not settle in 50 rounds");
}

/** Every tool handler of the tree: `Map(key -> { kind: "factory"|"map"|"fn", via, derived })` and the registration files. */
export function findHandlers(root) {
  const ctx = makeContext(root);
  const files = sourceFiles(root);
  const registrations = files.filter((rel) => REGISTER_RE.test(ctx.text(rel)) && registrationCalls(ctx.sf(rel)).length > 0);
  const known = new Map();
  for (const rel of registrations) handlersOfRegistration(ctx, rel, known);
  derive(ctx, files, known);
  return { ctx, files, registrations, known };
}

// ---------------------------------------------------------------------------
// THE FILES READ

const lineOf = (sf, n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

/** The items of one file: `{ file, line, handler, use }`, in source order. */
export function itemsOf(ctx, rel, known) {
  const { mapOf, handlerOf } = readers(ctx, rel, known, (ref) => ref.imported || known.get(ref.key)?.derived === true);
  const sf = ctx.sf(rel);
  const out = [];
  each(sf, (n) => {
    if (!ts.isCallExpression(n) && !ts.isNewExpression(n)) return;
    if (ts.isCallExpression(n)) {
      const h = handlerOf(n.expression);
      if (h) {
        out.push({ file: rel, line: lineOf(sf, n), handler: h, use: "calls" });
        return;
      }
    }
    if (LISTING_CALLS.has(objectMethod(n.expression))) return;
    for (const a of n.arguments ?? []) {
      const h = mapOf(a) ?? handlerOf(a);
      if (h) {
        out.push({ file: rel, line: lineOf(sf, n), handler: h, use: "hands" });
        return;
      }
    }
  });
  return out;
}

/** The items of the files read: sorted by file and line. */
export function scan(root) {
  for (const dir of SCAN_DIRS) if (!existsSync(join(root, dir))) throw new ScannerError(`the folder ${dir} is not found (the check's scope names it)`);
  const { ctx, registrations, known } = findHandlers(root);
  if (!registrations.length) throw new ScannerError("no file registers a tool (`<server>.registerTool(...)`), so no tool handler can be found");
  if (![...known.values()].some((k) => !k.derived)) throw new ScannerError("the registrations name no imported handler, handler map or factory, so the check would read nothing");
  const boundary = new Set(registrations);
  const items = [];
  let read = 0;
  for (const dir of SCAN_DIRS) {
    for (const rel of walk(root, dir, [])) {
      if (boundary.has(rel)) continue;
      read += 1;
      items.push(...itemsOf(ctx, rel, known));
    }
  }
  items.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  const counts = {
    registrations: registrations.length,
    handlers: known.size,
    filesRead: read,
    items: items.length,
  };
  return { items, counts, known };
}

// ---------------------------------------------------------------------------
// THE RECORDED LIST

const itemKey = (e) => `${e.file} :: ${e.handler} :: ${e.use}`;

function multiset(list) {
  const m = new Map();
  for (const e of list) m.set(itemKey(e), (m.get(itemKey(e)) ?? 0) + 1);
  return m;
}

/** What is wrong with the shape of the recorded list (one line each). */
export function dataProblems(recorded) {
  if (!isPlainObject(recorded)) return ["the list is not an object"];
  if (!Array.isArray(recorded.calls)) return ["calls is not an array"];
  const out = [];
  recorded.calls.forEach((e, i) => {
    if (!isPlainObject(e) || typeof e.file !== "string" || typeof e.handler !== "string" || typeof e.use !== "string") out.push(`calls[${i}] needs file, line, handler and use`);
    else if (!USES.has(e.use)) out.push(`calls[${i}] use ${JSON.stringify(e.use)} is not "calls" or "hands"`);
    if (!isPlainObject(e) || !Number.isInteger(e.line) || e.line < 1) out.push(`calls[${i}] needs its line (a positive whole number)`);
  });
  return out;
}

/** The growth of the recorded list against the base's copy: one line per entry the base does not hold. */
export function recordedGrowth(base, head) {
  const have = multiset(isPlainObject(base) && Array.isArray(base.calls) ? base.calls : []);
  const out = [];
  for (const [k, n] of multiset(Array.isArray(head?.calls) ? head.calls : [])) {
    const was = have.get(k) ?? 0;
    if (n > was) out.push(`calls ${k} (new${n - was > 1 ? ` x${n - was}` : ""})`);
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// THE CHECK

/** Run the check. Returns `{ ok, lines, counts, items }`; a failure line starts with `[tool-handler-boundary] FAIL`. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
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

  let result;
  try {
    result = scan(repoRoot);
  } catch (e) {
    return { ok: false, lines: [...lines, `${TAG} scanner error (never a pass): ${e?.message ?? e}`], counts: null };
  }
  const { items, counts } = result;

  const listed = multiset(recorded.calls);
  const found = multiset(items);
  const added = [];
  const seen = new Map();
  for (const it of items) {
    const k = itemKey(it);
    seen.set(k, (seen.get(k) ?? 0) + 1);
    if (seen.get(k) > (listed.get(k) ?? 0)) added.push(`${it.file}:${it.line} :: ${it.handler} :: ${it.use}`);
  }
  const gone = [];
  for (const [k, n] of listed) {
    const have = found.get(k) ?? 0;
    if (n > have) {
      const at = recorded.calls.filter((e) => itemKey(e) === k).map((e) => e.line).join(", ");
      gone.push(`${k}${n - have > 1 ? ` x${n - have}` : ""} (recorded at line ${at})`);
    }
  }
  fail(`code outside core's MCP server boundary imports a tool handler and calls it, or hands it on, and it is not on the list. ${WHAT_TO_DO}`, added, "+");
  fail(`a listed call is gone (remove its entry from ${RECORDED_REL}; the list only shrinks)`, gone, "-");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const summary = { ...counts, recorded: recorded.calls.length };
  lines.push(
    `${TAG} ${ok ? "OK" : "FAILED"} — registration files ${summary.registrations}, tool handlers found ${summary.handlers}; ` +
      `files read ${summary.filesRead}, calls of a tool handler ${summary.items}; recorded ${summary.recorded}. ` +
      `See scripts/audit/extension-coupling-gates.md (${ISSUE}).`,
  );
  return { ok, lines, counts: summary, items };
}

/** The items found, as list entries (`--census`). */
export function census(repoRoot = REPO_ROOT) {
  return { calls: scan(repoRoot).items };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--census")) {
    console.log(JSON.stringify(census(), null, 2));
  } else if (process.argv.includes("--handlers")) {
    for (const [k, v] of findHandlers(REPO_ROOT).known) console.log(`${v.kind}\t${k}\t<- ${v.via}`);
  } else {
    const r = runCheck();
    for (const l of r.lines) (r.ok ? console.log : console.error)(l);
    process.exit(r.ok ? 0 : 1);
  }
}
