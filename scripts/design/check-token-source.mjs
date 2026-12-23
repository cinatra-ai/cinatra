#!/usr/bin/env node
// One token source (cinatra#4726): the application reads its design tokens
// from the design package and declares none of its own.
//
// Two checks, both against the working tree:
//
//   1. ONE OWNER. For each scope a token lives in (`:root`, `.cinatra`,
//      `.dark`, `@theme inline`) every custom property is declared in ONE file.
//      A second declaration of the same property in the same scope in another
//      file fails. The host stylesheet (src/app/globals.css) may declare no
//      token in these scopes at all: it imports the package files and keeps
//      only application rules.
//
//   2. THE DESIGN SOURCE'S tokens/ui.json. The package README carries a
//      mapping table from each ui.json token to the package token that holds
//      it, with a status: `same` (the values must be equal), `approved` (a
//      ratified difference; the values are not compared) or `none` (ui.json
//      names a value the package does not carry as a token). The table is read
//      from the README, so the approved differences are written down once. With
//      `--ui-json <path>` (or CINATRA_DESIGN_UI_JSON) the file itself is read:
//      every ui.json token needs a row, every row needs a ui.json token, and a
//      `same` row's value must match. Without the path the file is not checked,
//      because the design source is private; the table itself is still
//      checked (every named package token exists).
//
// Usage:
//   node scripts/design/check-token-source.mjs [--ui-json <path>]
//
// Exit codes: 0 pass, 1 findings, 2 internal error (a file missing, a table
// that cannot be read).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** The files that may carry a token block, in the order the app composes them. */
export const TOKEN_FILES = Object.freeze([
  "packages/design/src/tokens.css",
  "packages/design/src/theme.css",
  "src/app/globals.css",
]);

/** The one file that may declare tokens in each scope. */
export const OWNER = Object.freeze({
  ":root": "packages/design/src/tokens.css",
  ".cinatra": "packages/design/src/tokens.css",
  ".dark": "packages/design/src/tokens.css",
  // The neutral pack's blocks (cinatra#4728), keyed by their first selector.
  ':root[data-theme="neutral"]:not([data-mode="dark"])': "packages/design/src/tokens.css",
  ':root[data-theme="neutral"][data-mode="dark"]': "packages/design/src/tokens.css",
  "@theme inline": "packages/design/src/theme.css",
});

export const SCOPES = Object.freeze(Object.keys(OWNER));

export const README_REL = "packages/design/README.md";
export const MAPPING_STATUSES = Object.freeze(["same", "approved", "none"]);

// ---------------------------------------------------------------------------
// CSS, parsed as structure.

export function topLevelRules(css) {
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
        rules.push({
          selector: stripped.slice(selectorStart, bodyStart - 1).trim().replace(/\s+/g, " "),
          body: stripped.slice(bodyStart, i),
        });
        selectorStart = i + 1;
      }
    } else if (c === ";" && depth === 0) {
      selectorStart = i + 1;
    }
  }
  return rules;
}

/** `{ scope: { property: value } }` for the four scopes of one stylesheet. A
 *  rule counts for a scope when any grouped part of its selector is exactly the
 *  scope; a nested block inside the body carries no top-level token. */
export function declarationsByScope(css) {
  const out = {};
  for (const rule of topLevelRules(css)) {
    const parts = rule.selector.split(",").map((part) => part.trim());
    for (const scope of SCOPES) {
      if (!parts.includes(scope)) continue;
      const tokens = (out[scope] ??= {});
      const flat = rule.body.replace(/\{[^{}]*\}/g, "");
      for (const part of flat.split(";")) {
        const m = /^\s*(--[A-Za-z0-9-]+)\s*:\s*([\s\S]+)$/.exec(part);
        if (m) tokens[m[1]] = m[2].replace(/\s+/g, " ").trim();
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Check 1: one owner.

/** `sources` is `{ fileRel: cssText }`. Returns findings. */
export function checkOneOwner(sources) {
  const findings = [];
  const seen = {};
  for (const [fileRel, css] of Object.entries(sources)) {
    const byScope = declarationsByScope(css);
    for (const [scope, tokens] of Object.entries(byScope)) {
      for (const property of Object.keys(tokens)) {
        const key = `${scope} ${property}`;
        (seen[key] ??= []).push(fileRel);
      }
      if (OWNER[scope] !== fileRel) {
        const names = Object.keys(tokens);
        findings.push({
          check: "owner",
          file: fileRel,
          message:
            `declares ${names.length} token(s) in \`${scope}\` (${names.slice(0, 5).join(", ")}` +
            `${names.length > 5 ? ", …" : ""}); the owner of that scope is ${OWNER[scope]}`,
        });
      }
    }
  }
  for (const [key, files] of Object.entries(seen)) {
    if (files.length > 1) {
      findings.push({
        check: "duplicate",
        file: files.join(" + "),
        message: `\`${key}\` is declared in ${files.length} files; one declaration per scope`,
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Check 2: the mapping table and tokens/ui.json.

/** The rows of the first markdown table that follows a heading naming
 *  `tokens/ui.json`. Each row: `{ key, token, status, note }`. */
export function parseMappingTable(markdown) {
  const lines = markdown.split(/\r?\n/);
  const heading = lines.findIndex((l) => /^#{2,4}\s/.test(l) && l.includes("tokens/ui.json"));
  if (heading === -1) throw new Error(`${README_REL}: no heading that names tokens/ui.json`);
  const rows = [];
  let inTable = false;
  for (let i = heading + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^#{1,6}\s/.test(line)) break;
    if (!line.startsWith("|")) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 3) continue;
    if (/^-+$/.test(cells[0].replace(/\s/g, "")) || cells[0] === "ui.json") continue;
    const strip = (c) => c.replace(/^`|`$/g, "");
    rows.push({
      key: strip(cells[0]),
      token: strip(cells[1]),
      status: cells[2],
      note: cells[3] ?? "",
    });
  }
  if (rows.length === 0) throw new Error(`${README_REL}: the tokens/ui.json table has no rows`);
  return rows;
}

/** ui.json flattened to `{ "group.key": value }`, `meta` left out. */
export function flattenUiJson(ui) {
  const out = {};
  for (const [group, entries] of Object.entries(ui)) {
    if (group === "meta" || typeof entries !== "object" || entries === null) continue;
    for (const [key, value] of Object.entries(entries)) out[`${group}.${key}`] = String(value);
  }
  return out;
}

/** A token's literal in the light palette: the `.cinatra` value, else `:root`,
 *  `var()` chains followed; a `@theme inline` registration otherwise. */
export function resolveLight(pkg, token, seen = new Set()) {
  if (seen.has(token)) throw new Error(`token cycle at ${token}`);
  seen.add(token);
  const raw = pkg[".cinatra"]?.[token] ?? pkg[":root"]?.[token] ?? pkg["@theme inline"]?.[token];
  if (raw === undefined) return undefined;
  const alias = /^var\(\s*(--[A-Za-z0-9-]+)\s*\)$/.exec(raw);
  return alias ? resolveLight(pkg, alias[1], seen) : raw;
}

const norm = (v) => v.replace(/\s+/g, " ").trim().toLowerCase();

/** `pkg` is `declarationsByScope` of tokens.css merged with theme.css; `ui`
 *  is the parsed ui.json or `undefined` when the file is not available. */
export function checkMapping(rows, pkg, ui) {
  const findings = [];
  const flat = ui ? flattenUiJson(ui) : undefined;
  const seenKeys = new Set();
  for (const row of rows) {
    seenKeys.add(row.key);
    if (!MAPPING_STATUSES.includes(row.status)) {
      findings.push({ check: "mapping", file: README_REL, message: `\`${row.key}\`: unknown status "${row.status}"` });
      continue;
    }
    if (row.status === "none") continue;
    const value = resolveLight(pkg, row.token);
    if (value === undefined) {
      findings.push({ check: "mapping", file: README_REL, message: `\`${row.key}\` maps to ${row.token}, which the package does not declare` });
      continue;
    }
    if (!flat) continue;
    if (!(row.key in flat)) {
      findings.push({ check: "drift", file: README_REL, message: `\`${row.key}\` has a row but tokens/ui.json has no such token` });
      continue;
    }
    if (row.status === "same" && norm(flat[row.key]) !== norm(value)) {
      findings.push({
        check: "drift",
        file: OWNER[":root"],
        message: `\`${row.key}\` is ${flat[row.key]} in tokens/ui.json; ${row.token} resolves to ${value}`,
      });
    }
  }
  if (flat) {
    for (const key of Object.keys(flat)) {
      if (!seenKeys.has(key)) {
        findings.push({ check: "drift", file: README_REL, message: `tokens/ui.json names \`${key}\` (${flat[key]}) and the table has no row for it` });
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// CLI

export function runChecks({ repoRoot, uiJsonPath }) {
  const sources = {};
  for (const rel of TOKEN_FILES) sources[rel] = readFileSync(join(repoRoot, rel), "utf8");
  const findings = [...checkOneOwner(sources)];

  const pkg = {
    ...declarationsByScope(sources["packages/design/src/tokens.css"]),
    ...declarationsByScope(sources["packages/design/src/theme.css"]),
  };
  const rows = parseMappingTable(readFileSync(join(repoRoot, README_REL), "utf8"));
  const ui = uiJsonPath ? JSON.parse(readFileSync(uiJsonPath, "utf8")) : undefined;
  findings.push(...checkMapping(rows, pkg, ui));
  return { findings, rows: rows.length, uiChecked: Boolean(ui) };
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--ui-json");
  const uiJsonPath = at !== -1 ? args[at + 1] : process.env.CINATRA_DESIGN_UI_JSON || undefined;

  let result;
  try {
    result = runChecks({ repoRoot: ROOT, uiJsonPath });
  } catch (err) {
    console.error("[check-token-source] FAIL — internal error:", err?.message ?? err);
    process.exit(2);
  }

  const { findings, rows, uiChecked } = result;
  const uiNote = uiChecked
    ? `tokens/ui.json read from ${uiJsonPath}`
    : "tokens/ui.json not checked (no --ui-json path; the design source is private)";
  if (findings.length === 0) {
    console.log(`[check-token-source] PASS — one owner per scope; ${rows} mapping rows; ${uiNote}`);
    process.exit(0);
  }
  console.error(`[check-token-source] FAIL — ${findings.length} finding(s); ${uiNote}`);
  for (const f of findings) console.error(`  [${f.check}] ${f.file}: ${f.message}`);
  process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
