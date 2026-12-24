#!/usr/bin/env node
// The `dark:` utility inventory (cinatra#4727, epic #4725).
//
// WHY. Mode is a second token set plus hand-written `dark:` utilities across
// src/** and packages/**. A `dark:` utility that only repeats a token's dark
// value is a second palette kept by hand; the follow-up pull requests of #4727
// replace those with the token, one package at a time, and keep `dark:` only
// where a rule is truly mode-specific. This inventory is the number they
// shrink, and the baseline is the ratchet that stops it from growing again.
//
// COUNTING METHOD (the number in a pull request body is this and nothing else):
//   - files: every tracked or untracked-but-not-ignored `.tsx` under `src/`
//     and `packages/` (`git ls-files --cached --others --exclude-standard`),
//     minus tests: any path with a `__tests__/` segment or a `.test.tsx` name,
//     and minus the component files that are the registry files of the stock
//     style (state `same` in the stock baseline, cinatra#5902);
//   - comments are removed first: `/* ... */` blocks (JSX `{/* */}` included)
//     and `//` line comments that are not part of a URL (`://`) and are not
//     inside a string, so a mention in prose never counts;
//   - one occurrence is one `dark:` variant prefix: the text `dark:` that is
//     not part of a longer word (`github-dark:` is not one; `md:dark:` is) and
//     is followed by a utility character (`dark: "x"`, an object key, is not).
//     A stacked variant counts once per `dark:` it carries.
//
// BASELINE: scripts/design/baselines/dark-utilities.json holds the per-file
// counts and the total. It may only SHRINK: `--check` fails when any file (or
// the total) counts MORE than the baseline, and also fails when it counts LESS,
// with the instruction to run `--write`, so the committed number is always the
// true one and a cleanup pull request shows its shrink in the diff.
//
// Usage:
//   node scripts/design/inventory-dark-utilities.mjs            print the inventory
//   node scripts/design/inventory-dark-utilities.mjs --write    write the baseline
//   node scripts/design/inventory-dark-utilities.mjs --check    compare with the baseline
//
// Exit codes: 0 pass, 1 the baseline differs, 2 internal error.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export const BASELINE_REL = "scripts/design/baselines/dark-utilities.json";

/** The source roots the inventory walks. */
export const SCAN_ROOTS = Object.freeze(["src", "packages"]);

/** A path the inventory never counts: tests and fixtures. */
export function isExcludedFromInventory(rel) {
  return /(^|\/)__tests__\//.test(rel) || /\.test\.tsx$/.test(rel);
}

/**
 * Comments out, strings kept. A small tokenizer walks the text once: it skips
 * string literals (so a `//` inside one survives), drops `/* ... *\/` blocks and
 * drops a `//` comment to the end of its line. Template literals are kept whole
 * because a class list may live in one.
 */
export function stripComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2);
      i = end === -1 ? n : end;
      continue;
    }
    // A quote opens a string literal unless it follows a letter: an apostrophe
    // in JSX prose (`don't`) is not a string, and treating it as one would
    // swallow the utilities that follow it.
    const prev = i > 0 ? source[i - 1] : "";
    if ((ch === '"' || ch === "'" || ch === "`") && !/[A-Za-z]/.test(prev)) {
      const quote = ch;
      let j = i + 1;
      while (j < n && source[j] !== quote) {
        if (source[j] === "\\") j += 1;
        else if (quote === "`" && source[j] === "$" && source[j + 1] === "{") {
          // A template expression: copy it through to its closing brace at
          // depth 0, with the comments inside it removed.
          let depth = 0;
          while (j < n) {
            if (source[j] === '"' || source[j] === "'") {
              // A nested string: a `//` inside it (a URL) is not a comment.
              const inner = source[j];
              j += 1;
              while (j < n && source[j] !== inner) j += source[j] === "\\" ? 2 : 1;
              j += 1;
              continue;
            }
            if (source[j] === "/" && source[j + 1] === "*") {
              const end = source.indexOf("*/", j + 2);
              out += source.slice(i, j);
              j = end === -1 ? n : end + 2;
              i = j;
              continue;
            }
            if (source[j] === "/" && source[j + 1] === "/") {
              const end = source.indexOf("\n", j + 2);
              out += source.slice(i, j);
              j = end === -1 ? n : end;
              i = j;
              continue;
            }
            if (source[j] === "{") depth += 1;
            else if (source[j] === "}") {
              depth -= 1;
              if (depth === 0) break;
            }
            j += 1;
          }
        }
        j += 1;
      }
      out += source.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** One match per `dark:` variant prefix (see the counting method above). */
export const DARK_VARIANT_RE = /(?<![\w-])dark:(?=[\w[\-!(])/g;

/** The `dark:` variant occurrences in one file's source text. */
export function countDarkUtilities(source) {
  return stripComments(source).match(DARK_VARIANT_RE)?.length ?? 0;
}

/** The production `.tsx` files under the scan roots, repo-relative, sorted. */
export function listProductionTsx(repoRoot = ROOT) {
  const globs = SCAN_ROOTS.map((root) => `${root}/**/*.tsx`);
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...globs],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return out
    .split("\0")
    .filter((p) => p.length > 0)
    .filter((p) => !p.includes("/node_modules/"))
    .filter((p) => !isExcludedFromInventory(p))
    .sort();
}

export const STOCK_BASELINE_REL = "scripts/design/baselines/stock-components.json";
/** The second directory of stock component files (`check-stock-components`, COPY_DIR_REL). */
export const STOCK_COPY_DIR_REL = "packages/sdk-ui/src/ui";

/**
 * The component files that are the registry files of the stock style
 * (cinatra#5902): `check-stock-components` holds them equal to the registry.
 * Their `dark:` utilities are the text of the registry, not a choice of this
 * repository, so the inventory does not count them. The package
 * `@cinatra-ai/sdk-ui` holds its own files of some of these components, and
 * the same check holds them equal to the registry. `baseline` is the parsed
 * stock baseline.
 */
export function stockComponentFiles(baseline) {
  return new Set(
    Object.entries(baseline?.components ?? {})
      .filter(([, entry]) => entry?.state === "same")
      .flatMap(([name]) => [`src/components/ui/${name}.tsx`, `${STOCK_COPY_DIR_REL}/${name}.tsx`]),
  );
}

function readStockBaseline(repoRoot) {
  try {
    return JSON.parse(readFileSync(join(repoRoot, STOCK_BASELINE_REL), "utf8"));
  } catch {
    return null;
  }
}

/**
 * The inventory: `{ total, files }`, files with a count of zero left out, and
 * the stock component files left out.
 */
export function inventory(repoRoot = ROOT) {
  const files = {};
  let total = 0;
  const stock = stockComponentFiles(readStockBaseline(repoRoot));
  for (const rel of listProductionTsx(repoRoot)) {
    if (stock.has(rel)) continue;
    const count = countDarkUtilities(readFileSync(join(repoRoot, rel), "utf8"));
    if (count === 0) continue;
    files[rel] = count;
    total += count;
  }
  return { total, files };
}

/** The baseline document as written. */
export function baselineDocument(inv) {
  return {
    _doc:
      "The dark: utility inventory (cinatra#4727): one entry per production .tsx under src/ and packages/ " +
      "(tests excluded, comments stripped) with its count of dark: variant prefixes, and the total. " +
      "Shrink-only: `node scripts/design/inventory-dark-utilities.mjs --check` fails when a count grows " +
      "and when the file is stale; `--write` refreshes it. The counting method is in the script header.",
    total: inv.total,
    files: inv.files,
  };
}

/**
 * The findings of a comparison: a file or the total that GREW, and a file or
 * the total that SHRANK without the baseline following. Empty means equal.
 */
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
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const check = args.includes("--check");
  let inv;
  try {
    inv = inventory(ROOT);
  } catch (err) {
    console.error("[inventory-dark-utilities] FAIL — internal error:", err?.message ?? err);
    process.exit(2);
  }
  const path = join(ROOT, BASELINE_REL);
  if (write) {
    writeFileSync(path, `${JSON.stringify(baselineDocument(inv), null, 2)}\n`);
    console.log(`[inventory-dark-utilities] wrote ${BASELINE_REL}: ${inv.total} dark: utilities in ${Object.keys(inv.files).length} files`);
    process.exit(0);
  }
  if (check) {
    let baseline;
    try {
      baseline = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      console.error(`[inventory-dark-utilities] FAIL — cannot read ${BASELINE_REL}:`, err?.message ?? err);
      process.exit(2);
    }
    const findings = compareWithBaseline(inv, baseline);
    if (findings.length === 0) {
      console.log(`[inventory-dark-utilities] PASS — ${inv.total} dark: utilities in ${Object.keys(inv.files).length} files, equal to the baseline`);
      process.exit(0);
    }
    const grew = findings.filter((f) => f.kind === "grew");
    const shrank = findings.filter((f) => f.kind === "shrank");
    console.error(`[inventory-dark-utilities] FAIL — ${findings.length} finding(s)`);
    for (const f of grew) console.error(`  GREW   ${f.file}: ${f.was} -> ${f.now} (the inventory may only shrink; use a token)`);
    for (const f of shrank) console.error(`  SHRANK ${f.file}: ${f.was} -> ${f.now} (run \`node scripts/design/inventory-dark-utilities.mjs --write\` and commit the baseline)`);
    process.exit(1);
  }
  console.log(JSON.stringify(baselineDocument(inv), null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
