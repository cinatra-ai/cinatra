#!/usr/bin/env node
// Run step field registry gate (cinatra#5851, part of cinatra#5056).
//
// THE RULE. A screen that shows a run draws an input the agent asks for (a
// human-input step, a start input, or the replay of one) only through the
// surface renderer (`A2UiSurfaceRenderer`,
// packages/agents/src/a2ui-surface-renderer.tsx). Today core draws most of them
// by resolving the field through the field renderer registry
// (`fieldRendererRegistry`, packages/agents/src/field-renderer-registry.ts)
// and mounting the component it returns. Each place that does so is an item.
// The list of items may only shrink.
//
// WHAT THE CHECK READS. The full statement, with the items on main and the
// stated limits, is in run-step-field-registry-gate.md next to this file.
//   - Files: `.ts .tsx .mts .cts .js .jsx .mjs .cjs` under `src/**` and
//     `packages/*/src/**`. Not read: test files (`*.test.*`, `*.spec.*`),
//     `__tests__`, `__fixtures__`, `__mocks__`, `__stubs__`, `test(s)`,
//     `mock(s)` and `fixture(s)` folders, declarations (`.d.ts`), and
//     `node_modules`, `.next`, `dist`, and every file outside the two roots. In
//     a checkout the file list is git's view (tracked files and untracked
//     files that are not ignored). A file whose text does not contain the
//     registry's export name is not parsed (every form read below spells it).
//   - Parse: the TypeScript parser; nothing is matched as text.
//   - The registry: the export `fieldRendererRegistry` of the registry module,
//     reached as an identifier imported under that name (also when renamed:
//     `import { fieldRendererRegistry as r }`), a same-file alias of such an
//     identifier (`const r = fieldRendererRegistry`), a destructured binding
//     of that name (`const { fieldRendererRegistry } = await import(…)`), or a
//     property of that name (`agents.fieldRendererRegistry` after a namespace
//     import).
//   - The item: a call of `resolve` on the registry (`.resolve(…)`,
//     `?.resolve(…)`, `["resolve"](…)`): that call picks the component that
//     draws the field. `register` and `list` are not items: they draw nothing.
//   - The record of an item: `<file>` -> `<scope>#<n>`. `<scope>` is the chain
//     of named enclosing declarations (functions, classes, methods, and the
//     variable or property a function expression is assigned to, also through
//     a wrapper call such as `useCallback(…)` or an immediately called
//     function), outermost first, joined by `.`; `(module)` at the top level.
//     `<n>` counts the items of that scope in the file in source order. A
//     line number is never part of the record, so moving unrelated lines does
//     not change it.
//
// HOW IT TELLS AN AGENT'S INPUT FROM CORE'S LIFECYCLE CARDS. The registry draws
// only fields an agent declares: a gate's field, a start input, a sub-field of
// the setup form. Core's own lifecycle cards (the artifact review card, the
// publish and confirmation cards, any other pause core raises itself) are core
// components that do not resolve through the registry. So the item is the
// resolution itself; the check names no agent, no kind and no card, and never
// asks a file to mount the surface renderer. A file that mounts a lifecycle
// card and resolves nothing has no item. Another registry (the result
// renderers of artifact views, the UI override registry) is not this export
// and is not read.
//
// THE RULE `mounts` (stage 3). A screen that mounts a component whose own code
// resolves through the registry draws the input through the registry as well.
// Those components are derived, never listed: a top-level declaration whose own
// code holds a resolution, or uses another such declaration of its file (so a
// component that mounts one with the registry switched off, the schema-only
// floor, is one too). Each mount of one in ANOTHER file (`<C …>`, `<ns.C …>`,
// `createElement(C, …)`; `C` an import that leads to it through re-exports
// (named, renamed, star, and namespace re-exports `export * as ns`) and
// workspace package entries, or a same-file alias `const S = a ?? C`) is an
// item of the mounting file, `<scope>:<component>#<n>`, under the list's
// `mounts`, with the same judgment as the items. Its seed names cinatra#5649.
// A name is read in its lexical scope (the syntax tree, no type checker): a
// local declaration that shadows the import is not the import. A type position
// (`ComponentProps<typeof C>`, an annotation, `as`, `satisfies`, `import type`)
// is no use and no mount. The design fixtures (`src/app/design-fixtures/`)
// draw no run and are not read for mounts (isMountScanFile).
//
// STATED LIMITS (not read here; see the documentation):
//   - One step only: a component that mounts a resolving component of another
//     file is not itself derived, so a screen that mounts IT gets no item (the
//     item is at the first mount outside the resolving file). A call of a
//     resolving helper of another file is not a mount and is not read.
//   - A mount through a lazy or dynamic import, a value handed on (a prop, a
//     table entry, a registry entry, a binding destructured from a namespace),
//     or an import the resolver cannot lead to a read file (a path alias other
//     than `@/`, a package outside packages/).
//   - Drawing a step with neither the registry nor the surface renderer and
//     without a resolving component (for example a field component mounted
//     straight from its own module): next stage.
//   - Forms that are not read: `.bind`/`.call`/`.apply` on the resolve method,
//     an alias by a later assignment (`r = fieldRendererRegistry`), a default
//     parameter or a class field that holds the registry, a re-export of the
//     registry under another name.
//   - A deliberate disguise (`list().find(e => e.condition(…))`, a destructured
//     `resolve`, a registry handed in as a parameter) is not caught.
//
// FAIL CLOSED (exit 2): a file that cannot be read, a list that is missing or
// malformed.
//
// THE LIST (run-step-field-registry-gate.baseline.json) holds per file
// `{ issue, count, items }`. What is bounded is the COUNT of items per file;
// the names inside a file may change.
//   - Within a file: when the file's count does not grow, a changed name (a
//     renamed function, a renamed variable a callback is assigned to, a call
//     moved to another scope of the file) is a RE-KEY: the item keeps its
//     place, and `--write-baseline` rewrites its name. A file whose count
//     grows fails with the names the list does not hold.
//   - A moved or renamed file: the file carries its items when git reads it
//     as a rename of a whole file the list holds (`git diff -M`, git's default
//     similarity, status R; the old path is gone), and its count does not grow
//     against the old path's count. Any other file the list does not hold is
//     new: each of its items fails, also when a call moves there from a
//     recorded file.
//   - Renames for the check of the tree and for `--write-baseline` are read
//     from the last commit that changed the list to the working tree; for the
//     base comparison, from the base to the working tree.
// A recorded item that is gone fails until `--write-baseline` shrinks the
// list; a re-key fails until `--write-baseline` rewrites it; `--write-baseline`
// never adds an item and never raises a count. RUN_STEP_FIELD_REGISTRY_BASE=<ref>
// (or the pull request's base branch) refuses a list whose count grows against
// the base, per file or per renamed pair, with the shared floor base guard
// (lib/floor-base-guard.mjs); a base that holds neither the list nor this
// script is the introducing change.
//
// WHERE IT RUNS. Its test of record
// (scripts/audit/__tests__/run-step-field-registry-gate.test.mjs) runs in the
// root unit suite (`pnpm test:root`, the vitest include
// `scripts/audit/__tests__/**`).
//
// Usage:
//   node scripts/audit/run-step-field-registry-gate.mjs                  # check
//   node scripts/audit/run-step-field-registry-gate.mjs --report         # print the items
//   node scripts/audit/run-step-field-registry-gate.mjs --write-baseline # shrink the list
// Exit 0 = clean, 1 = findings, 2 = scanner error.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import tsDefault from "typescript";

import { compareFloorWithBase, readFileAtBase, reportFloorGuard } from "./lib/floor-base-guard.mjs";

const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const LIST_REL = "scripts/audit/run-step-field-registry-gate.baseline.json";
export const GATE_REL = "scripts/audit/run-step-field-registry-gate.mjs";
export const LIST_BASE_VAR = "RUN_STEP_FIELD_REGISTRY_BASE";
export const ISSUE = "cinatra#5851";
/** The issue that removes the items of the rule `mounts` (every run screen draws through the surface renderer). */
export const MOUNTS_ISSUE = "cinatra#5649";
const GATE = "run-step-field-registry";
const NOTE =
  "Run step field registry gate (cinatra#5851): per file, each call that resolves an input the agent asks for through " +
  "the field renderer registry instead of the surface renderer, recorded as <scope>#<n> (items); and per file, each mount of a " +
  "component in another file whose own code resolves through it, recorded as <scope>:<component>#<n> (mounts, cinatra#5649); a list that may only shrink. " +
  "Shrink it with `node scripts/audit/run-step-field-registry-gate.mjs --write-baseline` once the call is gone.";

/** The registry's export name and the method that picks a component. */
export const REGISTRY_EXPORT = "fieldRendererRegistry";
export const RESOLVE_METHOD = "resolve";

export class ScannerError extends Error {}

const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DECLARATION_RE = /\.d\.[mc]?ts$|\.d\.[^/]+\.ts$/;
const TEST_PATH_RE =
  /(?:\.(?:test|spec)\.[mc]?[tj]sx?$|(?:^|\/)(?:__tests__|__fixtures__|__mocks__|__stubs__|tests?|mocks?|fixtures?)\/)/;
const PRUNED_DIRS = new Set(["node_modules", ".next", "dist"]);

/** Is the repo-relative path `rel` a file the check reads? */
export function isScanFile(rel) {
  if (!CODE_FILE_RE.test(rel) || DECLARATION_RE.test(rel)) return false;
  if (!(rel.startsWith("src/") || /^packages\/[^/]+\/src\//.test(rel))) return false;
  if (rel.split("/").some((p) => PRUNED_DIRS.has(p))) return false;
  return !TEST_PATH_RE.test(rel);
}

/**
 * Is the read file `rel` a file the rule `mounts` reads for mounts? The design
 * fixtures (`src/app/design-fixtures/`) draw no run: they are left out, in the
 * form of the sibling border checks (artifact-ui-boundary-gate.mjs,
 * host-display-floor-gate.mjs). The rule `items` still reads them.
 */
export function isMountScanFile(rel) {
  return isScanFile(rel) && !rel.startsWith("src/app/design-fixtures/");
}

function walk(dir, rel, acc) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    if (PRUNED_DIRS.has(e.name)) continue;
    const relPath = `${rel}/${e.name}`;
    if (e.isDirectory()) walk(join(dir, e.name), relPath, acc);
    else if (e.isFile()) acc.push(relPath);
  }
  return acc;
}

/** The files the check reads: git's view when `repoRoot` is a checkout, else the file system. */
export function listScanFiles(repoRoot) {
  let files;
  if (existsSync(join(repoRoot, ".git"))) {
    files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src/", "packages/"], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
      .split("\0")
      .filter(Boolean);
  } else {
    files = [];
    for (const top of ["src", "packages"]) {
      for (const rel of walk(join(repoRoot, top), top, [])) files.push(rel);
    }
  }
  return [...new Set(files.map((f) => f.split("\\").join("/")))]
    .filter(isScanFile)
    .filter((rel) => existsSync(join(repoRoot, rel)))
    .sort();
}

function scriptKind(rel) {
  if (rel.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (rel.endsWith(".jsx") || /\.[mc]?js$/.test(rel)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.TS;
}

const unwrap = (node) => {
  let n = node;
  while (
    n &&
    (ts.isParenthesizedExpression(n) ||
      ts.isAsExpression(n) ||
      ts.isNonNullExpression(n) ||
      ts.isTypeAssertionExpression(n) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(n)))
  ) {
    n = n.expression;
  }
  return n;
};

/** The local names under which this file imports the registry export. */
function importedRegistryNames(sf) {
  const names = new Set();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue;
    const bindings = st.importClause.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const el of bindings.elements) {
      const imported = (el.propertyName ?? el.name).text;
      if (imported === REGISTRY_EXPORT) names.add(el.name.text);
    }
  }
  return names;
}

/** Is `expr` the registry in this file (`names`: imported names and same-file aliases)? */
function isRegistryExpr(expr, names) {
  const e = unwrap(expr);
  if (!e) return false;
  if (ts.isIdentifier(e)) return names.has(e.text);
  if (ts.isPropertyAccessExpression(e)) return e.name.text === REGISTRY_EXPORT;
  if (ts.isElementAccessExpression(e)) {
    const arg = e.argumentExpression;
    return Boolean(arg && ts.isStringLiteralLike(arg) && arg.text === REGISTRY_EXPORT);
  }
  return false;
}

/** Add the same-file aliases (`const r = <registry>`, also `a ?? <registry>`), to a fixed point. */
function collectAliases(sf, names) {
  let grew = true;
  while (grew) {
    grew = false;
    const visit = (node) => {
      // `const { fieldRendererRegistry } = mod` / `const { fieldRendererRegistry: r } = await import(…)`.
      if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && !names.has(node.name.text) && ts.isObjectBindingPattern(node.parent)) {
        if (propertyNameText(node.propertyName ?? node.name) === REGISTRY_EXPORT) {
          names.add(node.name.text);
          grew = true;
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && !names.has(node.name.text)) {
        const init = unwrap(node.initializer);
        const sides =
          ts.isBinaryExpression(init) &&
          [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(init.operatorToken.kind)
            ? [init.left, init.right]
            : ts.isConditionalExpression(init)
              ? [init.whenTrue, init.whenFalse]
              : [init];
        if (sides.some((s) => isRegistryExpr(s, names))) {
          names.add(node.name.text);
          grew = true;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return names;
}

function propertyNameText(name) {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  return "[computed]";
}

/** The name a function expression or arrow function is assigned to, or null when it is anonymous. */
function assignedName(fn) {
  let child = fn;
  let p = fn.parent;
  for (;;) {
    if (!p) return null;
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isNonNullExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(p))
    ) {
      child = p;
      p = p.parent;
      continue;
    }
    // A wrapper call (`useCallback(fn)`, `memo(fn)`) or an immediately called function (`(fn)()`).
    if (ts.isCallExpression(p) && (p.expression === child || p.arguments.includes(child))) {
      child = p;
      p = p.parent;
      continue;
    }
    break;
  }
  if (ts.isVariableDeclaration(p) && p.initializer === child) return ts.isIdentifier(p.name) ? p.name.text : "[pattern]";
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.initializer === child) return propertyNameText(p.name);
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === child) {
    const left = p.left;
    if (ts.isIdentifier(left)) return left.text;
    if (ts.isPropertyAccessExpression(left)) return left.name.text;
    return null;
  }
  if (ts.isExportAssignment(p)) return "default";
  return null;
}

/** The scope of `node`: its named enclosing declarations, outermost first. */
export function scopeOf(node) {
  const names = [];
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isClassExpression(p)) {
      names.push(p.name ? p.name.text : "default");
    } else if (ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isConstructorDeclaration(p)) {
      names.push(ts.isConstructorDeclaration(p) ? "constructor" : propertyNameText(p.name));
    } else if (ts.isFunctionExpression(p) || ts.isArrowFunction(p)) {
      const own = p.name?.text ?? assignedName(p);
      if (own) names.push(own);
    }
  }
  return names.length ? names.reverse().join(".") : "(module)";
}

/** Is `call` a call of `resolve` on the registry? */
function isResolveCall(call, names) {
  const callee = unwrap(call.expression);
  if (ts.isPropertyAccessExpression(callee)) {
    return callee.name.text === RESOLVE_METHOD && isRegistryExpr(callee.expression, names);
  }
  if (ts.isElementAccessExpression(callee)) {
    const arg = callee.argumentExpression;
    return Boolean(arg && ts.isStringLiteralLike(arg) && arg.text === RESOLVE_METHOD && isRegistryExpr(callee.expression, names));
  }
  return false;
}

/** The items of one source text: `<scope>#<n>` per resolution call, in source order. */
export function itemsOfSource(rel, text) {
  if (!text.includes(REGISTRY_EXPORT)) return [];
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel));
  const names = collectAliases(sf, importedRegistryNames(sf));
  const scopes = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && isResolveCall(node, names)) scopes.push(scopeOf(node));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const seen = new Map();
  return scopes.map((s) => {
    const n = (seen.get(s) ?? 0) + 1;
    seen.set(s, n);
    return `${s}#${n}`;
  });
}

// --- The mounts (the rule `mounts`, stage 3) -----------------------------
//
// A component whose own code resolves through the registry draws an agent's
// input through the registry wherever it is mounted. Which components those
// are is DERIVED from the code, never listed: a top-level declaration of a file
// is one when its own code holds a resolution (an item above), or when it uses
// (calls, mounts, or names) another top-level declaration of the same file that
// is one. A mount of such a component in ANOTHER file is an item of the rule
// `mounts` in the mounting file: a JSX element `<C …>` or `<ns.C …>`, or a
// `createElement(C, …)` call, with `C` an import that leads to the component
// (through re-exports), or a same-file alias of one (`const S = a ?? C`), each
// name read in its lexical scope.

const SOURCE_EXTS = [".tsx", ".ts", ".mts", ".cts", ".jsx", ".js", ".mjs", ".cjs"];

/** The workspace packages under packages/: name -> { dir, exports, main }. */
function workspacePackages(repoRoot) {
  const map = new Map();
  let dirs = [];
  try {
    dirs = readdirSync(join(repoRoot, "packages"), { withFileTypes: true });
  } catch {
    return map;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(repoRoot, "packages", d.name, "package.json"), "utf8"));
    } catch {
      continue; // a folder with no readable package.json is no package to import from
    }
    if (typeof pkg?.name === "string") map.set(pkg.name, { dir: `packages/${d.name}`, exports: pkg.exports, main: pkg.main });
  }
  return map;
}

function exportTarget(pkg, sub) {
  const pick = (v) => {
    if (typeof v === "string") return v;
    if (isPlainObject(v)) for (const k of ["import", "default", "types", "require"]) if (typeof v[k] === "string") return v[k];
    return null;
  };
  const ex = pkg.exports;
  if (typeof ex === "string") return sub === "." ? ex : null;
  if (isPlainObject(ex)) {
    if (Object.prototype.hasOwnProperty.call(ex, sub)) return pick(ex[sub]);
    for (const [k, v] of Object.entries(ex)) {
      const star = k.indexOf("*");
      if (star < 0 || !sub.startsWith(k.slice(0, star)) || !sub.endsWith(k.slice(star + 1))) continue;
      const t = pick(v);
      if (t) return t.replace("*", sub.slice(star, sub.length - (k.length - star - 1)));
    }
    if (Object.keys(ex).some((k) => k.startsWith("."))) return null;
  }
  if (sub === ".") return typeof pkg.main === "string" ? pkg.main : "./src/index";
  return `./src${sub.slice(1)}`;
}

/** The read file a module specifier of `fromRel` leads to, or null (not a file the check reads). */
export function resolveSpecifier(fromRel, spec, { packages, fileSet }) {
  let base;
  if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) {
    base = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  } else if (spec.startsWith("@/")) {
    base = `src/${spec.slice(2)}`;
  } else {
    const m = /^(@[^/]+\/[^/]+|[^@./][^/]*)(\/.+)?$/.exec(spec);
    const pkg = m && packages.get(m[1]);
    if (!pkg) return null;
    const target = exportTarget(pkg, m[2] ? `.${m[2]}` : ".");
    if (!target) return null;
    base = posix.normalize(posix.join(pkg.dir, target));
  }
  const stem = base.replace(/\.[mc]?js$/, "");
  for (const c of [base, ...SOURCE_EXTS.map((e) => `${stem}${e}`), ...SOURCE_EXTS.map((e) => `${base}/index${e}`)]) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

const hasModifier = (node, kind) => Boolean(ts.canHaveModifiers?.(node) && ts.getModifiers(node)?.some((m) => m.kind === kind));

/** The top-level declarations of a file: name -> { node, exported: Set<export name> }. */
function topLevelDeclarations(sf) {
  const decls = new Map();
  const add = (name, node, exportedAs) => {
    const d = decls.get(name) ?? { name, node, exported: new Set() };
    if (exportedAs) d.exported.add(exportedAs);
    decls.set(name, d);
  };
  for (const st of sf.statements) {
    const exported = hasModifier(st, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(st, ts.SyntaxKind.DefaultKeyword);
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && (st.name || isDefault)) {
      add(st.name ? st.name.text : "default", st, exported ? (isDefault ? "default" : st.name.text) : null);
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) add(d.name.text, d, exported ? d.name.text : null);
    }
  }
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        const local = (el.propertyName ?? el.name).text;
        if (decls.has(local)) decls.get(local).exported.add(el.name.text);
      }
    } else if (ts.isExportAssignment(st) && !st.isExportEquals && ts.isIdentifier(unwrap(st.expression)) && decls.has(unwrap(st.expression).text)) {
      decls.get(unwrap(st.expression).text).exported.add("default");
    }
  }
  return decls;
}

/** Is `id` an identifier in a reference position (not a property name, a key or an attribute name)? */
function isReference(id) {
  const p = id.parent;
  if (!p) return false;
  if ((ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p)) && p.name === id) return false;
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p)) && p.name === id) return false;
  if (ts.isJsxAttribute(p) && p.name === id) return false;
  if ((ts.isBindingElement(p) && p.propertyName === id) || (ts.isImportSpecifier(p) || ts.isExportSpecifier(p))) return false;
  if ((ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isEnumMember(p)) && p.name === id) return false;
  if ((ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isVariableDeclaration(p)) && p.name === id) return false;
  return true;
}

/**
 * Is `node` a type position? Nothing in it runs: a type annotation, a type
 * argument, `typeof X` inside a type, the type of `as` and `satisfies`, a type
 * alias, an interface, a type parameter, an `implements` clause. The expression
 * of an `extends` clause runs and is read.
 */
function isTypePosition(node) {
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isTypeParameterDeclaration(node)) return true;
  if (ts.isHeritageClause(node)) return node.token === ts.SyntaxKind.ImplementsKeyword;
  if (ts.isExpressionWithTypeArguments(node)) return false; // its expression runs; its type arguments are type nodes
  return ts.isTypeNode(node);
}

// --- Lexical scope --------------------------------------------------------
//
// A name is read in the scope it is written in. The reader below gives, for an
// identifier, the innermost declaration of its name that is visible there: a
// variable (`const`, `let`, `var`, also of a `for` statement), a parameter, a
// destructured binding, a function, a class, an enum, a namespace, the name of
// a function or class expression, a catch binding. It reads the syntax tree
// only (no type checker). Import bindings are not declarations here: a name
// with no declaration is the caller's to look up among the imports.

const OPAQUE = Object.freeze({ declaration: null });

function bindingNames(name, out = []) {
  if (ts.isIdentifier(name)) out.push(name.text);
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) if (ts.isBindingElement(el)) bindingNames(el.name, out);
  }
  return out;
}

/**
 * A reader of the lexical scope of one parsed file: `(identifier) =>
 * { declaration, scope } | null`. `declaration` is the variable declaration
 * when the name is a variable with an identifier name, else null (any other
 * local binding); `scope` is the node that holds the binding (the source file
 * for a top-level one). null: the file declares no such name around the
 * identifier (an import, or a global).
 */
function scopeReader() {
  const cache = new WeakMap();
  const set = (map, name, binding) => {
    if (!map.has(name)) map.set(name, binding);
  };
  const declare = (map, d) => {
    if (ts.isIdentifier(d.name)) set(map, d.name.text, { declaration: d });
    else for (const n of bindingNames(d.name)) set(map, n, OPAQUE);
  };
  const statements = (map, list) => {
    for (const st of list) {
      if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) declare(map, d);
      else if (
        (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st) || ts.isModuleDeclaration(st)) &&
        st.name &&
        ts.isIdentifier(st.name)
      ) {
        set(map, st.name.text, OPAQUE);
      }
    }
  };
  // `var` belongs to the enclosing function (or the file), from any block of it.
  const hoist = (map, root) => {
    const visit = (n) => {
      if (ts.isFunctionLike(n) || ts.isClassLike(n)) return;
      if (ts.isVariableDeclarationList(n) && !(n.flags & ts.NodeFlags.BlockScoped)) for (const d of n.declarations) declare(map, d);
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(root, visit);
  };
  const bindingsOf = (p) => {
    if (cache.has(p)) return cache.get(p);
    let map = null;
    if (ts.isSourceFile(p)) {
      map = new Map();
      statements(map, p.statements);
      hoist(map, p);
    } else if (ts.isBlock(p) || ts.isModuleBlock(p)) {
      map = new Map();
      statements(map, p.statements);
    } else if (ts.isCaseBlock(p)) {
      map = new Map();
      for (const clause of p.clauses) statements(map, clause.statements);
    } else if (ts.isFunctionLike(p)) {
      map = new Map();
      for (const param of p.parameters) for (const n of bindingNames(param.name)) set(map, n, OPAQUE);
      if (ts.isFunctionExpression(p) && p.name) set(map, p.name.text, OPAQUE);
      if (p.body) hoist(map, p.body);
    } else if (ts.isClassExpression(p) && p.name) {
      map = new Map([[p.name.text, OPAQUE]]);
    } else if (ts.isForStatement(p) || ts.isForInStatement(p) || ts.isForOfStatement(p)) {
      if (p.initializer && ts.isVariableDeclarationList(p.initializer)) {
        map = new Map();
        for (const d of p.initializer.declarations) declare(map, d);
      }
    } else if (ts.isCatchClause(p) && p.variableDeclaration) {
      map = new Map();
      for (const n of bindingNames(p.variableDeclaration.name)) set(map, n, OPAQUE);
    }
    cache.set(p, map);
    return map;
  };
  return (id) => {
    for (let p = id.parent; p; p = p.parent) {
      const binding = bindingsOf(p)?.get(id.text);
      if (binding) return { declaration: binding.declaration, scope: p };
    }
    return null;
  };
}

/**
 * The top-level declarations of one source text whose own code resolves through
 * the registry, directly or through another such declaration of the same file:
 * `[{ name, exported: [<export name>, …] }]`.
 */
export function resolvingDeclarations(rel, text) {
  if (!text.includes(REGISTRY_EXPORT)) return [];
  return resolvingDeclarationsOf(ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel)));
}

function resolvingDeclarationsOf(sf) {
  const names = collectAliases(sf, importedRegistryNames(sf));
  const decls = topLevelDeclarations(sf);
  const byNode = new Map([...decls.values()].map((d) => [d.node, d]));
  const ownerOf = (node) => {
    for (let p = node.parent; p; p = p.parent) if (byNode.has(p)) return byNode.get(p);
    return null;
  };
  const resolving = new Set();
  const uses = new Map([...decls.keys()].map((k) => [k, new Set()]));
  const bindingOf = scopeReader();
  const visit = (node) => {
    // A type position runs nothing: `ComponentProps<typeof C>` neither mounts nor calls `C`.
    if (isTypePosition(node)) return;
    if (ts.isCallExpression(node) && isResolveCall(node, names)) {
      const owner = ownerOf(node);
      if (owner) resolving.add(owner.name);
    } else if (ts.isIdentifier(node) && decls.has(node.text) && isReference(node)) {
      // A local binding of the same name (a parameter, a local variable) is not the top-level declaration.
      const binding = bindingOf(node);
      const owner = !binding || binding.scope === sf ? ownerOf(node) : null;
      if (owner && owner.name !== node.text) uses.get(owner.name).add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, used] of uses) {
      if (resolving.has(name)) continue;
      if ([...used].some((u) => resolving.has(u))) {
        resolving.add(name);
        grew = true;
      }
    }
  }
  return [...resolving].sort().map((name) => ({ name, exported: [...decls.get(name).exported].sort() }));
}

const STAR_RE = /(?:export|import)\s*\*/;
const DEFAULT_IMPORT_RE = /import\s+[A-Za-z_$][\w$]*\s*(?:,|from)/;

/**
 * Can `text` reach one of the export names `names`? Every form that is read
 * spells the name; a default export is reached by a default import or by the
 * word `default`; with `star`, a star export or a namespace import hands names
 * on without spelling them.
 */
function mayReach(text, names, { star = false } = {}) {
  if (star && STAR_RE.test(text)) return true;
  if (names.some((n) => n !== "default" && text.includes(n))) return true;
  return names.includes("default") && (text.includes("default") || DEFAULT_IMPORT_RE.test(text));
}

/**
 * The export table of the tree: file -> Map(export name -> { file, name }) for
 * each component whose own code resolves through the registry, with the
 * re-exports that lead to it (`export { C } from`, `export { C as D } from`,
 * `export { default as C } from`, `export * from`, an import exported again by
 * name or as the default). An export that is a namespace (`export * as ns
 * from`, or `import * as ns` exported again) is `{ members }`, the export map
 * of the module it names: `ns.C` leads to the component.
 */
function resolvingExports(files, textOf, parse, ctx) {
  const table = new Map();
  const put = (file, exportName, comp) => {
    if (!table.has(file)) table.set(file, new Map());
    const m = table.get(file);
    if (m.has(exportName)) return false;
    m.set(exportName, comp);
    return true;
  };
  for (const rel of files) {
    if (!textOf(rel).includes(REGISTRY_EXPORT)) continue;
    for (const d of resolvingDeclarationsOf(parse(rel))) {
      for (const e of d.exported) put(rel, e, { file: rel, name: d.name });
    }
  }
  for (let grew = true; grew; ) {
    grew = false;
    const known = [...new Set([...table.values()].flatMap((m) => [...m.keys()]))];
    for (const rel of files) {
      if (!mayReach(textOf(rel), known, { star: true })) continue;
      const sf = parse(rel);
      const imported = importBindings(sf, rel, table, ctx);
      for (const st of sf.statements) {
        // `import C from …; export default C`.
        if (ts.isExportAssignment(st) && !st.isExportEquals) {
          const e = unwrap(st.expression);
          const value = e && ts.isIdentifier(e) ? imported.get(e.text) : null;
          if (value && put(rel, "default", value)) grew = true;
          continue;
        }
        if (!ts.isExportDeclaration(st) || st.isTypeOnly) continue;
        if (st.moduleSpecifier && ts.isStringLiteralLike(st.moduleSpecifier)) {
          const target = table.get(resolveSpecifier(rel, st.moduleSpecifier.text, ctx));
          if (!target) continue;
          if (!st.exportClause) {
            for (const [n, value] of target) if (n !== "default" && put(rel, n, value)) grew = true;
          } else if (ts.isNamespaceExport(st.exportClause)) {
            // `export * as ns from …`: the name is the target's whole export map.
            if (put(rel, st.exportClause.name.text, { members: target })) grew = true;
          } else if (ts.isNamedExports(st.exportClause)) {
            for (const el of st.exportClause.elements) {
              const value = target.get((el.propertyName ?? el.name).text);
              if (value && put(rel, el.name.text, value)) grew = true;
            }
          }
        } else if (!st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            const value = imported.get((el.propertyName ?? el.name).text);
            if (value && put(rel, el.name.text, value)) grew = true;
          }
        }
      }
    }
  }
  return table;
}

/**
 * The import bindings of a file that lead to a resolving component: local name
 * -> the component `{ file, name }`, or a namespace `{ members }` (`import * as
 * ns`, or an import of a namespace export).
 */
function importBindings(sf, rel, table, ctx) {
  const imports = new Map();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || st.importClause.isTypeOnly || !ts.isStringLiteralLike(st.moduleSpecifier)) continue;
    const target = table.get(resolveSpecifier(rel, st.moduleSpecifier.text, ctx));
    if (!target) continue;
    const clause = st.importClause;
    if (clause.name && target.has("default")) imports.set(clause.name.text, target.get("default"));
    const b = clause.namedBindings;
    if (b && ts.isNamespaceImport(b)) imports.set(b.name.text, { members: target });
    if (b && ts.isNamedImports(b)) {
      for (const el of b.elements) {
        if (el.isTypeOnly) continue;
        const value = target.get((el.propertyName ?? el.name).text);
        if (value) imports.set(el.name.text, value);
      }
    }
  }
  return imports;
}

/** The sides of an alias initializer: `C`, `a ?? C`, `a || C`, `c ? C : D`. */
function aliasSides(initializer) {
  const init = unwrap(initializer);
  if (!init) return [];
  if (ts.isBinaryExpression(init) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(init.operatorToken.kind)) {
    return [init.left, init.right];
  }
  return ts.isConditionalExpression(init) ? [init.whenTrue, init.whenFalse] : [init];
}

/**
 * What an expression names in its lexical scope: a component `{ file, name }`,
 * a namespace `{ members }`, or null. An identifier is read at its innermost
 * declaration: a variable is an alias of what its initializer names
 * (`const S = C`, `const S = a ?? C`, `const S = c ? C : D`); any other local
 * binding (a parameter, a destructured binding, a function, a class, a catch
 * binding) names nothing, also when an import has the same name; a name with
 * no declaration is the import of that name. `ns.C` is the member of what
 * `ns` names.
 */
function valueOf(expr, env, path = new Set()) {
  const e = unwrap(expr);
  if (!e) return null;
  if (ts.isIdentifier(e)) {
    const binding = env.bindingOf(e);
    if (!binding) return env.imports.get(e.text) ?? null;
    const d = binding.declaration;
    if (!d || !d.initializer || path.has(d)) return null;
    path.add(d);
    const values = aliasSides(d.initializer)
      .map((s) => valueOf(s, env, path))
      .filter(Boolean);
    path.delete(d);
    return values.find((v) => v.file) ?? values[0] ?? null;
  }
  if (ts.isPropertyAccessExpression(e)) return valueOf(e.expression, env, path)?.members?.get(e.name.text) ?? null;
  return null;
}

/** The component an expression names (an import, `ns.C`, or a same-file alias of one, in its scope), or null. */
function componentOf(expr, env) {
  const value = valueOf(expr, env);
  return value?.file ? value : null;
}

/** The mount items of one parsed file: `<scope>:<component>#<n>`, in source order. */
function mountItemsOf(sf, rel, table, ctx) {
  const imports = importBindings(sf, rel, table, ctx);
  if (!imports.size) return [];
  const bindings = { imports, bindingOf: scopeReader() };
  const found = [];
  const visit = (node) => {
    let comp = null;
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) comp = componentOf(node.tagName, bindings);
    else if (ts.isCallExpression(node) && node.arguments.length) {
      const callee = unwrap(node.expression);
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
      if (name === "createElement") comp = componentOf(node.arguments[0], bindings);
    }
    if (comp && comp.file !== rel) found.push(`${scopeOf(node)}:${comp.name}`);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const seen = new Map();
  return found.map((s) => {
    const n = (seen.get(s) ?? 0) + 1;
    seen.set(s, n);
    return `${s}#${n}`;
  });
}

/**
 * The live items of both rules: `{ items, mounts, fileCount }`, each
 * `{ <file>: { issue, count, items } }`. Throws ScannerError.
 */
export function scanRunStepRegistry(repoRoot) {
  const files = listScanFiles(repoRoot);
  const texts = new Map();
  for (const rel of files) {
    try {
      texts.set(rel, readFileSync(join(repoRoot, rel), "utf8"));
    } catch (err) {
      throw new ScannerError(`${rel} cannot be read (${err?.message ?? err})`);
    }
  }
  const items = Object.create(null);
  for (const rel of files) {
    const found = itemsOfSource(rel, texts.get(rel));
    if (found.length) items[rel] = { issue: ISSUE, count: found.length, items: found };
  }
  const parsed = new Map();
  const parse = (rel) => {
    if (!parsed.has(rel)) parsed.set(rel, ts.createSourceFile(rel, texts.get(rel), ts.ScriptTarget.Latest, true, scriptKind(rel)));
    return parsed.get(rel);
  };
  const ctx = { packages: workspacePackages(repoRoot), fileSet: new Set(files) };
  const table = resolvingExports(files, (rel) => texts.get(rel), parse, ctx);
  // A file is parsed for mounts when its text names an export that leads to
  // such a component (every import form read spells it: `C`, `ns.C`), or, when
  // one is a default export, when it holds a default import or the word
  // `default` (mayReach).
  const exportNames = [...new Set([...table.values()].flatMap((m) => [...m.keys()]))];
  const mounts = Object.create(null);
  for (const rel of files) {
    if (!isMountScanFile(rel)) continue;
    if (!mayReach(texts.get(rel), exportNames)) continue;
    const found = mountItemsOf(parse(rel), rel, table, ctx);
    if (found.length) mounts[rel] = { issue: MOUNTS_ISSUE, count: found.length, items: found };
  }
  return { items, mounts, fileCount: files.length };
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Parse the list text: `{ <file>: { issue, count, items } }`. Throws on a malformed list. */
export function parseList(text) {
  const doc = JSON.parse(text);
  if (!isPlainObject(doc) || !isPlainObject(doc.items)) throw new Error("the list carries no items object");
  return parseEntries(doc.items);
}

/**
 * Parse the list's `mounts` (the rule `mounts`): `{ <file>: { issue, count, items } }`.
 * A list without it is malformed; with `{ optional: true }` (a base's copy from
 * before the rule) it is null.
 */
export function parseMounts(text, { optional = false } = {}) {
  const doc = JSON.parse(text);
  if (isPlainObject(doc) && !Object.prototype.hasOwnProperty.call(doc, "mounts") && optional) return null;
  if (!isPlainObject(doc) || !isPlainObject(doc.mounts)) throw new Error("the list carries no mounts object");
  return parseEntries(doc.mounts);
}

function parseEntries(entries) {
  const out = Object.create(null);
  for (const [k, v] of Object.entries(entries)) {
    if (
      !isPlainObject(v) ||
      typeof v.issue !== "string" ||
      !/^cinatra#\d+$/.test(v.issue) ||
      !Array.isArray(v.items) ||
      v.items.some((i) => typeof i !== "string" || !/#\d+$/.test(i)) ||
      v.count !== v.items.length
    ) {
      throw new Error(`the entry ${JSON.stringify(k)} is not { issue: "cinatra#<n>", count, items: ["<scope>#<n>", …] }`);
    }
    if (new Set(v.items).size !== v.items.length) throw new Error(`the entry ${JSON.stringify(k)} holds an item twice`);
    out[k] = { issue: v.issue, count: v.count, items: [...v.items] };
  }
  return out;
}

const keysOf = (...maps) => [...new Set(maps.flatMap((m) => Object.keys(m ?? {})))].sort();
const holds = (map, k) => Boolean(map) && Object.prototype.hasOwnProperty.call(map, k);
const itemsOf = (map, k) => (holds(map, k) ? map[k].items : []);
const missing = (a, b) => {
  const held = new Set(b);
  return a.filter((i) => !held.has(i)).sort();
};

const SHA_RE = /^[0-9a-f]{40,64}$/;

/**
 * The whole-file renames git reads from `fromRef` to the working tree, under
 * the two source roots: Map old path -> new path (`git diff -M`, git's default
 * similarity, status R only; no copy detection). An empty map when there is no
 * checkout, no reference, or git cannot tell: a moved file then reads as a new
 * file, the stricter reading.
 */
export function renamedFiles(repoRoot, fromRef) {
  const renames = new Map();
  if (!fromRef || !existsSync(join(repoRoot, ".git"))) return renames;
  let out;
  try {
    out = execFileSync(
      "git",
      ["diff", "--no-ext-diff", "--name-status", "-z", "-M", "--diff-filter=R", fromRef, "--", "src/", "packages/"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
    );
  } catch {
    return renames;
  }
  const parts = out.split("\0");
  for (let i = 0; i < parts.length && parts[i]; ) {
    if (/^R\d*$/.test(parts[i]) && parts[i + 1] && parts[i + 2]) {
      renames.set(parts[i + 1], parts[i + 2]);
      i += 3;
    } else i += 2;
  }
  return renames;
}

/** The last commit that changed the list, or null (no checkout, a list git does not know). */
export function lastListCommit(repoRoot) {
  if (!existsSync(join(repoRoot, ".git"))) return null;
  try {
    const sha = execFileSync("git", ["log", "-1", "--format=%H", "--", LIST_REL], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Per file of `now`, the file of `before` whose items it carries: the same
 * path, or the old path of a whole-file rename (`renames`, old -> new) when
 * `before` holds the old path and `now` does not. null: a file `before` does
 * not hold, whose every item is new. Each file of `before` is the origin of at
 * most one file of `now`.
 */
export function originsOf(before, now, renames = new Map()) {
  const origin = new Map();
  for (const k of keysOf(now)) {
    if (holds(before, k)) {
      origin.set(k, k);
      continue;
    }
    let from = null;
    for (const [o, n] of renames) if (n === k && holds(before, o) && !holds(now, o)) from = o;
    origin.set(k, from);
  }
  return origin;
}

/**
 * Compare two item maps (`{ <file>: { items } }`), `before` the list or the
 * base, `now` the tree or the head list. The count per file (or per renamed
 * pair) is what is bounded:
 *   - `grown`: per file whose count grows, or that has no origin, the items
 *     `before` does not hold for it: `{ file, item, from, was, now }`;
 *   - `rekeyed`: per file whose count does not grow, each name `before` does
 *     not hold, paired with a gone name, and each item that moved with its
 *     file, as `<file>: <item> (was <old file>: <old item>)` lines;
 *   - `gone`: the remaining names `before` holds and `now` does not, as
 *     `<file>: <item>` lines.
 */
export function compareItems(before, now, renames = new Map()) {
  const origin = originsOf(before, now, renames);
  const grown = [];
  const rekeyed = [];
  const gone = [];
  const carried = new Set();
  for (const k of keysOf(now)) {
    const o = origin.get(k);
    const nowItems = itemsOf(now, k);
    if (o === null) {
      for (const i of [...nowItems].sort()) grown.push({ file: k, item: i, from: null, was: 0, now: nowItems.length });
      continue;
    }
    carried.add(o);
    const was = itemsOf(before, o);
    const added = missing(nowItems, was);
    const dropped = missing(was, nowItems);
    if (nowItems.length > was.length) {
      for (const i of added) grown.push({ file: k, item: i, from: o, was: was.length, now: nowItems.length });
      for (const i of dropped) gone.push(`${o}: ${i}`);
      continue;
    }
    added.forEach((i, n) => rekeyed.push(`${k}: ${i} (was ${o}: ${dropped[n]})`));
    for (const i of dropped.slice(added.length)) gone.push(`${o}: ${i}`);
    if (k !== o) for (const i of [...nowItems].sort()) if (!added.includes(i)) rekeyed.push(`${k}: ${i} (was ${o}: ${i})`);
  }
  for (const o of keysOf(before)) if (!carried.has(o)) for (const i of itemsOf(before, o)) gone.push(`${o}: ${i}`);
  return { grown, rekeyed: rekeyed.sort(), gone: gone.sort(), origin };
}

/**
 * The live items against the list, with the renames since the list's last
 * commit: `fresh` (a new item: not held, in a file whose count grows or that
 * the list does not hold), `rekeyed` (a renamed scope or a moved file whose
 * count does not grow) and `stale` (gone), as `<file>: <item>` lines.
 */
export function diffWithList(found, list, renames = new Map()) {
  const { grown, rekeyed, gone } = compareItems(list, found, renames);
  return { fresh: grown.map((g) => `${g.file}: ${g.item}`), rekeyed, stale: gone };
}

/**
 * The growth of a head list against a base list: per file (or per renamed
 * pair, `renames` old -> new from the base to the head), a count that grows.
 */
export function listGrowth(base, head, renames = new Map()) {
  return compareItems(base, head, renames).grown.map((g) =>
    g.from === null
      ? `${g.file}: ${g.item} (the base does not hold it)`
      : `${g.file}: ${g.item} (the file's count grows from ${g.was}${g.from === g.file ? "" : ` in ${g.from}`} to ${g.now})`,
  );
}

const sortedEntries = (entries, previous, fallbackIssue) =>
  Object.fromEntries(
    Object.keys(entries)
      .sort()
      .map((k) => [
        k,
        { issue: previous[k]?.issue ?? entries[k].issue ?? fallbackIssue, count: entries[k].items.length, items: [...entries[k].items].sort() },
      ]),
  );

/** The list file's text, with both rules. An entry keeps the issue the list names for it. */
export function listDocument(items, previous = {}, mounts = {}, previousMounts = {}) {
  return `${JSON.stringify(
    { note: NOTE, items: sortedEntries(items, previous, ISSUE), mounts: sortedEntries(mounts, previousMounts, MOUNTS_ISSUE) },
    null,
    2,
  )}\n`;
}

/** A line of the rule `mounts`, told apart from a line of the rule `items`. */
const MOUNT_TAG = "[mounts] ";
const tagMounts = (lines) => lines.map((l) => `${MOUNT_TAG}${l}`);

/**
 * The committed list against the base (lib/floor-base-guard.mjs). The base's
 * copy is read with the renames git reads from that base (or from the merge
 * base the guard settles on) to the working tree; growth is a count that grows
 * per file or per renamed pair, or a file with no origin at the base, in either
 * rule. A base whose list has no `mounts` (from before the rule) holds no
 * judgment for that rule: this change introduces it, and its mounts are the seed.
 */
export function checkListAgainstBase({ repoRoot = REPO_ROOT, env = process.env, headList, headMounts = {} }) {
  const result = compareFloorWithBase({
    gate: GATE,
    envVar: LIST_BASE_VAR,
    floorPath: LIST_REL,
    headFloor: { list: headList, mounts: headMounts },
    parse: (text, at) => ({
      list: parseList(text),
      mounts: parseMounts(text, { optional: true }),
      renames: renamedFiles(at?.repoRoot ?? repoRoot, at?.ref),
    }),
    grown: (base, head) => [
      ...listGrowth(base.list, head.list, base.renames),
      ...(base.mounts === null ? [] : tagMounts(listGrowth(base.mounts, head.mounts, base.renames))),
    ],
    repoRoot,
    env,
  });
  if (result.ok && result.baseFloor && result.baseFloor.mounts === null) {
    return {
      ...result,
      lines: [
        ...result.lines,
        `[${GATE}] floor base guard: the list on "${result.ref}" has no mounts — this change introduces the rule \`mounts\`, and its mounts are the seed.`,
      ],
    };
  }
  if (result.status !== "unreadable" || !result.ref) return result;
  const listAtBase = readFileAtBase(repoRoot, result.ref, LIST_REL);
  const gateAtBase = readFileAtBase(repoRoot, result.ref, GATE_REL);
  if (listAtBase.ok || gateAtBase.ok) return result;
  if (/did not resolve/.test(listAtBase.reason ?? "")) return result;
  return {
    status: "introducing",
    ok: true,
    ref: result.ref,
    lines: [`[${GATE}] floor base guard: the base "${result.ref}" holds neither ${LIST_REL} nor ${GATE_REL} — this change introduces the gate, and its list is the seed.`],
  };
}

/**
 * Both rules against the list: `{ fresh, rekeyed, stale }`, the lines of the
 * rule `mounts` tagged `[mounts] `.
 */
export function diffBoth(scan, list, mounts, renames = new Map()) {
  const a = diffWithList(scan.items, list, renames);
  const b = diffWithList(scan.mounts, mounts, renames);
  return {
    fresh: [...a.fresh, ...tagMounts(b.fresh)],
    rekeyed: [...a.rekeyed, ...tagMounts(b.rekeyed)],
    stale: [...a.stale, ...tagMounts(b.stale)],
  };
}

/** The check of the test of record. Throws on a scanner error or an unreadable list. Returns `{ fresh, rekeyed, stale, guard }`. */
export function checkRecord({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const text = readFileSync(join(repoRoot, LIST_REL), "utf8");
  const list = parseList(text);
  const mounts = parseMounts(text);
  const scan = scanRunStepRegistry(repoRoot);
  const { fresh, rekeyed, stale } = diffBoth(scan, list, mounts, renamedFiles(repoRoot, lastListCommit(repoRoot)));
  const guard = checkListAgainstBase({ repoRoot, env, headList: list, headMounts: mounts });
  return { fresh, rekeyed, stale, guard };
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

/** The command line. Returns the exit code. */
export function main(argv = process.argv.slice(2), { env = process.env, out = console } = {}) {
  const repoRoot = resolve(argValue(argv, "--repo-root") ?? REPO_ROOT);
  const listPath = join(repoRoot, LIST_REL);
  let scan;
  let list = null;
  let mounts = null;
  try {
    scan = scanRunStepRegistry(repoRoot);
    if (!existsSync(listPath)) throw new ScannerError(`${LIST_REL} is missing`);
    try {
      const text = readFileSync(listPath, "utf8");
      list = parseList(text);
      mounts = parseMounts(text);
    } catch (err) {
      throw new ScannerError(`${LIST_REL} is not a readable list (${err?.message ?? err})`);
    }
  } catch (err) {
    out.error(`[${GATE}] SCANNER ERROR — ${err instanceof ScannerError ? err.message : err?.stack ?? err}`);
    return 2;
  }
  const total = Object.values(scan.items).reduce((n, e) => n + e.count, 0);
  const mountTotal = Object.values(scan.mounts).reduce((n, e) => n + e.count, 0);
  const summary =
    `${total} registry resolution(s) in ${Object.keys(scan.items).length} file(s) over ${scan.fileCount} file(s) read; ` +
    `${mountTotal} mount(s) of a component that resolves through the registry in ${Object.keys(scan.mounts).length} file(s)`;
  if (argv.includes("--report")) {
    out.log(`[${GATE}] ${summary}.`);
    for (const [tag, entries] of [["", scan.items], [MOUNT_TAG, scan.mounts]]) {
      for (const k of Object.keys(entries).sort()) {
        out.log(`  ${tag}${k}: ${entries[k].count}`);
        for (const i of entries[k].items) out.log(`    ${i}`);
      }
    }
    return 0;
  }
  const renames = renamedFiles(repoRoot, lastListCommit(repoRoot));
  const { fresh, rekeyed, stale } = diffBoth(scan, list, mounts, renames);
  if (argv.includes("--write-baseline")) {
    if (fresh.length) {
      out.error(`[${GATE}] REFUSING --write-baseline — the list only shrinks (a file's count may not grow, and a file the list does not hold may not join it):`);
      for (const f of fresh) out.error(`  + ${f}`);
      return 1;
    }
    // A moved file keeps the issue its old path names.
    const keep = (recorded, found) => {
      const previous = { ...recorded };
      for (const [k, o] of compareItems(recorded, found, renames).origin) if (o !== null && !holds(previous, k)) previous[k] = recorded[o];
      return previous;
    };
    writeFileSync(listPath, listDocument(scan.items, keep(list, scan.items), scan.mounts, keep(mounts, scan.mounts)));
    out.log(`[${GATE}] wrote ${relative(repoRoot, listPath)}: ${summary}.`);
    return 0;
  }
  let failed = false;
  if (fresh.length) {
    failed = true;
    out.error(
      `[${GATE}] FAIL — items the list does not hold (a screen draws an input the agent asks for through the field renderer registry: ` +
        `a resolution, or [mounts] a mount of a component whose own code resolves through it):`,
    );
    for (const f of fresh) out.error(`  + ${f}`);
  }
  if (rekeyed.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — recorded items whose scope or file was renamed, with no count that grows (rewrite the list: --write-baseline):`);
    for (const r of rekeyed) out.error(`  ~ ${r}`);
  }
  if (stale.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — recorded items that are gone (shrink the list: --write-baseline):`);
    for (const s of stale) out.error(`  - ${s}`);
  }
  if (!reportFloorGuard(checkListAgainstBase({ repoRoot, env, headList: list, headMounts: mounts }), out)) failed = true;
  if (failed) {
    out.error(`[${GATE}] Fix: draw the step through the surface renderer (A2UiSurfaceRenderer) from the step's declared surface, not through fieldRendererRegistry.resolve.`);
    return 1;
  }
  out.log(`[${GATE}] OK — ${summary}; no new item.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
