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
//     `node_modules`, `.next`, `dist`. A file whose text does not contain the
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
//   - A registry call reached through a wrapper in another file: the call is
//     recorded where it is written (for example inside `SchemaFieldRenderer`
//     or `GroupedSetupFormRenderer`), and a screen that mounts such a wrapper
//     gets no item of its own. Next stage: record the mounts of a component
//     whose own code resolves through the registry.
//   - Drawing a step without the registry and without the surface renderer
//     (mounting the schema-only floor renderer directly): next stage.
//   - A deliberate disguise (`list().find(e => e.condition(…))`, a destructured
//     `resolve`, a registry handed in as a parameter) is not caught.
//
// FAIL CLOSED (exit 2): a file that cannot be read, a list that is missing or
// malformed.
//
// THE LIST (run-step-field-registry-gate.baseline.json) holds per file
// `{ issue, count, items }`. The head's items must be held by it; a recorded
// item that is gone is stale and fails until `--write-baseline` shrinks the
// list; `--write-baseline` never adds an item. RUN_STEP_FIELD_REGISTRY_BASE=<ref>
// (or the pull request's base branch) refuses a list that holds an item the
// base does not hold, with the shared floor base guard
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
const itemsOf = (map, k) => (map && Object.prototype.hasOwnProperty.call(map, k) ? map[k].items : []);
const missing = (a, b) => {
  const held = new Set(b);
  return a.filter((i) => !held.has(i)).sort();
};

/** The live items against the list: `fresh` (not held) and `stale` (gone), as `<file>: <item>` lines. */
export function diffWithList(found, list) {
  const fresh = [];
  const stale = [];
  for (const k of keysOf(found, list)) {
    for (const i of missing(itemsOf(found, k), itemsOf(list, k))) fresh.push(`${k}: ${i}`);
    for (const i of missing(itemsOf(list, k), itemsOf(found, k))) stale.push(`${k}: ${i}`);
  }
  return { fresh, stale };
}

/** The items of a head list a base list does not hold. */
export function listGrowth(base, head) {
  const lines = [];
  for (const k of keysOf(head)) for (const i of missing(itemsOf(head, k), itemsOf(base, k))) lines.push(`${k}: ${i} (the base does not hold it)`);
  return lines;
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

/** The committed list against the base (lib/floor-base-guard.mjs). */
export function checkListAgainstBase({ repoRoot = REPO_ROOT, env = process.env, headList }) {
  const result = compareFloorWithBase({ gate: GATE, envVar: LIST_BASE_VAR, floorPath: LIST_REL, headFloor: headList, parse: (text) => parseList(text), grown: listGrowth, repoRoot, env });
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

/** The check of the test of record. Throws on a scanner error or an unreadable list. Returns `{ fresh, stale, guard }`. */
export function checkRecord({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  const { items } = scanRunStepRegistry(repoRoot);
  const { fresh, stale } = diffWithList(items, list);
  const guard = checkListAgainstBase({ repoRoot, env, headList: list });
  return { fresh, stale, guard };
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
  const { fresh, stale } = diffWithList(scan.items, list);
  if (argv.includes("--write-baseline")) {
    if (fresh.length) {
      out.error(`[${GATE}] REFUSING --write-baseline — the list only shrinks:`);
      for (const f of fresh) out.error(`  + ${f}`);
      return 1;
    }
    writeFileSync(listPath, listDocument(scan.items, list));
    out.log(`[${GATE}] wrote ${relative(repoRoot, listPath)}: ${summary}.`);
    return 0;
  }
  let failed = false;
  if (fresh.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — registry resolutions the list does not hold (a screen draws an input the agent asks for through the field renderer registry):`);
    for (const f of fresh) out.error(`  + ${f}`);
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
