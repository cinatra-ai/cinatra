#!/usr/bin/env node
// CSS-variable snapshot: emits / diffs a JSON record of every token the
// application exports: the `:root` declarations and the four pack blocks
// (retro as `.cinatra` / `.dark`, neutral light and dark) of
// packages/design/src/tokens.css and the `@theme inline` mapping of
// packages/design/src/theme.css, the one token source since cinatra#4726, with
// the status tint of each mode (tokens.css) and the values of the retro pack
// rule (packages/design/src/retro.css)
// (src/app/globals.css imports both and declares no token of its own; the
// check-token-source gate holds that). Used to detect token drift and to gate
// dark-mode regressions.
// Usage:
//   node scripts/design/snapshot-tokens.mjs               # print snapshot to stdout
//   node scripts/design/snapshot-tokens.mjs --write       # write baseline file
//   node scripts/design/snapshot-tokens.mjs --check       # exit 1 on drift vs baseline

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SOURCES = [
  "packages/design/src/tokens.css",
  "packages/design/src/theme.css",
  "packages/design/src/retro.css",
];
const BASELINE = join(
  ROOT,
  "scripts/design/baselines/tokens-snapshot.json",
);

const args = new Set(process.argv.slice(2));
const WRITE = args.has("--write");
const CHECK = args.has("--check");

const css = (
  await Promise.all(SOURCES.map((rel) => readFile(join(ROOT, rel), "utf8")))
).join("\n");

// Extract every token declaration keyed by selector for the four scopes a
// token lives in: :root, .cinatra, .dark, and @theme inline.
//
// Comments are stripped FIRST, over the whole text, and the rules are then
// walked by brace depth. The earlier reading cut a block at the first `}` it
// met, and a comment such as `text-page-title-{sm,md,lg}` inside the `:root`
// block ended the block there: 52 of the 82 root tokens and 43 of the 112
// theme registrations were never snapshotted (cinatra#4726).
// The neutral pack's two blocks (cinatra#4728) are keyed by the selector each
// block lists first; the retro blocks keep `.cinatra` and `.dark` in their
// selector lists, so their keys are unchanged.
// The status tint blocks and the retro pack rule hold values that no pack
// block carries: `packValues` (src/lib/theme/theme-pack-values.ts) reads them.
const SCOPES = [
  ":root",
  ".cinatra",
  ".dark",
  ':root[data-theme="neutral"]:not([data-mode="dark"])',
  ':root[data-theme="neutral"][data-mode="dark"]',
  ":where(:root)",
  ":where(.dark)",
  '[data-theme="retro"]',
  "@theme inline",
];

// The rules of a `@layer` block count as top-level rules: the retro pack rule
// sits in `@layer base`.
function topLevelRules(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];
  let depth = 0;
  let selectorStart = 0;
  let bodyStart = 0;
  for (let i = 0; i < stripped.length; i += 1) {
    const c = stripped[i];
    if (c === "{") {
      if (depth === 0) bodyStart = i + 1;
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        const selector = stripped.slice(selectorStart, bodyStart - 1).trim().replace(/\s+/g, " ");
        const body = stripped.slice(bodyStart, i);
        if (selector.startsWith("@layer")) rules.push(...topLevelRules(body));
        else rules.push({ selector, body });
        selectorStart = i + 1;
      }
    } else if (c === ";" && depth === 0) {
      selectorStart = i + 1;
    }
  }
  return rules;
}

function extractRules(css) {
  const rules = {};
  for (const rule of topLevelRules(css)) {
    // A rule may group its selectors (`.dark, .dark *`); it counts for a scope
    // when any grouped part is exactly that scope. A nested block inside the
    // body carries no top-level token.
    const parts = rule.selector.split(",").map((part) => part.trim());
    for (const key of SCOPES) {
      if (!parts.includes(key)) continue;
      const tokens = (rules[key] ??= {});
      const flat = rule.body.replace(/\{[^{}]*\}/g, "");
      for (const part of flat.split(";")) {
        const declMatch = /^\s*(--[A-Za-z0-9-]+)\s*:\s*([\s\S]+)$/.exec(part);
        if (declMatch) tokens[declMatch[1]] = declMatch[2].replace(/\s+/g, " ").trim();
      }
    }
  }
  return rules;
}

const snapshot = {
  generatedAt: new Date().toISOString(),
  source: SOURCES,
  rules: extractRules(css),
};

if (WRITE) {
  await mkdir(dirname(BASELINE), { recursive: true });
  await writeFile(BASELINE, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  console.log(`[snapshot-tokens] wrote ${BASELINE}`);
  process.exit(0);
}

if (CHECK) {
  let baseline;
  try {
    baseline = JSON.parse(await readFile(BASELINE, "utf8"));
  } catch (e) {
    console.error(`[snapshot-tokens] baseline missing at ${BASELINE}; run --write first`);
    process.exit(2);
  }
  const drift = diffRules(baseline.rules, snapshot.rules);
  if (drift.length === 0) {
    console.log("[snapshot-tokens] OK — no token drift vs baseline");
    process.exit(0);
  }
  console.error(`[snapshot-tokens] DRIFT — ${drift.length} token change(s):`);
  for (const d of drift) console.error(`  ${d}`);
  console.error("");
  console.error("If this is intentional, run: node scripts/design/snapshot-tokens.mjs --write");
  process.exit(1);
}

process.stdout.write(JSON.stringify(snapshot, null, 2) + "\n");

function diffRules(a, b) {
  const out = [];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    const av = a[k] ?? {};
    const bv = b[k] ?? {};
    const tokens = new Set([...Object.keys(av), ...Object.keys(bv)]);
    for (const t of tokens) {
      if (av[t] !== bv[t]) {
        if (av[t] === undefined) {
          out.push(`+ ${k} ${t} = ${bv[t]}`);
        } else if (bv[t] === undefined) {
          out.push(`- ${k} ${t} = ${av[t]}`);
        } else {
          out.push(`~ ${k} ${t} : ${av[t]} → ${bv[t]}`);
        }
      }
    }
  }
  return out.sort();
}
