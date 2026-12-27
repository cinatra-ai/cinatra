/**
 * Own package scope check (cinatra#7871, part of cinatra#5056).
 *
 * THE RULE. Core treats a package the same whoever made it. So core's product
 * code does not decide on core's own package scope, and does not cut that scope
 * from a name.
 *
 * What the check reads, its limits and its list: core-own-scope-gate.md.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test
 * of record scripts/audit/__tests__/core-own-scope-gate.test.mjs, and on its
 * own with `node scripts/audit/core-own-scope-gate.mjs` (`--census` prints what
 * it finds).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import { appDirWalk, appEntryReading } from "./lib/app-entry-file.mjs";
import { compareFloorWithBase, raisedCounts, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "core-own-scope";
export const GATE_REL = "scripts/audit/core-own-scope-gate.mjs";
export const LIST_REL = "scripts/audit/core-own-scope-gate.recorded.json";
export const BASE_VAR = "CORE_OWN_SCOPE_BASE";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Core's own package scope standing alone: no package name follows it. */
const SCOPE_TEXT = /^@?cinatra-ai\/?$/;
/** The same inside a pattern: the scope, and no fixed name right behind it. */
const SCOPE_IN_PATTERN = /(?:^|[^\w-])cinatra-ai(?!-|\w)(?!\/[\w-])/;

const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const NOT_PRODUCT_FILE = /\.(?:test|spec|stories)\.[a-z]+$|\.d\.[cm]?ts$/;
const SKIPPED_DIRS = new Set(["node_modules", ".next", "dist", "__tests__", "__fixtures__", "__mocks__", "__stubs__"]);
const SKIPPED_PATHS = new Set(["src/lib/generated", "src/app/design-fixtures"]);

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);
/** Methods that ask a text about the scope, or cut it. */
const TEXT_METHODS = new Set(["startsWith", "endsWith", "includes", "indexOf", "lastIndexOf", "replace", "replaceAll", "split"]);
/** Methods that ask a list or a set for a scope. */
const LIST_METHODS = new Set(["includes", "indexOf", "has"]);

/** The product code files of core, repo-relative and sorted. */
export function coreFiles(repoRoot) {
  const found = [];
  const walk = (rel, entriesOnly) => {
    for (const entry of readdirSync(join(repoRoot, rel), { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIPPED_PATHS.has(path)) continue;
        const how = appDirWalk(path, SKIPPED_DIRS.has(entry.name));
        if (how !== "skip") walk(path, entriesOnly || how === "entries-only");
      } else if (entry.isFile() && CODE_FILE.test(entry.name) && !NOT_PRODUCT_FILE.test(entry.name)) {
        if (!entriesOnly || appEntryReading(path) === "read") found.push(path);
      }
    }
  };
  if (existsSync(join(repoRoot, "src"))) walk("src", false);
  const packages = join(repoRoot, "packages");
  for (const name of existsSync(packages) ? readdirSync(packages) : []) {
    if (existsSync(join(packages, name, "src"))) walk(`packages/${name}/src`, false);
  }
  return found.sort();
}

const sourceOf = (rel, text) =>
  ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, /x$/.test(rel) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(rel) ? ts.ScriptKind.JS : ts.ScriptKind.TS);

function bare(node) {
  let at = node;
  while (at && (ts.isParenthesizedExpression(at) || ts.isAsExpression(at) || ts.isSatisfiesExpression(at) || ts.isNonNullExpression(at))) at = at.expression;
  return at;
}

/** The fixed text of an expression, or undefined. `textOf` gives the text of a name. */
function fixedText(node, textOf) {
  const at = bare(node);
  if (!at) return undefined;
  if (ts.isStringLiteralLike(at)) return at.text;
  if (ts.isIdentifier(at)) return textOf(at.text);
  if (ts.isTemplateExpression(at)) {
    let text = at.head.text;
    for (const span of at.templateSpans) {
      const part = fixedText(span.expression, textOf);
      if (part === undefined) return undefined;
      text += part + span.literal.text;
    }
    return text;
  }
  if (ts.isBinaryExpression(at) && at.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = fixedText(at.left, textOf);
    const right = fixedText(at.right, textOf);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  return undefined;
}

/** The fixed text an expression starts with, up to its first open part. */
function headText(node, textOf) {
  const whole = fixedText(node, textOf);
  if (whole !== undefined) return whole;
  const at = bare(node);
  if (at && ts.isBinaryExpression(at) && at.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = fixedText(at.left, textOf);
    return left === undefined ? headText(at.left, textOf) : left + headText(at.right, textOf);
  }
  if (!at || !ts.isTemplateExpression(at)) return "";
  let text = at.head.text;
  for (const span of at.templateSpans) {
    const part = fixedText(span.expression, textOf);
    if (part === undefined) return text;
    text += part + span.literal.text;
  }
  return text;
}

/** `const` declarations of a file: name -> initializer (undefined when a name stands for more than one value). */
function constants(source) {
  const found = new Map();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const fixed = node.initializer && node.parent.flags & ts.NodeFlags.Const;
      found.set(node.name.text, fixed && !found.has(node.name.text) ? node.initializer : undefined);
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      found.set(node.name.text, undefined);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** A reader of names for one file: its own constants, else the scope constants other files export. */
function nameReader(own, exported) {
  const textOf = (name, open = new Set()) => {
    if (!own.has(name)) return exported.get(name);
    if (open.has(name)) return undefined;
    return fixedText(own.get(name), (other) => textOf(other, new Set([...open, name])));
  };
  return textOf;
}

/** Names of the constants a file exports whose value is the scope alone: name -> value. */
export function exportedScopes(rel, text) {
  const source = sourceOf(rel, text);
  const textOf = nameReader(constants(source), new Map());
  const found = new Map();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const { name } of statement.declarationList.declarations) {
      const value = ts.isIdentifier(name) ? textOf(name.text) : undefined;
      if (value !== undefined && SCOPE_TEXT.test(value)) found.set(name.text, value);
    }
  }
  return found;
}

/** The places of one file that decide on core's own scope or cut it: their code, one entry per place. */
export function scanSource(rel, text, exported = new Map()) {
  const source = sourceOf(rel, text);
  const own = constants(source);
  // `import { SCOPE as OTHER }`: the exported name counts under its local name.
  const imported = new Map(exported);
  for (const statement of source.statements) {
    const names = ts.isImportDeclaration(statement) && statement.importClause?.namedBindings;
    if (!names || !ts.isNamedImports(names)) continue;
    for (const one of names.elements) {
      const value = exported.get((one.propertyName ?? one.name).text);
      if (value === undefined) imported.delete(one.name.text);
      else imported.set(one.name.text, value);
    }
  }
  const textOf = nameReader(own, imported);
  const isScope = (node) => SCOPE_TEXT.test(fixedText(node, textOf) ?? "");
  // The scope in front of an open name: `@cinatra-ai/${slug}`.
  const startsWithScope = (node) => isScope(node) || /^@cinatra-ai\/$/.test(headText(node, textOf));
  const holdsScope = (node) => {
    let at = bare(node);
    if (at && ts.isIdentifier(at)) at = bare(own.get(at.text));
    if (at && ts.isNewExpression(at) && at.expression.getText(source) === "Set") at = bare(at.arguments?.[0]);
    return Boolean(at && ts.isArrayLiteralExpression(at) && at.elements.some(isScope));
  };

  const places = [];
  const add = (node) => places.push(node.getText(source).replace(/\s+/g, " "));
  const visit = (node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      if (SCOPE_IN_PATTERN.test(node.text.replace(/\\\//g, "/"))) add(node);
    } else if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind)) {
      if (startsWithScope(node.left) || startsWithScope(node.right)) add(node);
    } else if (ts.isCaseClause(node)) {
      if (isScope(node.expression)) places.push(`case ${node.expression.getText(source)}`);
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (TEXT_METHODS.has(method) && node.arguments[0] && isScope(node.arguments[0])) add(node);
      else if (LIST_METHODS.has(method) && holdsScope(node.expression.expression)) add(node);
    } else if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText(source) === "RegExp") {
      const pattern = node.arguments?.[0] && fixedText(node.arguments[0], textOf);
      if (pattern !== undefined && SCOPE_IN_PATTERN.test(pattern)) add(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return places;
}

/** Every place of the tree, as `file: code` -> count. */
export function scanTree(repoRoot = REPO_ROOT) {
  const texts = coreFiles(repoRoot).map((rel) => [rel, readFileSync(join(repoRoot, rel), "utf8")]);
  const exported = new Map();
  for (const [rel, text] of texts) {
    if (text.includes("cinatra-ai")) for (const [name, value] of exportedScopes(rel, text)) exported.set(name, value);
  }
  const named = [...exported.keys()];
  const found = {};
  for (const [rel, text] of texts) {
    if (!text.includes("cinatra-ai") && !named.some((name) => text.includes(name))) continue;
    for (const code of scanSource(rel, text, exported)) found[`${rel}: ${code}`] = (found[`${rel}: ${code}`] ?? 0) + 1;
  }
  return found;
}

/** The recorded list: `[{ file, code, count, reason }]` -> `file: code` -> count. Throws on a malformed list. */
export function parseList(text) {
  const list = JSON.parse(text)?.places;
  if (!Array.isArray(list)) throw new Error("it holds no list `places`");
  const found = {};
  for (const { file, code, count, reason } of list) {
    const key = `${file}: ${code}`;
    if (typeof file !== "string" || typeof code !== "string" || !Number.isInteger(count) || count < 1) throw new Error(`a malformed entry: ${key}`);
    if (typeof reason !== "string" || reason.trim() === "") throw new Error(`an entry without a reason: ${key}`);
    if (Object.hasOwn(found, key)) throw new Error(`a double entry: ${key}`);
    found[key] = count;
  }
  return found;
}

function compareWithBase(repoRoot, env, list) {
  const result = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: list, parse: parseList, grown: raisedCounts, repoRoot, env });
  if (result.status !== "unreadable" || !result.ref) return result;
  // The change that brings this check: its base holds neither the check nor the list.
  const listAtBase = readFileAtBase(repoRoot, result.ref, LIST_REL);
  if (listAtBase.ok || readFileAtBase(repoRoot, result.ref, GATE_REL).ok || /did not resolve/.test(listAtBase.reason ?? "")) return result;
  return { status: "introducing", ok: true, ref: result.ref, lines: [`[${GATE}] the base "${result.ref}" holds neither the check nor its list: this change brings both.`] };
}

/** The check. Returns the exit code: 0 clean, 1 findings, 2 a list that cannot be read. */
export function main(argv = process.argv.slice(2), { repoRoot = REPO_ROOT, env = process.env, out = console } = {}) {
  const found = scanTree(repoRoot);
  if (argv.includes("--census")) {
    for (const key of Object.keys(found).sort()) out.log(`${found[key]}  ${key}`);
    return 0;
  }
  let list;
  try {
    list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  } catch (err) {
    out.error(`[${GATE}] FAIL: ${LIST_REL} cannot be read: ${err?.message ?? err}`);
    return 2;
  }
  let ok = true;
  const fresh = raisedCounts(list, found);
  const gone = raisedCounts(found, list);
  if (fresh.length > 0) {
    ok = false;
    out.error(`[${GATE}] FAIL: core decides on its own package scope, or cuts it from a name, in a new place (recorded -> found):`);
    for (const line of fresh) out.error(`  + ${line}`);
    out.error(`[${GATE}] Treat every package alike. A name for a person comes from src/lib/artifacts/artifact-kind-label.ts or from what the package declares.`);
  }
  if (gone.length > 0) {
    ok = false;
    out.error(`[${GATE}] FAIL: a recorded place is gone; remove its entry from ${LIST_REL} (found -> recorded):`);
    for (const line of gone) out.error(`  - ${line}`);
  }
  const base = compareWithBase(repoRoot, env, list);
  for (const line of base.lines) (base.ok ? out.log : out.error)(line);
  if (!ok || !base.ok) return 1;
  out.log(`[${GATE}] OK: ${Object.values(found).reduce((sum, count) => sum + count, 0)} recorded place(s), no new one.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(main());
