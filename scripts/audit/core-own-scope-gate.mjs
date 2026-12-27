/**
 * Own package scope check (cinatra#7871, part of cinatra#5056).
 *
 * THE RULE. Core treats a package the same whoever made it. So core's product
 * code does not write core's own package scope on its own, and no open name in
 * it. It reads what is written, not what is done with it.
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

/** The one test. A fixed text that is core's own package scope, or that ends in it with an open name behind it. */
const OWN_SCOPE = /^@?cinatra-ai$|@cinatra-ai\/$/;

const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const NOT_PRODUCT_FILE = /\.(?:test|spec|stories)\.[a-z]+$|\.d\.[cm]?ts$/;
const SKIPPED_DIRS = new Set(["node_modules", ".next", "dist", "__tests__", "__fixtures__", "__mocks__", "__stubs__"]);
const SKIPPED_PATHS = new Set(["src/lib/generated", "src/app/design-fixtures"]);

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

/**
 * The fixed texts of a regular expression. Each way through the pattern is read
 * from left to right; the plain characters that follow each other are one text,
 * and an open part (a class, `.`, an anchor, the end) closes it. So a group is
 * read with what stands before and behind it. A look ahead or behind takes no
 * characters: what follows a look ahead goes on from the text before it. A text
 * is kept to its last 12 characters: what the test needs, and it bounds the work.
 */
export function fixedTextsOf(pattern) {
  let texts = new Set();
  let at = 0;
  const close = (open) => {
    for (const text of open) texts.add(text);
    return new Set([""]);
  };
  const alternatives = (before) => {
    const after = new Set();
    let open = before;
    while (at < pattern.length && pattern[at] !== ")") {
      if (pattern[at] === "|") {
        at += 1;
        for (const text of open) after.add(text);
        open = before;
      } else open = part(open);
    }
    for (const text of open) after.add(text);
    return after;
  };
  /** A look ahead: read on its own, and as going on from the text before it. The text before it alone is not closed by it. */
  const lookAhead = (before) => {
    const all = texts;
    const from = at;
    texts = new Set();
    close(alternatives(before));
    for (const text of texts) if (!before.has(text)) all.add(text);
    texts = all;
    at = from;
    close(alternatives(new Set([""])));
  };
  const one = (before) => {
    const char = pattern[at++];
    const plain = (text) => new Set([...before].map((fixed) => (fixed + text).slice(-12)));
    if (char === "(") {
      const head = /^\?(?:<?[=!]|<[^>]*>|[a-z-]*:)/.exec(pattern.slice(at))?.[0] ?? "";
      at += head.length;
      let after;
      if (/^\?[=!]$/.test(head)) {
        lookAhead(before);
        after = before;
      } else if (/^\?<[=!]$/.test(head)) {
        // A look behind: what follows it goes on from the text in it, too.
        after = new Set([...before, ...alternatives(new Set([""]))]);
      } else after = alternatives(before);
      at += 1;
      return after;
    }
    if (char === "[") {
      const body = /^(?:\\.|[^\]\\])*/.exec(pattern.slice(at))[0];
      at += body.length + 1;
      const single = /^\\?([^\w\\^]|(?<!\\)\w)$/.exec(body);
      return single ? plain(single[1]) : close(before);
    }
    if (char === "\\") {
      const next = pattern[at++];
      if (!/\w/.test(next)) return plain(next);
      at += /^(?:\{[^}]*\}|<[^>]*>)?/.exec(pattern.slice(at))[0].length;
      return close(before);
    }
    return /[.^$]/.test(char) ? close(before) : plain(char);
  };
  const part = (before) => {
    const after = one(before);
    const times = /^(?:[*+?]|\{(\d+)(?:,\d*)?\})\??/.exec(pattern.slice(at));
    if (!times) return after;
    at += times[0].length;
    const canBeAbsent = /^[*?]/.test(times[0]) || Number(times[1]) === 0;
    return canBeAbsent ? new Set([...before, ...after]) : after;
  };
  close(alternatives(new Set([""])));
  return [...texts];
}

/** The written pieces of one file that are core's own scope or an open name in it: their code, one entry per piece. */
export function scanSource(rel, text) {
  const source = sourceOf(rel, text);
  const places = [];
  const visit = (node) => {
    let fixed = [];
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) fixed = [node.text];
    else if (ts.isRegularExpressionLiteral(node)) fixed = fixedTextsOf(node.text.slice(1, node.text.lastIndexOf("/")));
    if (fixed.some((one) => OWN_SCOPE.test(one))) places.push(node.getText(source));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return places;
}

/** Every place of the tree, as `file: code` -> count. */
export function scanTree(repoRoot = REPO_ROOT) {
  const found = {};
  for (const rel of coreFiles(repoRoot)) {
    const text = readFileSync(join(repoRoot, rel), "utf8");
    if (!text.includes("cinatra-ai")) continue;
    for (const code of scanSource(rel, text)) found[`${rel}: ${code}`] = (found[`${rel}: ${code}`] ?? 0) + 1;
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
    out.error(`[${GATE}] FAIL: core writes its own package scope, or an open name in it, in a new place (recorded -> found):`);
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
