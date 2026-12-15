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
// THE RULE `mounts` (stages 3 and 4). A screen that mounts a component whose
// own code resolves through the registry draws the input through the registry
// as well. These stages read the forms below (MOUNT_FORMS: `file`, `package`,
// `re-export`, `alias`); everything else is refused (read as no item, never as
// a failure):
//   - The component (derived, never listed): a top-level `export function C`,
//     `export class C` or `export const C = ` an arrow function or a function
//     expression, whose code holds, in a position that runs (not a type
//     position), a call `fieldRendererRegistry.resolve(…)` (or `?.resolve`) on
//     the plain named import `{ fieldRendererRegistry }`, or a USE of a
//     top-level function, class or such const of the same file that does. A use
//     is exactly two forms: a call by the plain name (`h(…)`, `h?.(…)`) and a
//     JSX element with the plain name (`<H …>`). Every other reference
//     (`h.name`, `h` as a value or a prop, `typeof h`, `new h()`, a tagged
//     template, an array or object holding it) is no use in this stage.
//     FILE-WIDE RULE: `C`, every such helper and `fieldRendererRegistry` are
//     each declared exactly once in the whole file (a value declaration of
//     any kind, anywhere; type-level names do not count). A file that declares
//     one of them a second time (shadowing, an overload) is not read for it.
//   - The module (form `file`): a specifier `./…`, `../…` or `@/…` (the `src/`
//     folder) that names a FILE, in two disjoint cases (after joining and
//     normalizing). The file kinds are ONE list (FILE_EXTENSIONS): `.ts .tsx
//     .mts .cts .js .jsx .mjs .cjs`; the order is the check's own fixed one.
//     (1) The last segment ends in one of them: the only candidate is exactly
//     that path; if it is no file the specifier is not resolved (`./card.js` is
//     `card.js`, never `card.ts`, never `card.js.ts`). (2) Every other
//     specifier, dotted or not (`./card`, `./card.view`, `./card.css`): the
//     first existing `<path><ext>` in the order of the list. A trailing `/`, a
//     last segment `.` or `..`, an `index` file, a query or a hash: unresolved.
//   - The module (form `package`, stage 4): a package specifier `<name>` or
//     `<name>/<subpath>` whose `<name>` is the `name` of exactly one
//     `packages/*/package.json`, resolved through that file's `exports` ONLY:
//     a string `exports` for `<name>` itself, or an object whose keys all start
//     with `.`, looked up by the exact key `.` or `./<subpath>` (no `*` key),
//     whose value is a string `./…` that names, inside the package folder, a
//     file of one of FILE_EXTENSIONS (exactly that path; nothing appended).
//     Every other `exports` form (conditions, arrays, `null`, patterns), `main`,
//     `types`, `tsconfig.json` paths and packages outside `packages/*`:
//     unresolved. A `package.json` there that does not parse fails closed.
//   - Named re-exports (form `re-export`, stage 4): when the module the
//     specifier names does not declare the component, a statement
//     `export { C } from "<spec>"` of that module (C not renamed, not
//     type-only, the only export of the name C in that module) is followed,
//     `<spec>` read by the two module forms above, from module to module until
//     the declaring file (no module twice). The modules followed are files the
//     scan reads.
//   - The mount: the mounting file imports the name plainly
//     (`import { C } from "<module>"`) and mounts it as a JSX element
//     (`<C …>`, `<C/>`), and the file declares the name nowhere but in that
//     import (FILE-WIDE RULE again, no scope analysis).
//   - A same-file alias (form `alias`, stage 4): `const S = C`, also
//     `const S = x ?? C`, `x || C`, `c ? x : C` (and an alias of such an
//     alias), where C is such an import and S is declared exactly once in the
//     file (FILE-WIDE RULE); a JSX element `<S …>` mounts C. When both sides
//     name such a component, the first side in source order is the one recorded.
// Each such mount is an item of the mounting file, `<scope>:<component>#<n>`
// (`<component>` the imported name), under the list's `mounts`, with the same
// judgment as the items. Its seed names cinatra#5649. The mounts are read in
// the same files as the items.
//
// THE FORMS AGAINST THE BASE. The list names the forms its mounts were read in
// (`mountForms`, exactly MOUNT_FORMS). A base list without `mountForms` was
// read in the form `file` only. On the base comparison, a mount the list adds
// that the check reads in a form the base's list does not name (the scan of
// the tree tells each mount's forms) is the seed of that form, not growth;
// every other mount the list adds is growth, as before.
//
// THE REGISTRY ROAD. The rule `items` reads the registry by its name from any
// module (a package specifier and a re-export included). The derivation of a
// component reads the plain named import `{ fieldRendererRegistry }` from any
// specifier. On main every file that reaches the registry imports it plainly by
// a relative path, so no registry form of stage 4 occurs there.
//
// THE RULE `floor` (cinatra#5943, check 5 of cinatra#5941). A step's surface
// fills only the body of core's card: the answer is sent by core's Continue,
// never by a send control of the surface. So every mount of the surface
// renderer, read in the forms of the rule `mounts`, has a `floor` that is a
// function and draws core's Continue on every path: a component that itself
// draws, on every path, the control with `data-action="submit-hitl-screen"` (derived, never
// listed). A mount with a literal `disabled` (a read-only replay) needs the
// `floor`, but no Continue in it. Nothing is recorded: a finding always fails.
// That the renderer draws no send of its own beside a floor is held by
// behaviour in the test of record's file. Scope: the documentation.
//
// STATED LIMITS (not read here; see the documentation):
//   - Next stage / stated limit for the rule `mounts`, one line each:
//     `createElement(C, …)`: not read; on main its one use mounts a floor that
//       passes a flag that skips the registry, and the derivation cannot yet
//       tell such a use from a resolving one, so reading it would record a mount
//       that does not resolve.
//     Package `exports` forms other than an exact string entry, `main`,
//       `types`, `tsconfig.json` paths, packages outside `packages/*`.
//     Folder and `index` imports, an explicit `./card.js` for a file `card.ts`.
//     Star re-exports (`export * from`, `export * as ns from`), a renamed
//       re-export, `export { default as C }`, an import exported again.
//     Namespace, default and renamed imports.
//     Lazy and dynamic imports (`lazy(() => import(…))`, `await import(…)`).
//     Wrapper expressions (`memo(…)`, `forwardRef(…)`) and export lists.
//     Overloaded declarations.
//     Files that declare the name again (the FILE-WIDE RULE), a `let` or `var`
//       alias, an alias by a later assignment or by `&&`.
//     A component or a same-file helper handed on as a value (a prop, an array
//       or object entry, `h.bind`).
//     Another form of reaching the registry inside the component (renamed,
//       namespace or aliased registry, `["resolve"]`, a cast).
//   - One step only: a component that mounts a resolving component of another
//     file is not itself derived, so a screen that mounts IT gets no item (the
//     item is at the first mount outside the resolving file). A call of a
//     resolving helper of another file is not a mount and is not read.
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
// FAIL CLOSED (exit 2): a file that cannot be read, a `packages/*/package.json`
// that does not parse, a list that is missing or malformed (also a list whose
// `mountForms` are not exactly the forms the check reads).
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
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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

/**
 * The forms the rule `mounts` reads, as the list names them (`mountForms`):
 * `file` (a relative or `@/` path), `package` (a package specifier through
 * `exports`), `re-export` (a named re-export followed), `alias` (a same-file
 * const alias mounted). A base list without `mountForms` was read in BASE_FORMS.
 */
export const MOUNT_FORMS = ["file", "package", "re-export", "alias"];
const BASE_FORMS = ["file"];

/** The registry's export name and the method that picks a component. */
export const REGISTRY_EXPORT = "fieldRendererRegistry";
export const RESOLVE_METHOD = "resolve";

export class ScannerError extends Error {}

/**
 * The file kinds the check reads, in ONE list: the scan takes a file of one of
 * them, and an exact import of a file of one of them names that file.
 */
export const FILE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const CODE_FILE_RE = new RegExp(`(?:${FILE_EXTENSIONS.map((e) => e.replace(".", "\\.")).join("|")})$`);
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
// One exact form is read (see the header). Out of scope is refused: no item,
// never a failure. No scope analysis: a name the file declares twice is out.

/** A specifier the stage does not read: a query or a hash, a trailing `/`, a last segment `.` or `..`. */
const UNREAD_SPEC_RE = /[?#]|\/$|(?:^|\/)\.\.?$/;

/**
 * The repo-relative FILE a specifier of `fromRel` names, or null: `./…`,
 * `../…` or `@/…` (the `src/` folder), joined and normalized, when exactly one
 * of the cases below names a file. Two disjoint cases and nothing else:
 *   1. The last segment ends in one of FILE_EXTENSIONS: the ONLY candidate is
 *      exactly that path. If it is no file, the specifier is not resolved; an
 *      extension is never appended to it (`./card.js` is `card.js`, never
 *      `card.ts` or `card.js.ts`).
 *   2. Every other specifier, dotted or not (`./card`, `./card.view`,
 *      `./card.css`): `<path><ext>` for each of FILE_EXTENSIONS in their order;
 *      the FIRST existing one (the check's own fixed order, not a bundler's).
 * A package specifier is read through `exports` (resolvePackageSpecifier).
 * Folders and `index` files are null. `packages`: the workspace packages
 * (workspacePackages), read from `repoRoot` when not given.
 */
export function resolveSpecifier(fromRel, spec, repoRoot, packages) {
  return resolveModule(fromRel, spec, repoRoot, packages)?.file ?? null;
}

/** The FILE a specifier names and the form it was read in (`file` or `package`), or null. */
function resolveModule(fromRel, spec, repoRoot, packages) {
  if (UNREAD_SPEC_RE.test(spec)) return null;
  let joined;
  if (spec.startsWith("./") || spec.startsWith("../")) joined = posix.join(posix.dirname(fromRel), spec);
  else if (spec.startsWith("@/")) joined = `src/${spec.slice(2)}`;
  else {
    const file = resolvePackageSpecifier(spec, repoRoot, packages ?? workspacePackages(repoRoot));
    return file ? { file, form: "package" } : null;
  }
  const path = posix.normalize(joined);
  if (path === ".." || path.startsWith("../") || (spec.startsWith("@/") && !path.startsWith("src/"))) return null;
  // Case 1: an explicit extension of the list names exactly that file.
  if (FILE_EXTENSIONS.includes(posix.extname(path))) return isFile(join(repoRoot, path)) ? { file: path, form: "file" } : null;
  // Case 2: every other specifier. The first existing `<path><ext>` in the order of the list.
  const file = FILE_EXTENSIONS.map((e) => `${path}${e}`).find((c) => isFile(join(repoRoot, c)));
  return file ? { file, form: "file" } : null;
}

/**
 * The workspace packages: `name` -> { dir, exports } of each
 * `packages/*\/package.json`. A name that two of them carry is left out (it
 * names no one package). A `package.json` that does not parse is a scanner
 * error.
 */
export function workspacePackages(repoRoot) {
  const out = new Map();
  const twice = new Set();
  let dirs;
  try {
    dirs = readdirSync(join(repoRoot, "packages"), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (!d.isDirectory() || PRUNED_DIRS.has(d.name)) continue;
    const rel = `packages/${d.name}/package.json`;
    if (!isFile(join(repoRoot, rel))) continue;
    let doc;
    try {
      doc = JSON.parse(readFileSync(join(repoRoot, rel), "utf8"));
    } catch (err) {
      throw new ScannerError(`${rel} cannot be read (${err?.message ?? err})`);
    }
    if (!isPlainObject(doc) || typeof doc.name !== "string") continue;
    if (out.has(doc.name)) twice.add(doc.name);
    out.set(doc.name, { dir: `packages/${d.name}`, exports: doc.exports });
  }
  for (const n of twice) out.delete(n);
  return out;
}

/** `<name>` (also `@scope/name`) and the rest of a package specifier. */
const PACKAGE_SPEC_RE = /^((?:@[A-Za-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*)((?:\/[^/]+)*)$/;

/**
 * The repo-relative FILE a package specifier names through the package's
 * `exports`, or null. Read: a string `exports` for the package name itself;
 * an object whose keys all start with `.`, by the exact key (`.` or
 * `./<subpath>`, never a `*` key), whose value is a string `./…`. The value
 * names exactly that path inside the package folder, a file of one of
 * FILE_EXTENSIONS; nothing is appended. Every other form is null.
 */
function resolvePackageSpecifier(spec, repoRoot, packages) {
  const m = PACKAGE_SPEC_RE.exec(spec);
  if (!m) return null;
  const pkg = packages.get(m[1]);
  if (!pkg) return null;
  const rest = m[2];
  if (rest.split("/").some((s) => s === "." || s === "..")) return null;
  const key = rest ? `.${rest}` : ".";
  const exp = pkg.exports;
  let target = null;
  if (typeof exp === "string") target = key === "." ? exp : null;
  else if (isPlainObject(exp) && Object.keys(exp).length > 0 && Object.keys(exp).every((k) => k.startsWith("."))) {
    target = !key.includes("*") && Object.prototype.hasOwnProperty.call(exp, key) ? exp[key] : null;
  }
  if (typeof target !== "string" || !target.startsWith("./") || /[*?#]/.test(target)) return null;
  const path = posix.normalize(posix.join(pkg.dir, target));
  if (!path.startsWith(`${pkg.dir}/`) || !FILE_EXTENSIONS.includes(posix.extname(path))) return null;
  return isFile(join(repoRoot, path)) ? path : null;
}

function isFile(abs) {
  try {
    return statSync(abs).isFile();
  } catch {
    return false; // missing, or a path through a file (ENOTDIR): no candidate
  }
}

const hasModifier = (node, kind) => Boolean(ts.canHaveModifiers?.(node) && ts.getModifiers(node)?.some((m) => m.kind === kind));

/**
 * The top-level declarations the rule reads, each declared exactly once in
 * the file (`once`): a function declaration, a class declaration, or
 * `const C = ` an arrow function or a function expression; name -> { name,
 * node, exported }. `exported`: the declaration carries `export`, not `default`.
 */
function topLevelDeclarations(sf, once) {
  const decls = new Map();
  const add = (name, node, st) => {
    if (once(name)) decls.set(name, { name, node, exported: hasModifier(st, ts.SyntaxKind.ExportKeyword) && !hasModifier(st, ts.SyntaxKind.DefaultKeyword) });
  };
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) add(st.name.text, st, st);
    else if (ts.isVariableStatement(st) && st.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) add(d.name.text, d, st);
      }
    }
  }
  return decls;
}

/** Is `id` the tag of an intrinsic JSX element (`<div>`: a lower-case tag names no component)? */
function isIntrinsicTag(id) {
  const p = id.parent;
  return (ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p) || ts.isJsxClosingElement(p)) && p.tagName === id && /^[a-z]/.test(id.text);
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

function bindingNames(name, out = []) {
  if (ts.isIdentifier(name)) out.push(name.text);
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) if (ts.isBindingElement(el)) bindingNames(el.name, out);
  }
  return out;
}

/**
 * THE FILE-WIDE RULE: how often the file declares each value name, anywhere
 * (no scope analysis): a variable (also of a `for` statement or a catch
 * clause), a parameter, a destructured binding, a function, a class, an enum,
 * a namespace, the name of a function or class expression, an import. Names
 * in a type position and type-only imports do not count.
 */
function declarationCounts(sf) {
  const counts = new Map();
  const add = (names) => {
    for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  };
  const visit = (node) => {
    if (isTypePosition(node) || (ts.isImportClause(node) && node.isTypeOnly) || (ts.isImportSpecifier(node) && node.isTypeOnly)) return;
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) add(bindingNames(node.name));
    else if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node) ||
        ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isImportClause(node) ||
        ts.isNamespaceImport(node) || ts.isImportSpecifier(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      add([node.name.text]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return counts;
}

/** The plain named imports of a file (`import { N } from "…"`, no rename, not type-only), each with its specifier. */
function plainImports(sf) {
  const out = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || st.importClause.isTypeOnly || !ts.isStringLiteralLike(st.moduleSpecifier)) continue;
    const bindings = st.importClause.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const el of bindings.elements) if (!el.isTypeOnly && !el.propertyName) out.push({ name: el.name.text, spec: st.moduleSpecifier.text });
  }
  return out;
}

/**
 * The components of one source text the rule `mounts` reads: the names of the
 * top-level declarations that carry `export` and whose own code resolves
 * through the plain registry import, directly or through another top-level
 * declaration of the same file, sorted. Each name involved is declared exactly
 * once in the file (the file-wide rule); otherwise it is not read.
 */
export function derivedComponents(rel, text) {
  if (!text.includes(REGISTRY_EXPORT)) return [];
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel));
  const counts = declarationCounts(sf);
  const once = (name) => counts.get(name) === 1;
  if (!once(REGISTRY_EXPORT) || !plainImports(sf).some((i) => i.name === REGISTRY_EXPORT)) return [];
  const decls = topLevelDeclarations(sf, once);
  const byNode = new Map([...decls.values()].map((d) => [d.node, d]));
  const ownerOf = (node) => {
    for (let p = node.parent; p; p = p.parent) if (byNode.has(p)) return byNode.get(p);
    return null;
  };
  const resolving = new Set();
  const uses = new Map([...decls.keys()].map((k) => [k, new Set()]));
  const visit = (node) => {
    const callee = ts.isCallExpression(node) ? node.expression : null;
    if (
      callee &&
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === RESOLVE_METHOD &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === REGISTRY_EXPORT
    ) {
      const owner = ownerOf(node);
      if (owner) resolving.add(owner.name);
    } else {
      // A same-file helper is used in two forms only: a call by its plain name (`h(…)`, `h?.(…)`)
      // and a JSX element with its plain name (`<H …>`). Every other reference is no use.
      const jsxTag = (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && !isIntrinsicTag(node.tagName) ? node.tagName : null;
      const name = callee && ts.isIdentifier(callee) ? callee : jsxTag && ts.isIdentifier(jsxTag) ? jsxTag : null;
      if (name && decls.has(name.text)) {
        const owner = ownerOf(node);
        if (owner && owner.name !== name.text) uses.get(owner.name).add(name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, used] of uses) {
      if (resolving.has(name) || ![...used].some((u) => resolving.has(u))) continue;
      resolving.add(name);
      grew = true;
    }
  }
  return [...resolving].filter((name) => decls.get(name).exported).sort();
}

/**
 * The module a named re-export of `name` in the scanned file `rel` points to:
 * the specifier of its one `export { name } from "<spec>"` (not renamed, not
 * type-only), or null (no such statement, the name exported more than once, a
 * file the scan does not read). Cached per file in `ctx.reExports`.
 */
function reExportOf(rel, name, ctx) {
  if (!ctx.reExports.has(rel)) {
    const text = ctx.texts.get(rel);
    const specs = new Map(); // exported name -> specifier, or null when the name is exported more than once
    if (text !== undefined) {
      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel));
      const note = (exported, spec) => specs.set(exported, specs.has(exported) ? null : spec);
      for (const st of sf.statements) {
        if (ts.isExportDeclaration(st)) {
          if (!st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
          const from = st.moduleSpecifier && ts.isStringLiteralLike(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
          for (const el of st.exportClause.elements) {
            const plain = from !== null && !st.isTypeOnly && !el.isTypeOnly && !el.propertyName;
            note(el.name.text, plain ? from : null);
          }
        } else if (hasModifier(st, ts.SyntaxKind.ExportKeyword) && !hasModifier(st, ts.SyntaxKind.DefaultKeyword)) {
          const names = ts.isVariableStatement(st) ? st.declarationList.declarations.flatMap((d) => bindingNames(d.name)) : st.name && ts.isIdentifier(st.name) ? [st.name.text] : [];
          for (const n of names) note(n, null);
        }
      }
    }
    ctx.reExports.set(rel, specs);
  }
  return ctx.reExports.get(rel).get(name) ?? null;
}

/**
 * The derived component `name` that the specifier `spec` of `fromRel` reaches:
 * `{ file, forms }`, the declaring file and the forms read on the way
 * (`file` or `package` per module, `re-export` when a re-export was followed),
 * or null.
 */
function componentAt(fromRel, spec, name, ctx, seen = new Set()) {
  const hit = resolveModule(fromRel, spec, ctx.repoRoot, ctx.packages);
  if (!hit) return null;
  if (ctx.components.get(hit.file)?.has(name)) return { file: hit.file, forms: [hit.form] };
  if (seen.has(hit.file)) return null;
  seen.add(hit.file);
  const next = reExportOf(hit.file, name, ctx);
  const further = next === null ? null : componentAt(hit.file, next, name, ctx, seen);
  return further && { file: further.file, forms: [...new Set([hit.form, ...further.forms, "re-export"])] };
}

/** The sides of an alias's initializer that may be the value: the whole, or each side of `??`, `||` and `?:`. */
function aliasSides(init) {
  const e = unwrap(init);
  if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) return [e.left, e.right];
  if (ts.isConditionalExpression(e)) return [e.whenTrue, e.whenFalse];
  return [e];
}

/**
 * The mounts of one parsed file, in source order: `[{ node, component, forms }]`,
 * `node` being the opening JSX element. `ctx`: { repoRoot, packages,
 * components (declaring file -> Set of names), texts, reExports }.
 */
function mountNodesOf(rel, sf, ctx) {
  // The names this file imports plainly from the declaring file, and declares nowhere else (the file-wide rule).
  const counts = declarationCounts(sf);
  const mounted = new Map(); // local name -> { component, forms }
  for (const { name, spec } of plainImports(sf)) {
    if (counts.get(name) !== 1) continue;
    const hit = componentAt(rel, spec, name, ctx);
    if (hit && hit.file !== rel) mounted.set(name, { component: name, forms: hit.forms });
  }
  if (!mounted.size) return [];
  // The same-file const aliases of such an import (and of such an alias), each name declared once.
  const consts = [];
  const collect = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.parent) &&
      node.parent.flags & ts.NodeFlags.Const &&
      counts.get(node.name.text) === 1
    ) {
      consts.push(node);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of consts) {
      if (mounted.has(d.name.text)) continue;
      const side = aliasSides(d.initializer).map(unwrap).find((s) => s && ts.isIdentifier(s) && mounted.has(s.text));
      if (!side) continue;
      const via = mounted.get(side.text);
      mounted.set(d.name.text, { component: via.component, forms: [...new Set([...via.forms, "alias"])] });
      grew = true;
    }
  }
  const found = [];
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName;
      if (ts.isIdentifier(tag) && mounted.has(tag.text) && !isIntrinsicTag(tag)) {
        found.push({ node, ...mounted.get(tag.text) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The mounts of one parsed file as items: `[{ item, node, forms }]`, `item` being `<scope>:<component>#<n>`, in source order. */
function mountItemsOf(rel, sf, ctx) {
  const seen = new Map();
  return mountNodesOf(rel, sf, ctx).map(({ node, component, forms }) => {
    const key = `${scopeOf(node)}:${component}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return { item: `${key}#${n}`, node, forms: MOUNT_FORMS.filter((f) => forms.includes(f)) };
  });
}

// --- The floor (the rule `floor`, cinatra#5943) ----------------------------
//
// Every mount of the surface renderer hands it core's Continue as its floor.
// The mounts are read in the forms of the rule `mounts`; nothing is recorded.

/** The surface renderer's export, its floor property, and the anchor core's Continue control carries (chat-hitl-anchor-contract.json). */
export const SURFACE_RENDERER_EXPORT = "A2UiSurfaceRenderer";
export const FLOOR_PROPERTY = "floor";
export const CONTINUE_ANCHOR = "submit-hitl-screen";

const attributeOf = (element, name) => element.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText() === name);
const attributeValue = (attr) => (attr?.initializer && ts.isJsxExpression(attr.initializer) ? unwrap(attr.initializer.expression) : attr?.initializer);

/**
 * The function a top-level component runs to draw itself: the function, or a
 * class's `render` (an instance method, or an instance property whose value is
 * an arrow function or a function expression).
 */
function drawingFunction(node) {
  if (ts.isVariableDeclaration(node)) return node.initializer;
  if (ts.isFunctionLike(node)) return node;
  const render = node.members?.find((m) => (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) && ts.isIdentifier(m.name) && m.name.text === "render" && !hasModifier(m, ts.SyntaxKind.StaticKeyword));
  if (!render || ts.isMethodDeclaration(render)) return render ?? null;
  const value = render.initializer && unwrap(render.initializer);
  return value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? value : null;
}

/**
 * The names an assignment of the file writes: the target of `=` and of every
 * compound assignment, of `++` and `--`, of a destructuring assignment and of a
 * `for (… in/of …)` without a declaration. A floor or a component bound to
 * such a name is not read: its value when it is drawn may not be its
 * declaration.
 */
function assignedNames(sf) {
  const names = new Set();
  const target = (node) => {
    const n = unwrap(node) ?? node;
    if (ts.isIdentifier(n)) names.add(n.text);
    else if (ts.isArrayLiteralExpression(n)) n.elements.forEach(target);
    else if (ts.isSpreadElement(n) || ts.isSpreadAssignment(n)) target(n.expression);
    else if (ts.isShorthandPropertyAssignment(n)) names.add(n.name.text);
    else if (ts.isPropertyAssignment(n)) target(n.initializer);
    else if (ts.isObjectLiteralExpression(n)) n.properties.forEach(target);
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) target(n.left);
  };
  const visit = (n) => {
    const op = ts.isBinaryExpression(n) ? n.operatorToken.kind : null;
    if (op !== null && op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) target(n.left);
    else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) target(n.operand);
    else if ((ts.isForInStatement(n) || ts.isForOfStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) target(n.initializer);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return names;
}

/**
 * Names of a file's top-level components that always draw core's Continue: on
 * every path, the JSX element with the anchor, or a same-file component that
 * always draws it.
 */
function continueComponents(sf, counts) {
  const assigned = assignedNames(sf);
  const decls = [...topLevelDeclarations(sf, (name) => counts.get(name) === 1 && !assigned.has(name))];
  const drawing = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, { node }] of decls) {
      if (drawing.has(name) || !functionAlwaysDraws(drawingFunction(node), { names: drawing, anchored: true, counts })) continue;
      drawing.add(name);
      grew = true;
    }
  }
  return drawing;
}

/** The initializer of the const `name` of this identifier's file, when the file declares the name exactly once; else null. */
function constInitializer(id, counts) {
  if (counts.get(id.text) !== 1) return null;
  let found = null;
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === id.text && n.initializer && n.parent.flags & ts.NodeFlags.Const) found = n.initializer;
    if (!found) ts.forEachChild(n, visit);
  };
  visit(id.getSourceFile());
  return found;
}

/**
 * Does the expression draw core's Continue whichever branch runs? Read: a JSX
 * element or fragment and its children, parentheses, `?:`, and a const the file
 * declares once. What counts: a component of `names` and, with `anchored`
 * (inside a component), the element with the anchor itself.
 */
function alwaysDraws(expr, what) {
  const e = expr && unwrap(expr);
  if (!e) return false;
  if (ts.isConditionalExpression(e)) return alwaysDraws(e.whenTrue, what) && alwaysDraws(e.whenFalse, what);
  if (ts.isJsxExpression(e)) return alwaysDraws(e.expression, what);
  if (ts.isIdentifier(e)) {
    const init = constInitializer(e, what.counts);
    return Boolean(init) && !ts.isIdentifier(unwrap(init)) && alwaysDraws(init, what);
  }
  const opening = ts.isJsxElement(e) ? e.openingElement : ts.isJsxSelfClosingElement(e) ? e : null;
  if (opening && ts.isIdentifier(opening.tagName) && what.names.has(opening.tagName.text)) return true;
  const anchor = opening && what.anchored ? attributeValue(attributeOf(opening, "data-action")) : null;
  if (anchor && ts.isStringLiteralLike(anchor) && anchor.text === CONTINUE_ANCHOR) return true;
  return (ts.isJsxElement(e) || ts.isJsxFragment(e)) && e.children.some((c) => alwaysDraws(c, what));
}

/**
 * Does control never run past the statement? A `return` or `throw`, a block
 * that holds such a statement, both arms of an `if`, a `switch` with a
 * `default` and no `break` out of it whose last clause leaves (each clause
 * runs on into the next, so every path reaches the last clause unless it
 * left before), a `try`.
 */
function leaves(st) {
  if (ts.isReturnStatement(st) || ts.isThrowStatement(st)) return true;
  if (ts.isBlock(st)) return st.statements.some(leaves);
  if (ts.isIfStatement(st)) return Boolean(st.elseStatement) && leaves(st.thenStatement) && leaves(st.elseStatement);
  if (ts.isSwitchStatement(st)) {
    const { clauses } = st.caseBlock;
    // A `break` of this switch runs on past it, and so does a labelled `break` from inside a nested loop or switch.
    const breaks = (n, nested) =>
      (ts.isBreakStatement(n) && (!nested || Boolean(n.label))) ||
      (!ts.isFunctionLike(n) && Boolean(ts.forEachChild(n, (c) => breaks(c, nested || ts.isSwitchStatement(n) || ts.isIterationStatement(n, false)))));
    const last = clauses[clauses.length - 1];
    return !clauses.some((c) => c.statements.some((s) => breaks(s, false))) && clauses.some(ts.isDefaultClause) && Boolean(last?.statements.some(leaves));
  }
  if (ts.isTryStatement(st)) return Boolean(st.finallyBlock && leaves(st.finallyBlock)) || (leaves(st.tryBlock) && (!st.catchClause || leaves(st.catchClause.block)));
  return false;
}

/** Does the function draw core's Continue on every path: every return does, and no path runs off its end? */
function functionAlwaysDraws(fn, what) {
  if (!fn?.body || fn.asteriskToken || hasModifier(fn, ts.SyntaxKind.AsyncKeyword)) return false;
  if (!ts.isBlock(fn.body)) return alwaysDraws(fn.body, what);
  const returns = [];
  const visit = (n) => {
    if (ts.isReturnStatement(n)) returns.push(n.expression);
    else if (!ts.isFunctionLike(n)) ts.forEachChild(n, visit);
  };
  visit(fn.body);
  return returns.length > 0 && leaves(fn.body) && returns.every((r) => alwaysDraws(r, what));
}

/**
 * The function an expression is: written in place, the first argument of a
 * call written in place (`useCallback(fn, deps)`), or a name the file declares
 * exactly once as one of these or as a function declaration. Else null.
 */
function functionOf(expr, sf, counts) {
  const e = expr && unwrap(expr);
  if (!e) return null;
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e;
  if (ts.isCallExpression(e)) {
    const first = e.arguments[0] && unwrap(e.arguments[0]);
    return first && (ts.isArrowFunction(first) || ts.isFunctionExpression(first)) ? first : null;
  }
  if (!ts.isIdentifier(e) || counts.get(e.text) !== 1) return null;
  let found = null;
  const visit = (n) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === e.text && n.body) found = n;
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === e.text && n.initializer && !ts.isIdentifier(unwrap(n.initializer))) {
      found = functionOf(n.initializer, sf, counts);
    }
    if (!found) ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** Why a mount of the surface renderer breaks the rule `floor`, or null. `continues`: the local names that draw core's Continue. */
function floorProblem(element, sf, counts, continues) {
  // A spread may carry or override `floor` and `disabled`: the floor of such a mount cannot be read.
  if (element.attributes.properties.some(ts.isJsxSpreadAttribute)) {
    return `a spread on the mount: its ${FLOOR_PROPERTY} cannot be read (write ${FLOOR_PROPERTY} and disabled directly on the mount, with no spread)`;
  }
  const attr = attributeOf(element, FLOOR_PROPERTY);
  if (!attr) return `no ${FLOOR_PROPERTY}: the surface would draw its own send control`;
  const value = attributeValue(attr);
  if (value && ts.isIdentifier(value) && assignedNames(sf).has(value.text)) {
    return `its ${FLOOR_PROPERTY} ${value.text} is assigned again in the file: a binding assigned after its declaration is no ${FLOOR_PROPERTY} (declare it const)`;
  }
  const fn = functionOf(value, sf, counts);
  if (!fn) return `its ${FLOOR_PROPERTY} is no function this check can read (write it in place, or name one this file declares once)`;
  // A surface that is always disabled is a read-only replay: nothing is sent, so it needs no Continue.
  const disabled = attributeOf(element, "disabled");
  if (disabled && (!disabled.initializer || attributeValue(disabled)?.kind === ts.SyntaxKind.TrueKeyword)) return null;
  return functionAlwaysDraws(fn, { names: continues, counts }) ? null : `its ${FLOOR_PROPERTY} does not always draw core's Continue (the control with data-action="${CONTINUE_ANCHOR}")`;
}

/** The mounts of the surface renderer and those that break the rule `floor`: `{ mounts, findings }`, lines `<file>: <item>[: <why>]`. */
function scanFloors(files, texts, shared) {
  const parsed = new Map();
  const parse = (rel) => {
    if (!parsed.has(rel)) {
      const sf = ts.createSourceFile(rel, texts.get(rel), ts.ScriptTarget.Latest, true, scriptKind(rel));
      parsed.set(rel, { sf, counts: declarationCounts(sf) });
    }
    return parsed.get(rel);
  };
  const renderers = new Map();
  const controls = new Map();
  for (const rel of files) {
    if (texts.get(rel).includes(SURFACE_RENDERER_EXPORT)) {
      const { sf, counts } = parse(rel);
      if (topLevelDeclarations(sf, (n) => counts.get(n) === 1).get(SURFACE_RENDERER_EXPORT)?.exported) renderers.set(rel, new Set([SURFACE_RENDERER_EXPORT]));
    }
    if (texts.get(rel).includes(CONTINUE_ANCHOR)) {
      const { sf, counts } = parse(rel);
      controls.set(rel, continueComponents(sf, counts));
    }
  }
  const mounts = [];
  const findings = [];
  for (const rel of files) {
    if (!renderers.size || !texts.get(rel).includes(SURFACE_RENDERER_EXPORT)) continue;
    const { sf, counts } = parse(rel);
    const found = mountItemsOf(rel, sf, { ...shared, components: renderers });
    if (!found.length) continue;
    const continues = new Set(controls.get(rel));
    for (const { name, spec } of plainImports(sf)) {
      if (counts.get(name) === 1 && componentAt(rel, spec, name, { ...shared, components: controls })) continues.add(name);
    }
    for (const { item, node } of found) {
      mounts.push(`${rel}: ${item}`);
      const why = floorProblem(node, sf, counts, continues);
      if (why) findings.push(`${rel}: ${item}: ${why}`);
    }
  }
  return { mounts, findings };
}

/**
 * The live items of the rules: `{ items, mounts, mountForms, floors, fileCount }`,
 * `items` and `mounts` each `{ <file>: { issue, count, items } }`,
 * `mountForms` `{ <file>: { <mount item>: [forms] } }`, and `floors`
 * `{ mounts, findings }` (scanFloors). Throws ScannerError.
 */
export function scanRunStepRegistry(repoRoot) {
  const packages = workspacePackages(repoRoot);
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
  const components = new Map();
  for (const rel of files) {
    const found = itemsOfSource(rel, texts.get(rel));
    if (!found.length) continue;
    items[rel] = { issue: ISSUE, count: found.length, items: found };
    const derived = derivedComponents(rel, texts.get(rel));
    if (derived.length) components.set(rel, new Set(derived));
  }
  // A file is parsed for mounts when its text spells the name of a derived component: every form read imports it by that name.
  const known = [...new Set([...components.values()].flatMap((names) => [...names]))];
  const mounts = Object.create(null);
  const mountForms = Object.create(null);
  const ctx = { repoRoot, packages, components, texts, reExports: new Map() };
  for (const rel of files) {
    if (!known.some((name) => texts.get(rel).includes(name))) continue;
    const found = mountItemsOf(rel, ts.createSourceFile(rel, texts.get(rel), ts.ScriptTarget.Latest, true, scriptKind(rel)), ctx);
    if (!found.length) continue;
    mounts[rel] = { issue: MOUNTS_ISSUE, count: found.length, items: found.map((f) => f.item) };
    mountForms[rel] = Object.fromEntries(found.map((f) => [f.item, f.forms]));
  }
  return { items, mounts, mountForms, floors: scanFloors(files, texts, ctx), fileCount: files.length };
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

/**
 * Parse the list's `mountForms`: the forms its mounts were read in. The list
 * of the tree must name exactly MOUNT_FORMS (otherwise it is malformed); a
 * base's copy (`{ optional: true }`) without it was read in BASE_FORMS.
 */
export function parseMountForms(text, { optional = false } = {}) {
  const doc = JSON.parse(text);
  if (isPlainObject(doc) && !Object.prototype.hasOwnProperty.call(doc, "mountForms") && optional) return [...BASE_FORMS];
  const forms = isPlainObject(doc) ? doc.mountForms : undefined;
  if (!Array.isArray(forms) || forms.some((f) => typeof f !== "string") || new Set(forms).size !== forms.length) {
    throw new Error("the list carries no mountForms list");
  }
  if (!optional && (forms.length !== MOUNT_FORMS.length || !MOUNT_FORMS.every((f) => forms.includes(f)))) {
    throw new Error(`the list's mountForms are not the forms the check reads (${MOUNT_FORMS.join(", ")})`);
  }
  return [...forms];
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
  return compareItems(base, head, renames).grown.map(growthLine);
}

const growthLine = (g) =>
  g.from === null
    ? `${g.file}: ${g.item} (the base does not hold it)`
    : `${g.file}: ${g.item} (the file's count grows from ${g.was}${g.from === g.file ? "" : ` in ${g.from}`} to ${g.now})`;

/**
 * The growth of the head's mounts against the base's, split by form:
 * `{ grown, seeded }`. A mount the head adds that the tree's scan reads in a
 * form the base's list does not name (`baseForms`) is `seeded`, the seed of
 * that form; every other added mount is `grown`. `headForms`: the scan's
 * `{ <file>: { <item>: [forms] } }`; a mount it does not hold is `grown`.
 */
export function mountGrowth(base, head, renames = new Map(), baseForms = BASE_FORMS, headForms = {}) {
  const grown = [];
  const seeded = [];
  for (const g of compareItems(base, head, renames).grown) {
    const forms = headForms[g.file]?.[g.item];
    const fresh = Array.isArray(forms) ? forms.filter((f) => !baseForms.includes(f)) : [];
    if (fresh.length) seeded.push(`${g.file}: ${g.item} (read in the form ${fresh.join(", ")})`);
    else grown.push(growthLine(g));
  }
  return { grown, seeded };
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

/** The list file's text, with both rules and the forms of the mounts. An entry keeps the issue the list names for it. */
export function listDocument(items, previous = {}, mounts = {}, previousMounts = {}) {
  return `${JSON.stringify(
    {
      note: NOTE,
      items: sortedEntries(items, previous, ISSUE),
      mountForms: MOUNT_FORMS,
      mounts: sortedEntries(mounts, previousMounts, MOUNTS_ISSUE),
    },
    null,
    2,
  )}\n`;
}

/** A line of the rule `mounts`, told apart from a line of the rule `items`. */
const MOUNT_TAG = "[mounts] ";
const FLOOR_TAG = "[floor] ";
const tagMounts = (lines) => lines.map((l) => `${MOUNT_TAG}${l}`);

/**
 * The committed list against the base (lib/floor-base-guard.mjs). The base's
 * copy is read with the renames git reads from that base (or from the merge
 * base the guard settles on) to the working tree; growth is a count that grows
 * per file or per renamed pair, or a file with no origin at the base, in either
 * rule. A base whose list has no `mounts` (from before the rule) holds no
 * judgment for that rule: this change introduces it, and its mounts are the seed.
 * A mount the list adds that the tree's scan (`headMountForms`) reads in a form
 * the base's list does not name is the seed of that form (mountGrowth).
 */
export function checkListAgainstBase({ repoRoot = REPO_ROOT, env = process.env, headList, headMounts = {}, headMountForms = {} }) {
  let seeded = [];
  const result = compareFloorWithBase({
    gate: GATE,
    envVar: LIST_BASE_VAR,
    floorPath: LIST_REL,
    headFloor: { list: headList, mounts: headMounts },
    parse: (text, at) => ({
      list: parseList(text),
      mounts: parseMounts(text, { optional: true }),
      forms: parseMountForms(text, { optional: true }),
      renames: renamedFiles(at?.repoRoot ?? repoRoot, at?.ref),
    }),
    grown: (base, head) => {
      const mounts = base.mounts === null ? { grown: [], seeded: [] } : mountGrowth(base.mounts, head.mounts, base.renames, base.forms, headMountForms);
      seeded = mounts.seeded;
      return [...listGrowth(base.list, head.list, base.renames), ...tagMounts(mounts.grown)];
    },
    repoRoot,
    env,
  });
  if (result.ok && seeded.length && result.baseFloor?.mounts) {
    return {
      ...result,
      lines: [
        ...result.lines,
        `[${GATE}] floor base guard: mounts read in a form the list on "${result.ref}" does not name (${MOUNT_FORMS.filter((f) => !result.baseFloor.forms.includes(f)).join(", ")}) — this change introduces the form, and these mounts are its seed:`,
        ...seeded.map((s) => `  ${MOUNT_TAG}${s}`),
      ],
    };
  }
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

/** The check of the test of record. Throws on a scanner error or an unreadable list. Returns `{ fresh, rekeyed, stale, guard, floors }`. */
export function checkRecord({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const text = readFileSync(join(repoRoot, LIST_REL), "utf8");
  const list = parseList(text);
  const mounts = parseMounts(text);
  parseMountForms(text);
  const scan = scanRunStepRegistry(repoRoot);
  const { fresh, rekeyed, stale } = diffBoth(scan, list, mounts, renamedFiles(repoRoot, lastListCommit(repoRoot)));
  const guard = checkListAgainstBase({ repoRoot, env, headList: list, headMounts: mounts, headMountForms: scan.mountForms });
  return { fresh, rekeyed, stale, guard, floors: scan.floors };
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
      parseMountForms(text);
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
    `${mountTotal} mount(s) of a component that resolves through the registry in ${Object.keys(scan.mounts).length} file(s); ` +
    `${scan.floors.mounts.length} mount(s) of the surface renderer, ${scan.floors.findings.length} without core's Continue floor`;
  if (argv.includes("--report")) {
    out.log(`[${GATE}] ${summary}.`);
    for (const [tag, entries] of [["", scan.items], [MOUNT_TAG, scan.mounts]]) {
      for (const k of Object.keys(entries).sort()) {
        out.log(`  ${tag}${k}: ${entries[k].count}`);
        for (const i of entries[k].items) out.log(`    ${i}${tag ? ` (${(scan.mountForms[k]?.[i] ?? []).join(", ")})` : ""}`);
      }
    }
    for (const f of scan.floors.mounts) out.log(`  ${FLOOR_TAG}${f}`);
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
  if (!reportFloorGuard(checkListAgainstBase({ repoRoot, env, headList: list, headMounts: mounts, headMountForms: scan.mountForms }), out)) failed = true;
  if (failed) {
    out.error(`[${GATE}] Fix: draw the step through the surface renderer (A2UiSurfaceRenderer) from the step's declared surface, not through fieldRendererRegistry.resolve.`);
  }
  if (scan.floors.findings.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — mounts of the surface renderer without core's Continue as their floor (cinatra#5943; no list records these):`);
    for (const f of scan.floors.findings) out.error(`  ${FLOOR_TAG}${f}`);
    out.error(`[${GATE}] Fix: draw the step through the shared mount of the step card's module, or hand the renderer a \`${FLOOR_PROPERTY}\` that draws core's Continue control.`);
  }
  if (failed) return 1;
  out.log(`[${GATE}] OK — ${summary}; no new item.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
