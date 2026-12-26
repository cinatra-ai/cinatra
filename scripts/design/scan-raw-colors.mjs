#!/usr/bin/env node
// The raw-colour inventory (cinatra#5614, epic cinatra#4725).
//
// WHY. A pack is a set of token values; the application reads tokens only. A
// colour written into a component, a stylesheet or a package is a second
// palette kept by hand: it renders the same under every pack and no theme can
// reach it. This inventory counts those sites, and the committed baseline is
// the ratchet that stops the number from growing while cinatra#5613 shrinks it.
//
// COUNTING METHOD (the number in a pull request body is this and nothing else):
//   - files: every tracked or untracked-but-not-ignored source file under
//     `src/`, `packages/` and `extensions/` with one of the extensions in
//     SOURCE_EXTENSIONS, minus tests, fixtures, screenshots, stories and
//     declaration files (isExcludedFromInventory), minus the allowlist
//     (scripts/design/allowlist-raw-colors.json: a path with its reason);
//   - comments are removed first (the tokenizer of the `dark:` inventory), so a
//     colour in prose never counts;
//   - one finding is one literal: a hex colour (`#rgb`, `#rgba`, `#rrggbb`,
//     `#rrggbbaa`; in a script a three- or four-digit match that is all
//     digits is an issue number, not a colour; in a stylesheet it is a
//     colour), a colour function (`rgb()`, `rgba()`, `hsl()`, `hsla()`,
//     `oklch()`, `oklab()`, `color()`, `color-mix()`, matched to its balanced
//     closing parenthesis, across lines) whose arguments name no token (a
//     `color-mix(in srgb, var(--accent) 12%, transparent)` derives from a
//     token and does not count; a hex inside it still counts as a hex), or a
//     Tailwind utility on the raw palette (`bg-slate-100`, `text-white`,
//     `border-red-500/40`; in a stylesheet an escaped selector such as
//     `.dc\:bg-black\/50` reads as the utility it names, `bg-black/50`);
//   - a literal listed under `values` in the allowlist (white, black,
//     transparent, currentColor and the like) does not count anywhere.
//
// BASELINE: scripts/design/baselines/raw-colors.json holds the per-file counts
// and the total. It may only SHRINK: `--check` fails when any file (or the
// total) counts MORE than the baseline, and also fails when it counts LESS,
// with the instruction to run `--write`, so the committed number is always the
// true one and a cleanup pull request shows its shrink in the diff. The root
// unit suite runs the comparison against the working tree
// (scripts/design/__tests__/raw-colors-inventory.test.mjs), so the required
// `build` check carries it.
//
// Usage:
//   node scripts/design/scan-raw-colors.mjs            print the inventory
//   node scripts/design/scan-raw-colors.mjs --list     print every finding
//   node scripts/design/scan-raw-colors.mjs --json     the findings as JSON
//   node scripts/design/scan-raw-colors.mjs --write    write the baseline after a
//                                                      cleanup; refuses growth
//                                                      unless --allow-growth
//   node scripts/design/scan-raw-colors.mjs --check    compare with the baseline
//
// Exit codes: 0 pass, 1 the baseline differs, 2 internal error.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { stripComments } from "./inventory-dark-utilities.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export const BASELINE_REL = "scripts/design/baselines/raw-colors.json";
export const ALLOWLIST_REL = "scripts/design/allowlist-raw-colors.json";

/** The source roots the inventory walks. */
export const SCAN_ROOTS = Object.freeze(["src", "packages", "extensions"]);

/** The file kinds that can carry a colour literal. */
export const SOURCE_EXTENSIONS = Object.freeze([".ts", ".tsx", ".js", ".jsx", ".css", ".scss"]);

/** A path the inventory never counts: tests, fixtures, stories, declarations. */
export function isExcludedFromInventory(rel) {
  return (
    /(^|\/)(__tests__|__fixtures__|__mocks__|__screenshots__)\//.test(rel) ||
    /\.(test|spec|stories)\.[cm]?[jt]sx?$/.test(rel) ||
    /\.d\.ts$/.test(rel)
  );
}

/** A hex colour: 3, 4, 6 or 8 hex digits after `#`, not inside a word or an entity. */
export const HEX_RE = /(?<![\w&#-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;

/** The start of a colour function; the arguments run to the balanced `)`. */
export const COLOR_FN_START_RE = /(?<![\w-])(?:rgba?|hsla?|oklch|oklab|color|color-mix)\s*\(/g;

/** Every colour function in the text with its complete, balanced argument list. */
export function findColorFunctions(text) {
  const out = [];
  for (const m of text.matchAll(COLOR_FN_START_RE)) {
    let depth = 0;
    let j = m.index;
    for (; j < text.length; j += 1) {
      if (text[j] === "(") depth += 1;
      else if (text[j] === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (j >= text.length) continue;
    out.push({ index: m.index, literal: text.slice(m.index, j + 1) });
  }
  return out;
}

/** The 1-based line of a character index. */
export function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text[i] === "\n") line += 1;
  return line;
}

/** A Tailwind utility on the raw palette instead of a semantic token. */
export const TAILWIND_PALETTE_RE = new RegExp(
  String.raw`(?<![\w-])(?:bg|text|border|ring|fill|stroke|from|to|via|caret|decoration|outline|placeholder|shadow|accent|divide)-(?:white|black|gray|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-\d{2,3})?(?:\\?\/\d{1,3}(?:\\?\.\d+)?)?(?![\w-])`,
  "g",
);

/**
 * In a script, a three- or four-digit all-digit hex match is an issue number in
 * prose or a test name (`see #4150`). In a stylesheet every hex is a colour.
 */
function isIssueNumber(literal, isStylesheet) {
  return !isStylesheet && /^#\d{3,4}$/.test(literal);
}

/** Does the path name a stylesheet? */
export function isStylesheetPath(rel) {
  return /\.s?css$/.test(rel);
}

/** The allowlist as written: `{ files: [{ path, reason }], values: [string] }`. */
export function readAllowlist(repoRoot = ROOT) {
  const doc = JSON.parse(readFileSync(join(repoRoot, ALLOWLIST_REL), "utf8"));
  const files = (doc.files ?? []).map((entry) =>
    typeof entry === "string" ? { path: entry, reason: "" } : entry,
  );
  return { files, values: new Set(doc.values ?? []) };
}

/** Does the glob (`*` one segment, `**` any depth) name the path? */
export function matchGlob(pattern, rel) {
  if (!pattern.includes("*")) return pattern === rel;
  const re = new RegExp(
    "^" +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*\//g, "::DSTAR_SLASH::")
        .replace(/\*\*/g, "::DSTAR::")
        .replace(/\*/g, "[^/]*")
        .replace(/::DSTAR_SLASH::/g, "(?:.*/)?")
        .replace(/::DSTAR::/g, ".*") +
      "$",
  );
  return re.test(rel);
}

export function isAllowlistedFile(rel, allowlist) {
  return allowlist.files.some((entry) => matchGlob(entry.path, rel));
}

/**
 * Every raw-colour literal in one file's source text, comments removed.
 * `options.stylesheet` tells the issue-number rule off (a `.css`/`.scss` file).
 */
export function findRawColors(source, allowlist, options = {}) {
  const text = stripComments(source);
  const findings = [];
  const lines = text.split(/\r?\n/);
  let offset = 0;
  // A stylesheet selector escapes the slash and the dot of a utility
  // (`.dc\:bg-black\/50`, `.bg-black\/50\.5`): unescape them so the literal
  // reads as the complete utility it names, opacity included, and the
  // allowlist can match it (Codex round, cinatra#5613 item 3).
  const unescape = (literal) => (options.stylesheet === true ? literal.replace(/\\([/.])/g, "$1") : literal);
  const collect = (lineNo, line, re, kind) => {
    for (const m of line.matchAll(re)) {
      const literal = unescape(m[0]);
      if (allowlist.values.has(literal)) continue;
      if (kind === "hex" && isIssueNumber(literal, options.stylesheet === true)) continue;
      findings.push({ index: offset + m.index, line: lineNo, kind, literal });
    }
  };
  for (let i = 0; i < lines.length; i += 1) {
    collect(i + 1, lines[i], HEX_RE, "hex");
    collect(i + 1, lines[i], TAILWIND_PALETTE_RE, "tailwind-palette");
    offset += lines[i].length + 1;
  }
  // A colour function may span lines and nest: match it balanced on the whole text.
  for (const fn of findColorFunctions(text)) {
    if (fn.literal.includes("var(")) continue;
    if (allowlist.values.has(fn.literal)) continue;
    findings.push({ index: fn.index, line: lineOf(text, fn.index), kind: "color-fn", literal: fn.literal });
  }
  return findings.sort((a, b) => a.index - b.index).map(({ line, kind, literal }) => ({ line, kind, literal }));
}

/** The production source files under the scan roots, repo-relative, sorted. */
export function listSourceFiles(repoRoot = ROOT, allowlist = readAllowlist(repoRoot)) {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...SCAN_ROOTS],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return out
    .split("\0")
    .filter((p) => p.length > 0)
    .filter((p) => SOURCE_EXTENSIONS.some((ext) => p.endsWith(ext)))
    .filter((p) => !p.includes("/node_modules/"))
    .filter((p) => !isExcludedFromInventory(p))
    .filter((p) => !isAllowlistedFile(p, allowlist))
    .sort();
}

/** The inventory: `{ total, files, findings }`, files with a count of zero left out. */
export function inventory(repoRoot = ROOT) {
  const allowlist = readAllowlist(repoRoot);
  const files = {};
  const findings = [];
  let total = 0;
  for (const rel of listSourceFiles(repoRoot, allowlist)) {
    const found = findRawColors(readFileSync(join(repoRoot, rel), "utf8"), allowlist, { stylesheet: isStylesheetPath(rel) });
    if (found.length === 0) continue;
    files[rel] = found.length;
    total += found.length;
    for (const f of found) findings.push({ file: rel, ...f });
  }
  return { total, files, findings };
}

/** The baseline document as written. */
export function baselineDocument(inv) {
  return {
    _doc:
      "The raw-colour inventory (cinatra#5614): one entry per production source file under src/, packages/ and " +
      "extensions/ (tests, fixtures and the allowlist excluded, comments stripped) with its count of colour " +
      "literals (hex, colour functions, raw Tailwind palette utilities), and the total. Shrink-only: " +
      "`node scripts/design/scan-raw-colors.mjs --check` fails when a count grows and when the file is stale; " +
      "`--write` refreshes it. The counting method is in the script header; the cleanup is cinatra#5613.",
    total: inv.total,
    files: inv.files,
  };
}

/** A file or the total that GREW, and one that SHRANK without the baseline following. */
export function compareWithBaseline(inv, baseline) {
  const findings = [];
  const names = new Set([...Object.keys(baseline.files ?? {}), ...Object.keys(inv.files)]);
  for (const rel of [...names].sort()) {
    const was = baseline.files?.[rel] ?? 0;
    const now = inv.files[rel] ?? 0;
    if (now > was) findings.push({ kind: "grew", file: rel, was, now });
    else if (now < was) findings.push({ kind: "shrank", file: rel, was, now });
  }
  if (inv.total > (baseline.total ?? 0)) findings.push({ kind: "grew", file: "(total)", was: baseline.total ?? 0, now: inv.total });
  else if (inv.total < (baseline.total ?? 0)) findings.push({ kind: "shrank", file: "(total)", was: baseline.total ?? 0, now: inv.total });
  return findings;
}

function main() {
  const args = new Set(process.argv.slice(2));
  let inv;
  try {
    inv = inventory(ROOT);
  } catch (err) {
    console.error("[scan-raw-colors] FAIL — internal error:", err?.message ?? err);
    process.exit(2);
  }
  if (args.has("--json")) {
    process.stdout.write(`${JSON.stringify({ total: inv.total, files: inv.files, findings: inv.findings }, null, 2)}\n`);
    return;
  }
  const path = join(ROOT, BASELINE_REL);
  if (args.has("--write")) {
    // A refresh follows a cleanup. It never records growth unless asked to
    // with --allow-growth (a reviewed allowlist or scan-rule change).
    if (!args.has("--allow-growth") && existsSync(path)) {
      const grew = compareWithBaseline(inv, JSON.parse(readFileSync(path, "utf8"))).filter((f) => f.kind === "grew");
      if (grew.length > 0) {
        for (const f of grew) console.error(`[scan-raw-colors] GREW ${f.file}: ${f.was} -> ${f.now}`);
        console.error("The inventory grew; --write refuses to record it. Remove the literal, or pass --allow-growth with the review that justifies it.");
        process.exit(1);
      }
    }
    writeFileSync(path, `${JSON.stringify(baselineDocument(inv), null, 2)}\n`);
    console.log(`[scan-raw-colors] wrote ${BASELINE_REL}: ${inv.total} raw colour literals in ${Object.keys(inv.files).length} files`);
    return;
  }
  if (args.has("--check")) {
    let baseline;
    try {
      baseline = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      console.error(`[scan-raw-colors] FAIL — cannot read ${BASELINE_REL}:`, err?.message ?? err);
      process.exit(2);
    }
    const findings = compareWithBaseline(inv, baseline);
    if (findings.length === 0) {
      console.log(`[scan-raw-colors] PASS — ${inv.total} raw colour literals in ${Object.keys(inv.files).length} files, equal to the baseline`);
      return;
    }
    for (const f of findings) {
      console.error(`[scan-raw-colors] ${f.kind.toUpperCase()} ${f.file}: ${f.was} -> ${f.now}`);
    }
    if (findings.some((f) => f.kind === "grew")) {
      console.error("A production source gained a raw colour literal. Use a semantic token (text-foreground, bg-surface, border-line) or a pack token; the inventory may only shrink (cinatra#5613).");
    }
    if (findings.some((f) => f.kind === "shrank")) {
      console.error("The inventory shrank: run `node scripts/design/scan-raw-colors.mjs --write` and commit the baseline.");
    }
    process.exit(1);
  }
  if (args.has("--list")) {
    for (const f of inv.findings) console.log(`${f.file}:${f.line}  (${f.kind})  ${f.literal}`);
  }
  console.log(`[scan-raw-colors] ${inv.total} raw colour literals in ${Object.keys(inv.files).length} files`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
