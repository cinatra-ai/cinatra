#!/usr/bin/env node
// Chart colours (cinatra#5614): a chart series colour is one of the tokens
// `--chart-1` to `--chart-5` (mapped to the spec accents), never a literal.
//
// The scan reads every production source file the raw-colour inventory reads
// (scripts/design/scan-raw-colors.mjs: `src/`, `packages/`, `extensions/`,
// tests and the allowlist excluded, comments stripped). In a file that imports
// recharts or draws a chart part (`<Pie`, `<Line`, `<Bar`, `<Area`, `<Cell`,
// `<Radar`, `<Scatter`) it reports a hex literal or a colour function inside
// such a tag (the whole tag, across lines) or inside a `stroke=` / `fill=`
// attribute value (spaces around `=` allowed, a string or a `{...}`
// expression). A function that names a token (`var(`) does not count; white
// and black do not count.
//
// Usage: node scripts/design/scan-chart-colors.mjs [--json]
// Exit codes: 0 no finding, 1 findings, 2 internal error. The root unit suite
// runs it against the working tree, so the required `build` check carries it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { stripComments } from "./inventory-dark-utilities.mjs";
import { HEX_RE, findColorFunctions, lineOf, listSourceFiles, readAllowlist } from "./scan-raw-colors.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export const CHART_FILE_RE = /\brecharts\b|<(?:Pie|Line|Bar|Area|Cell|Radar|Scatter)\b/;
export const CHART_TAG_RE = /<(?:Pie|Line|Bar|Area|Cell|Radar|Scatter)\b/g;
export const CHART_ATTR_RE = /(?<![\w-])(?:stroke|fill)\s*=\s*/g;
const WHITE_OR_BLACK_RE = /^#(?:fff|ffffff|000|000000)$/i;

/** The end index (exclusive) of a JSX tag that opens at `start`: its `>` outside braces and strings. */
function jsxTagEnd(text, start) {
  let depth = 0;
  let quote = null;
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else if (ch === ">" && depth === 0) return i + 1;
  }
  return text.length;
}

/** The end index (exclusive) of an attribute value that starts at `start`: a string or a balanced `{...}`. */
function attrValueEnd(text, start) {
  const open = text[start];
  if (open === '"' || open === "'") {
    const close = text.indexOf(open, start + 1);
    return close === -1 ? text.length : close + 1;
  }
  if (open === "{") {
    let depth = 0;
    for (let i = start; i < text.length; i += 1) {
      if (text[i] === "{") depth += 1;
      else if (text[i] === "}") {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
  }
  return start;
}

/** The chart colour literals in one file's source text, comments removed. */
export function findChartColors(source) {
  const text = stripComments(source);
  if (!CHART_FILE_RE.test(text)) return [];
  const segments = [];
  for (const m of text.matchAll(CHART_TAG_RE)) segments.push([m.index, jsxTagEnd(text, m.index)]);
  for (const m of text.matchAll(CHART_ATTR_RE)) {
    const start = m.index + m[0].length;
    segments.push([start, attrValueEnd(text, start)]);
  }
  const seen = new Set();
  const findings = [];
  const take = (index, literal) => {
    if (seen.has(index)) return;
    seen.add(index);
    findings.push({ line: lineOf(text, index), literal });
  };
  for (const [from, to] of segments) {
    const part = text.slice(from, to);
    for (const m of part.matchAll(HEX_RE)) {
      if (WHITE_OR_BLACK_RE.test(m[0])) continue;
      take(from + m.index, m[0]);
    }
    for (const fn of findColorFunctions(part)) {
      if (fn.literal.includes("var(")) continue;
      take(from + fn.index, fn.literal);
    }
  }
  return findings.sort((a, b) => a.line - b.line);
}

/** Every chart colour literal under the scan roots. */
export function chartColorFindings(repoRoot = ROOT) {
  const allowlist = readAllowlist(repoRoot);
  const findings = [];
  for (const rel of listSourceFiles(repoRoot, allowlist)) {
    if (!/\.[jt]sx?$/.test(rel)) continue;
    for (const f of findChartColors(readFileSync(join(repoRoot, rel), "utf8"))) {
      findings.push({ file: rel, ...f });
    }
  }
  return findings;
}

function main() {
  let findings;
  try {
    findings = chartColorFindings(ROOT);
  } catch (err) {
    console.error("[scan-chart-colors] FAIL — internal error:", err?.message ?? err);
    process.exit(2);
  }
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ findings, count: findings.length }, null, 2)}\n`);
  } else if (findings.length === 0) {
    console.log("[scan-chart-colors] PASS — no raw chart colour literal");
  } else {
    console.error(`[scan-chart-colors] FAIL — ${findings.length} raw chart colour literal(s):`);
    for (const f of findings) console.error(`  ${f.file}:${f.line}  ${f.literal}`);
    console.error("A chart series colour is one of the tokens --chart-1 to --chart-5.");
  }
  process.exitCode = findings.length > 0 ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
