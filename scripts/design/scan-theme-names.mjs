#!/usr/bin/env node
// No component tests a pack name (cinatra#5614, epic cinatra#4725).
//
// WHY. A pack is a set of token values. The root carries `data-theme` and the
// stylesheet resolves the pack; a component reads tokens and never asks which
// pack is on. A `"retro"` literal, a `data-theme` selector or one of the pack
// helpers of `src/lib/mode.ts` inside a component is a theme switch written by
// hand, and the next pack would miss it.
//
// WHERE A PACK NAME MAY LIVE (the only files that resolve, store or render it):
//   src/lib/mode.ts                              the pack ids, the cookie, the resolver
//   src/lib/theme/**                             the operator layer, the builder, the pack values
//   src/app/layout.tsx, src/app/providers.tsx    the root attributes
//   src/app/configuration/appearance/**          the appearance screen
//   src/app/api/admin/appearance/**              the appearance API
//   src/app/design-fixtures/**                   the fixtures the design suite photographs per pack
//   packages/sdk-ui/src/use-mode.ts              the mode hook that names the attribute
//
// The scan reads every production `.ts`/`.tsx` file under the scan roots of
// the raw-colour inventory (tests excluded, comments stripped; the raw-colour
// allowlist does NOT apply here) outside those files and reports a `"retro"`,
// `'retro'` or `` `retro` `` literal, the text `data-theme`, and the identifiers
// THEME_PACK_IDS, DEFAULT_THEME_PACK, THEME_PACK_COOKIE, themePackCookie,
// isShippedThemePack, resolveThemePack and THEME_PACKS. The literal `"neutral"`
// is not scanned: it is an ordinary word (a badge tone, a sentiment).
//
// THE STYLESHEETS (cinatra#5875). A stylesheet does not test the pack name in
// a selector that draws either. The retro look lives in one stylesheet,
// `packages/design/src/retro.css` (decision B): its rules name the retro pack
// on purpose. Every other `.css`/`.scss` file under the same scan roots may
// name a pack (`data-theme`) only in a TOKEN BLOCK: a rule that sets custom
// properties and nothing else (the pack blocks of the token source, the RGB
// triple of the dashboards). A rule that names a pack and sets a property
// that draws is a finding. The default pack then draws the stock result with
// no pack-named rule, and a new pack is a new token block.
//
// Usage: node scripts/design/scan-theme-names.mjs [--json]
// Exit codes: 0 no finding, 1 findings, 2 internal error. The root unit suite
// runs it against the working tree, so the required `build` check carries it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { stripComments } from "./inventory-dark-utilities.mjs";
import { listSourceFiles, matchGlob } from "./scan-raw-colors.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** The files that may name a pack. */
export const PACK_AWARE_FILES = Object.freeze([
  "src/lib/mode.ts",
  "src/lib/theme/**",
  "src/app/layout.tsx",
  "src/app/providers.tsx",
  "src/app/configuration/appearance/**",
  "src/app/api/admin/appearance/**",
  "src/app/design-fixtures/**",
  "packages/sdk-ui/src/use-mode.ts",
]);

export const THEME_NAME_RE =
  /(?<![\w-])(?:["'`]retro["'`]|data-theme|THEME_PACK_IDS|DEFAULT_THEME_PACK|THEME_PACK_COOKIE|themePackCookie|isShippedThemePack|resolveThemePack|THEME_PACKS)(?![\w-])/g;

export function isPackAware(rel) {
  return PACK_AWARE_FILES.some((pattern) => matchGlob(pattern, rel));
}

/** Every pack-name reference in one file's source text, comments removed. */
export function findThemeNames(source) {
  const findings = [];
  const lines = stripComments(source).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    for (const m of lines[i].matchAll(THEME_NAME_RE)) findings.push({ line: i + 1, literal: m[0] });
  }
  return findings;
}

/** The raw-colour allowlist does not apply: every production file is read. */
const NO_ALLOWLIST = Object.freeze({ files: [], values: new Set() });

/** Every pack-name reference outside the pack-aware files. */
export function themeNameFindings(repoRoot = ROOT) {
  const findings = [];
  for (const rel of listSourceFiles(repoRoot, NO_ALLOWLIST)) {
    if (!/\.tsx?$/.test(rel) || isPackAware(rel)) continue;
    for (const f of findThemeNames(readFileSync(join(repoRoot, rel), "utf8"))) findings.push({ file: rel, ...f });
  }
  return findings;
}

/** The one stylesheet whose rules may name the retro pack and draw. */
export const PACK_STYLESHEET = "packages/design/src/retro.css";

/** A stylesheet with its comments blanked out: the line numbers hold. */
function blankCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
}

/**
 * Every rule of a stylesheet that names a pack in its selector and sets a
 * property that draws. A rule that sets custom properties only is a token
 * block and is not a finding. A rule nested in an at-rule (`@layer`,
 * `@media`) counts like a rule at the top.
 */
export function findPackSelectors(css) {
  const text = blankCssComments(css);
  const findings = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === ";" || ch === "}") {
      start = i + 1;
    } else if (ch === "{") {
      const selector = text.slice(start, i).trim();
      start = i + 1;
      if (selector.startsWith("@") || !selector.includes("data-theme")) continue;
      // The body of this rule, without the blocks nested in it.
      let depth = 1;
      let end = i + 1;
      let body = "";
      for (; end < text.length && depth > 0; end += 1) {
        if (text[end] === "{") depth += 1;
        else if (text[end] === "}") depth -= 1;
        else if (depth === 1) body += text[end];
      }
      const names = body
        .split(";")
        .map((declaration) => declaration.split(":")[0].trim())
        .filter(Boolean);
      if (names.every((name) => name.startsWith("--"))) continue;
      const line = text.slice(0, i).split("\n").length - selector.split("\n").length + 1;
      findings.push({ line, selector: selector.replace(/\s+/g, " ") });
    }
  }
  return findings;
}

/** Every rule outside the retro stylesheet that names a pack and draws. */
export function packSelectorFindings(repoRoot = ROOT) {
  const findings = [];
  for (const rel of listSourceFiles(repoRoot, NO_ALLOWLIST)) {
    if (!/\.s?css$/.test(rel) || rel === PACK_STYLESHEET) continue;
    for (const f of findPackSelectors(readFileSync(join(repoRoot, rel), "utf8"))) findings.push({ file: rel, ...f });
  }
  return findings;
}

function main() {
  let findings;
  let rules;
  try {
    findings = themeNameFindings(ROOT);
    rules = packSelectorFindings(ROOT);
  } catch (err) {
    console.error("[scan-theme-names] FAIL — internal error:", err?.message ?? err);
    process.exit(2);
  }
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ findings, count: findings.length, rules, ruleCount: rules.length }, null, 2)}\n`);
  } else {
    if (findings.length === 0) {
      console.log("[scan-theme-names] PASS — no component names a pack");
    } else {
      console.error(`[scan-theme-names] FAIL — ${findings.length} pack-name reference(s) outside the pack-aware files:`);
      for (const f of findings) console.error(`  ${f.file}:${f.line}  ${f.literal}`);
      console.error("A component reads tokens and never tests a pack name. Resolve the pack in src/lib/mode.ts or src/lib/theme/ and pass a token.");
    }
    if (rules.length === 0) {
      console.log(`[scan-theme-names] PASS: no stylesheet outside ${PACK_STYLESHEET} names a pack in a rule that draws`);
    } else {
      console.error(`[scan-theme-names] FAIL: ${rules.length} rule(s) name a pack and draw outside ${PACK_STYLESHEET}:`);
      for (const f of rules) console.error(`  ${f.file}:${f.line}  ${f.selector}`);
      console.error(`Move the rule into ${PACK_STYLESHEET}, or read a token that the pack sets, with the stock value as the fallback.`);
    }
  }
  process.exitCode = findings.length > 0 || rules.length > 0 ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
