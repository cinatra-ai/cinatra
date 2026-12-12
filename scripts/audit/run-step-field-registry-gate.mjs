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
// STATED LIMITS (not read here; see the documentation):
//   - A registry call reached through a wrapper or a helper in another file:
//     the call is recorded where it is written (for example inside
//     `SchemaFieldRenderer` or `GroupedSetupFormRenderer`), and a screen that
//     mounts such a wrapper or calls such a helper gets no item of its own.
//     Next stage: record the mounts of a component whose own code resolves
//     through the registry.
//   - Drawing a step without the registry and without the surface renderer
//     (mounting the schema-only floor renderer directly): next stage.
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
import { dirname, join, relative, resolve } from "node:path";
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
const GATE = "run-step-field-registry";
const NOTE =
  "Run step field registry gate (cinatra#5851): per file, each call that resolves an input the agent asks for through " +
  "the field renderer registry instead of the surface renderer, recorded as <scope>#<n>; a list that may only shrink. " +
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

/** The live items: `{ items: { <file>: { issue, count, items } }, fileCount }`. Throws ScannerError. */
export function scanRunStepRegistry(repoRoot) {
  const files = listScanFiles(repoRoot);
  const items = Object.create(null);
  for (const rel of files) {
    let text;
    try {
      text = readFileSync(join(repoRoot, rel), "utf8");
    } catch (err) {
      throw new ScannerError(`${rel} cannot be read (${err?.message ?? err})`);
    }
    const found = itemsOfSource(rel, text);
    if (found.length) items[rel] = { issue: ISSUE, count: found.length, items: found };
  }
  return { items, fileCount: files.length };
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Parse the list text: `{ <file>: { issue, count, items } }`. Throws on a malformed list. */
export function parseList(text) {
  const doc = JSON.parse(text);
  if (!isPlainObject(doc) || !isPlainObject(doc.items)) throw new Error("the list carries no items object");
  const out = Object.create(null);
  for (const [k, v] of Object.entries(doc.items)) {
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

/** The list file's text. An entry keeps the issue the list names for it. */
export function listDocument(items, previous = {}) {
  const sorted = Object.fromEntries(
    Object.keys(items)
      .sort()
      .map((k) => [k, { issue: previous[k]?.issue ?? items[k].issue ?? ISSUE, count: items[k].items.length, items: [...items[k].items].sort() }]),
  );
  return `${JSON.stringify({ note: NOTE, items: sorted }, null, 2)}\n`;
}

/**
 * The committed list against the base (lib/floor-base-guard.mjs). The base's
 * copy is read with the renames git reads from that base (or from the merge
 * base the guard settles on) to the working tree; growth is a count that grows
 * per file or per renamed pair, or a file with no origin at the base.
 */
export function checkListAgainstBase({ repoRoot = REPO_ROOT, env = process.env, headList }) {
  const result = compareFloorWithBase({
    gate: GATE,
    envVar: LIST_BASE_VAR,
    floorPath: LIST_REL,
    headFloor: headList,
    parse: (text, at) => ({ list: parseList(text), renames: renamedFiles(at?.repoRoot ?? repoRoot, at?.ref) }),
    grown: (base, head) => listGrowth(base.list, head, base.renames),
    repoRoot,
    env,
  });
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

/** The check of the test of record. Throws on a scanner error or an unreadable list. Returns `{ fresh, rekeyed, stale, guard }`. */
export function checkRecord({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  const { items } = scanRunStepRegistry(repoRoot);
  const { fresh, rekeyed, stale } = diffWithList(items, list, renamedFiles(repoRoot, lastListCommit(repoRoot)));
  const guard = checkListAgainstBase({ repoRoot, env, headList: list });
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
  try {
    scan = scanRunStepRegistry(repoRoot);
    if (!existsSync(listPath)) throw new ScannerError(`${LIST_REL} is missing`);
    try {
      list = parseList(readFileSync(listPath, "utf8"));
    } catch (err) {
      throw new ScannerError(`${LIST_REL} is not a readable list (${err?.message ?? err})`);
    }
  } catch (err) {
    out.error(`[${GATE}] SCANNER ERROR — ${err instanceof ScannerError ? err.message : err?.stack ?? err}`);
    return 2;
  }
  const total = Object.values(scan.items).reduce((n, e) => n + e.count, 0);
  const summary = `${total} registry resolution(s) in ${Object.keys(scan.items).length} file(s) over ${scan.fileCount} file(s) read`;
  if (argv.includes("--report")) {
    out.log(`[${GATE}] ${summary}.`);
    for (const k of Object.keys(scan.items).sort()) {
      out.log(`  ${k}: ${scan.items[k].count}`);
      for (const i of scan.items[k].items) out.log(`    ${i}`);
    }
    return 0;
  }
  const renames = renamedFiles(repoRoot, lastListCommit(repoRoot));
  const { fresh, rekeyed, stale } = diffWithList(scan.items, list, renames);
  if (argv.includes("--write-baseline")) {
    if (fresh.length) {
      out.error(`[${GATE}] REFUSING --write-baseline — the list only shrinks (a file's count may not grow, and a file the list does not hold may not join it):`);
      for (const f of fresh) out.error(`  + ${f}`);
      return 1;
    }
    // A moved file keeps the issue its old path names.
    const previous = { ...list };
    for (const [k, o] of compareItems(list, scan.items, renames).origin) if (o !== null && !holds(previous, k)) previous[k] = list[o];
    writeFileSync(listPath, listDocument(scan.items, previous));
    out.log(`[${GATE}] wrote ${relative(repoRoot, listPath)}: ${summary}.`);
    return 0;
  }
  let failed = false;
  if (fresh.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — registry resolutions the list does not hold (a screen draws an input the agent asks for through the field renderer registry):`);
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
  if (!reportFloorGuard(checkListAgainstBase({ repoRoot, env, headList: list }), out)) failed = true;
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
