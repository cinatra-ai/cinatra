#!/usr/bin/env node
// Toolbar design-system gate (design-system.html §Toolbar / §Nested toolbar,
// cinatra#54).
//
// Five checks, all against the working tree:
//
//   1. TOKEN DRIFT: the toolbar ground tokens must carry the spec values in
//      the retro light block of the one token home
//      (packages/design/src/tokens.css; src/app/globals.css imports it and
//      declares no token of its own since cinatra#4726):
//        --toolbar:    #dcddd5   (primary ground)
//        --toolbar-l2: #e3e4dc   (child level 2, ~6L lighter)
//        --toolbar-l3: #e9eae2   (child level 3, ~6L lighter again)
//      The gate finds that block by the pack scope the application sets
//      (`:root[data-theme="retro"]:not([data-mode="dark"])`), not by the
//      legacy `.cinatra` class (cinatra#4728).
//      The dark blocks hold one ground for the three levels
//      (`--surface-muted`, as the design system's retro pack states it) and
//      are not value-pinned here.
//
//   1b. PACK READINGS: the gate reads the three tokens in each pack (retro,
//      neutral) and each mode (light, dark), in the block that the pack scopes
//      select (see PACK_SCOPES), and follows a plain `var(--x)` alias to its
//      value. The readings are recorded in
//      scripts/audit/toolbar-tokens.recorded.json. A reading that differs from
//      the record fails. To record a change on purpose, run
//      `node scripts/audit/toolbar-tokens.mjs --write` and commit the file.
//      The retro light reading must also equal the spec values of check 1.
//
//   2. NON-CANONICAL TOOLBARS: product JSX may not hand-roll a toolbar:
//      `role="toolbar"` belongs to the canonical primitives in
//      src/components/ui/toolbar.tsx. Any other occurrence in src/** or
//      packages/**/src/** fails unless the file is in
//      NONCANONICAL_TOOLBAR_ALLOWLIST (the documented escape hatch for
//      third-party DOM that genuinely cannot mount <Toolbar>). Test files
//      are skipped (test markup is not product DOM).
//
//   3. GROUND-HEX LEAKS: the spec hexes may not be re-hardcoded outside the
//      token file; consumers must go through var(--toolbar*) /
//      bg-toolbar* so a future retune stays a one-file change. Scope is
//      src/** and packages/**/src/** (committed snapshots/baselines under
//      scripts/ legitimately embed token VALUES and are out of scope).
//
//   4. THE TYPE ALLOW LIST MAY NOT GROW (cinatra#3832): the lint rule's allow
//      list for arbitrary type values (TYPE_BANS in eslint.config.mjs) lives in
//      scripts/audit/type-arbitrary-allowlist.baseline.json, which
//      eslint.config.mjs reads. Its `files` are compared with the copy on the
//      base branch (scripts/audit/lib/floor-base-guard.mjs): a file on the head
//      that the base does not hold fails the run, naming it; a removal passes.
//      A base from before the list moved out of eslint.config.mjs is read from
//      the array TYPE_ARBITRARY_MIGRATION_ALLOWLIST there. The workflow names
//      the base from the event itself (TYPE_ALLOWLIST_BASE: the pull request's
//      or the merge group's base SHA), so a rerun is not compared with the
//      moving tip of the target branch. A base that cannot be read fails closed
//      with its reason; a merge group run with no TYPE_ALLOWLIST_BASE fails
//      closed; a push or a local run has no base and is not compared.
//      STATED LIMIT: the check reads only this list, so an exemption written on
//      purpose somewhere else in eslint.config.mjs (another `files` block) is
//      not caught here.
//
// Wired in CI by the step "Toolbar Design-System Gate" of the `gates` job in
// .github/workflows/gates.yml (full history; not paths-scoped: check 2 must see
// every PR).
//
// Usage:
//   node scripts/audit/toolbar-tokens.mjs           run the gate; print the readings
//   node scripts/audit/toolbar-tokens.mjs --write   record the pack readings, then exit
//
// Exit codes:
//   0: pass
//   1: gate failure (findings reported file:line)
//   2: unexpected internal error (token file missing, etc.)

import { readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { execFileSync, execSync } from "node:child_process";
import { resolve } from "node:path";
import { compareFloorWithBase, newKeys, reportFloorGuard } from "./lib/floor-base-guard.mjs";

// ---------------------------------------------------------------------------
// Contract

export const SPEC_TOOLBAR_TOKENS = Object.freeze({
  "--toolbar": "#dcddd5",
  "--toolbar-l2": "#e3e4dc",
  "--toolbar-l3": "#e9eae2",
});

// The one token home.
export const TOKEN_HOME_REL = "packages/design/src/tokens.css";

// The scopes the application sets on the root (cinatra#4728): `data-theme`
// names the pack and `data-mode` the mode. Each entry lists the selectors that
// ONE block of the token home must carry together: the root selector of the
// pack, for the default (neutral) pack also the catch-all that paints a root
// with no pack or an unknown pack, and the selector of a nested frame with its
// own `data-mode` (the review island, cinatra#2931).
export const PACK_SCOPES = Object.freeze({
  retro: Object.freeze({
    light: Object.freeze([
      ':root[data-theme="retro"]:not([data-mode="dark"])',
      '[data-theme="retro"] [data-mode="light"]',
    ]),
    dark: Object.freeze([
      ':root[data-theme="retro"][data-mode="dark"]',
      '[data-theme="retro"] [data-mode="dark"]',
    ]),
  }),
  neutral: Object.freeze({
    light: Object.freeze([
      ':root[data-theme="neutral"]:not([data-mode="dark"])',
      ':root:not([data-theme="retro"]):not([data-mode="dark"])',
      ':root:not([data-theme="retro"]) [data-mode="light"]',
    ]),
    dark: Object.freeze([
      ':root[data-theme="neutral"][data-mode="dark"]',
      ':root:not([data-theme="retro"])[data-mode="dark"]',
      ':root:not([data-theme="retro"]) [data-mode="dark"]',
    ]),
  }),
});

// The block that must declare the spec values (check 1): the retro light block,
// found by its root selector. (Until cinatra#4726 src/app/globals.css was a
// second home; until cinatra#5613 `:root` carried the retro values as defaults;
// until cinatra#4728 the block was found by the legacy `.cinatra` class.)
export const TOKEN_FILES = Object.freeze({
  [TOKEN_HOME_REL]: [PACK_SCOPES.retro.light[0]],
});

// Where the pack readings are recorded (check 1b).
export const RECORDED_REL = "scripts/audit/toolbar-tokens.recorded.json";

export const CANONICAL_TOOLBAR_REL = "src/components/ui/toolbar.tsx";

// Files allowed to carry `role="toolbar"` outside the canonical component.
// Reserve for THIRD-PARTY DOM that cannot mount <Toolbar> (the dashboards
// drizzle-cube surfaces are currently restyled via scoped CSS-variable
// redefinition — see packages/dashboards/src/components/dashboard-theme.css —
// so no entry is needed today). Every entry needs a reason.
export const NONCANONICAL_TOOLBAR_ALLOWLIST = new Map([
  // ["path/from/repo/root.tsx", "reason"],
]);

// ---------------------------------------------------------------------------
// Shared helpers

// Strip `/* … */` and `// …` comments while preserving line numbers.
export function stripComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    if (source[i] === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      for (let j = i; j < stop; j++) out += source[j] === "\n" ? "\n" : " ";
      i = stop;
      continue;
    }
    if (source[i] === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    out += source[i];
    i += 1;
  }
  return out;
}

// Split a selector list at the commas outside parentheses and brackets, and
// make the white space of each selector one space.
export function splitSelectorList(prelude) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < prelude.length; i += 1) {
    const c = prelude[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[") depth += 1;
    else if (c === ")" || c === "]") depth -= 1;
    else if (c === "," && depth === 0) {
      parts.push(prelude.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(prelude.slice(start));
  return parts.map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
}

// Every style rule of a stylesheet as { selectors, body }, comments stripped.
// The rule bodies of a group rule (`@media`, `@supports`, `@layer`) are read
// too; the group rule itself is not a style rule.
export function readRules(cssText) {
  const text = stripComments(cssText);
  const rules = [];
  function walk(from, to) {
    let i = from;
    let preludeStart = from;
    while (i < to) {
      const c = text[i];
      if (c === ";" || c === "}") {
        preludeStart = i + 1;
        i += 1;
        continue;
      }
      if (c !== "{") {
        i += 1;
        continue;
      }
      let depth = 1;
      let j = i + 1;
      while (j < to && depth > 0) {
        if (text[j] === "{") depth += 1;
        else if (text[j] === "}") depth -= 1;
        j += 1;
      }
      const prelude = text.slice(preludeStart, i).trim();
      const bodyEnd = depth === 0 ? j - 1 : j;
      if (prelude.startsWith("@")) walk(i + 1, bodyEnd);
      else rules.push({ selectors: splitSelectorList(prelude), body: text.slice(i + 1, bodyEnd) });
      i = j;
      preludeStart = j;
    }
  }
  walk(0, text.length);
  return rules;
}

// Extract the bodies of the rules whose selector list holds each selector. A
// selector counts only as a whole item of the list, so `.dark .cinatra { … }`
// never counts as the `.cinatra` block, and a pack block counts for every
// selector it lists (cinatra#4728).
export function extractBlocks(cssText, selectors) {
  const rules = readRules(cssText);
  const found = new Map();
  for (const selector of selectors) {
    const wanted = selector.replace(/\s+/g, " ").trim();
    for (const rule of rules) {
      if (!rule.selectors.includes(wanted)) continue;
      const body = found.get(selector) ?? [];
      body.push(rule.body);
      found.set(selector, body);
    }
  }
  return found;
}

const escapeRe = (s) => s.replace(/[-[\]/{}()*+?.\\^$|]/g, "\\$&");

// The value of one custom property in a rule body (the last declaration wins).
export function declaredValue(body, token) {
  const re = new RegExp(`(?:^|[;{\\s])${escapeRe(token)}\\s*:\\s*([^;]+);`, "g");
  let value;
  let m;
  while ((m = re.exec(body)) !== null) value = m[1].trim();
  return value;
}

// Check one token file's light blocks against the spec values.
export function checkTokenDrift(cssText, fileRel, lightSelectors) {
  const findings = [];
  const blocks = extractBlocks(cssText, lightSelectors);
  for (const selector of lightSelectors) {
    const bodies = blocks.get(selector);
    if (!bodies || bodies.length === 0) {
      findings.push({
        file: fileRel,
        token: "(block)",
        message: `missing \`${selector}\` block`,
      });
      continue;
    }
    const body = bodies.join("\n");
    for (const [token, expected] of Object.entries(SPEC_TOOLBAR_TOKENS)) {
      const re = new RegExp(`${escapeRe(token)}\\s*:\\s*([^;]+);`);
      const m = re.exec(body);
      if (!m) {
        findings.push({
          file: fileRel,
          token,
          message: `\`${selector}\` does not declare ${token} (expected ${expected})`,
        });
        continue;
      }
      const actual = m[1].trim().toLowerCase();
      if (actual !== expected) {
        findings.push({
          file: fileRel,
          token,
          message: `\`${selector}\` declares ${token}: ${actual} (spec: ${expected})`,
        });
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Pack readings (check 1b)

// The body of the one scope block: the rules whose selector list carries every
// selector of the scope, joined in source order. `null` when no rule does.
function scopeBody(rules, selectors) {
  const wanted = selectors.map((s) => s.replace(/\s+/g, " ").trim());
  const bodies = rules
    .filter((rule) => wanted.every((s) => rule.selectors.includes(s)))
    .map((rule) => rule.body);
  return bodies.length === 0 ? null : bodies.join("\n");
}

// Follow a value that is only `var(--x)` to the value of `--x` in the same
// scope, else in `:root`. Any other value (a literal, a `color-mix()`) is the
// reading itself.
function resolveAlias(value, body, rootBody, seen) {
  const alias = /^var\(\s*(--[A-Za-z0-9-]+)\s*\)$/.exec(value);
  if (!alias || seen.has(alias[1])) return value;
  seen.add(alias[1]);
  const next = declaredValue(body, alias[1]) ?? (rootBody === null ? undefined : declaredValue(rootBody, alias[1]));
  return next === undefined ? value : resolveAlias(next, body, rootBody, seen);
}

/**
 * The toolbar readings of every pack and mode in a token file:
 * `{ readings: { <pack>: { <mode>: { <token>: { declared, resolved } } } }, findings }`.
 * A missing scope block or an undeclared token is a finding.
 */
export function readPackReadings(cssText, fileRel = TOKEN_HOME_REL, scopes = PACK_SCOPES) {
  const rules = readRules(cssText);
  const rootBody = scopeBody(rules, [":root"]);
  const readings = {};
  const findings = [];
  for (const [pack, modes] of Object.entries(scopes)) {
    readings[pack] = {};
    for (const [mode, selectors] of Object.entries(modes)) {
      const body = scopeBody(rules, selectors);
      if (body === null) {
        findings.push({
          file: fileRel,
          token: "(block)",
          message: `${pack} ${mode}: no block lists all of ${selectors.map((s) => `\`${s}\``).join(", ")}`,
        });
        continue;
      }
      readings[pack][mode] = {};
      for (const token of Object.keys(SPEC_TOOLBAR_TOKENS)) {
        const declared = declaredValue(body, token);
        if (declared === undefined) {
          findings.push({ file: fileRel, token, message: `${pack} ${mode}: the block does not declare ${token}` });
          continue;
        }
        readings[pack][mode][token] = {
          declared,
          resolved: resolveAlias(declared, body, rootBody, new Set([token])),
        };
      }
    }
  }
  return { readings, findings };
}

/** The record file's content for a set of readings. */
export function recordDocument(readings) {
  return {
    note:
      "cinatra#4728: the toolbar tokens of each pack and mode, read by scripts/audit/toolbar-tokens.mjs " +
      "from packages/design/src/tokens.css in the block that the pack scopes select. `declared` is the " +
      "value in the block; `resolved` follows a plain var() alias in the same block, else in :root. " +
      "A reading that differs from this file fails the gate. Record a deliberate change with " +
      "`node scripts/audit/toolbar-tokens.mjs --write`.",
    readings,
  };
}

/** Compare the readings with the record; each difference is a finding. */
export function compareReadings(readings, recorded, fileRel = RECORDED_REL) {
  const findings = [];
  const rec = recorded?.readings ?? {};
  const packs = new Set([...Object.keys(readings), ...Object.keys(rec)]);
  for (const pack of packs) {
    const modes = new Set([...Object.keys(readings[pack] ?? {}), ...Object.keys(rec[pack] ?? {})]);
    for (const mode of modes) {
      const now = readings[pack]?.[mode] ?? {};
      const was = rec[pack]?.[mode] ?? {};
      const tokens = new Set([...Object.keys(now), ...Object.keys(was)]);
      for (const token of tokens) {
        const a = now[token];
        const b = was[token];
        if (a?.declared === b?.declared && a?.resolved === b?.resolved) continue;
        const show = (r) => (r === undefined ? "(none)" : r.declared === r.resolved ? r.declared : `${r.declared} -> ${r.resolved}`);
        findings.push({
          file: fileRel,
          token,
          message: `${pack} ${mode} ${token}: reads ${show(a)}, recorded ${show(b)}`,
        });
      }
    }
  }
  return findings;
}

/** The retro light reading must equal the spec values (check 1 seen through 1b). */
export function checkRetroLightReading(readings, fileRel = TOKEN_HOME_REL) {
  const findings = [];
  for (const [token, expected] of Object.entries(SPEC_TOOLBAR_TOKENS)) {
    const r = readings.retro?.light?.[token];
    if (r && r.resolved.toLowerCase() !== expected) {
      findings.push({ file: fileRel, token, message: `retro light ${token} reads ${r.resolved} (spec: ${expected})` });
    }
  }
  return findings;
}

/** The readings as report lines, one per pack and mode. */
export function formatReadings(readings) {
  const lines = [];
  for (const [pack, modes] of Object.entries(readings)) {
    for (const [mode, tokens] of Object.entries(modes)) {
      const parts = Object.entries(tokens).map(([token, r]) =>
        r.declared === r.resolved ? `${token} ${r.declared}` : `${token} ${r.declared} = ${r.resolved}`,
      );
      lines.push(`  ${pack} ${mode}: ${parts.join("; ")}`);
    }
  }
  return lines;
}

// Scan source text for non-canonical `role="toolbar"`.
export function scanRoleToolbar(source, fileRel) {
  const findings = [];
  const stripped = stripComments(source);
  const lines = stripped.split("\n");
  const re = /role\s*=\s*["']toolbar["']/;
  lines.forEach((line, idx) => {
    if (re.test(line)) {
      findings.push({ file: fileRel, line: idx + 1, match: line.trim() });
    }
  });
  return findings;
}

// Scan source text for hardcoded spec ground hexes.
export function scanGroundHexes(source, fileRel) {
  const findings = [];
  const stripped = stripComments(source);
  const lines = stripped.split("\n");
  const hexes = Object.values(SPEC_TOOLBAR_TOKENS);
  lines.forEach((line, idx) => {
    const lower = line.toLowerCase();
    for (const hex of hexes) {
      if (lower.includes(hex)) {
        findings.push({ file: fileRel, line: idx + 1, match: hex });
      }
    }
  });
  return findings;
}

// ---------------------------------------------------------------------------
// The type allow list may not grow against the base (check 4)

export const TYPE_ALLOWLIST_REL = "scripts/audit/type-arbitrary-allowlist.baseline.json";

/** Where the list lived before it moved into its own file (read on an older base). */
export const TYPE_ALLOWLIST_FORMER_HOME = "eslint.config.mjs";

/** The variable a workflow may set to name the base revision. */
export const TYPE_ALLOWLIST_BASE_VAR = "TYPE_ALLOWLIST_BASE";

/**
 * The list's text -> its file paths. The data file (a JSON object): `files`
 * absent or `null` is the empty list; any other shape throws. The former home
 * (eslint.config.mjs): the string literals of the array
 * TYPE_ARBITRARY_MIGRATION_ALLOWLIST, comments skipped; no such array throws.
 */
export function parseTypeAllowlist(text) {
  if (text.trimStart().startsWith("{")) {
    const doc = JSON.parse(text);
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new Error("not a list object");
    const files = doc.files ?? [];
    if (!Array.isArray(files) || files.some((f) => typeof f !== "string")) throw new Error("files is not a list of paths");
    return files;
  }
  const m = /const TYPE_ARBITRARY_MIGRATION_ALLOWLIST = \[([\s\S]*?)\];/.exec(text);
  if (!m) throw new Error(`no array TYPE_ARBITRARY_MIGRATION_ALLOWLIST in ${TYPE_ALLOWLIST_FORMER_HOME}`);
  const body = m[1].replace(/\/\/[^\n]*/g, "");
  return [...body.matchAll(/"([^"\n]+)"/g)].map((x) => x[1]);
}

/** The floor base guard for the type allow list (check 4). */
export function checkTypeAllowlistAgainstBase({ repoRoot, env = process.env }) {
  const gate = "toolbar-tokens";
  let headFloor;
  try {
    headFloor = parseTypeAllowlist(readFileSync(resolve(repoRoot, TYPE_ALLOWLIST_REL), "utf8"));
  } catch (err) {
    return {
      status: "malformed",
      ok: false,
      lines: [`[${gate}] FAIL — the floor ${TYPE_ALLOWLIST_REL} is not a readable list (${err?.message ?? err}). Failing closed.`],
    };
  }
  // A merge group has no pull request base branch for the shared guard to fall
  // back on: it would pass as "no base". The workflow always names the base.
  if (env.GITHUB_EVENT_NAME === "merge_group" && !env[TYPE_ALLOWLIST_BASE_VAR]) {
    return {
      status: "unreadable",
      ok: false,
      lines: [
        `[${gate}] FAIL — the floor ${TYPE_ALLOWLIST_REL} cannot be compared with the base: ` +
          `the run is a merge group's but ${TYPE_ALLOWLIST_BASE_VAR} is empty. Failing closed.`,
      ],
    };
  }
  return compareFloorWithBase({
    gate,
    envVar: TYPE_ALLOWLIST_BASE_VAR,
    floorPath: TYPE_ALLOWLIST_REL,
    baseFallbackPath: TYPE_ALLOWLIST_FORMER_HOME,
    headFloor,
    parse: parseTypeAllowlist,
    grown: (base, head) => newKeys(base, head).map((f) => `files ${f}`),
    repoRoot,
    env,
  });
}

// ---------------------------------------------------------------------------
// CLI

function listTrackedFiles(repoRoot, patterns) {
  // execFileSync (argv, no shell) so pathspecs can never be re-interpreted
  // if this list ever becomes dynamic.
  const out = execFileSync("git", ["ls-files", "-z", "--", ...patterns], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split("\0").filter(Boolean);
}

const SCAN_EXTENSIONS = /\.(tsx|ts|jsx|js|css|scss)$/;
const TEST_PATH = /(^|\/)__tests__\/|\.test\.[tj]sx?$|\.spec\.[tj]sx?$/;

// The pack readings of the working tree and their findings (check 1b).
export async function readTreeReadings(repoRoot) {
  const cssText = await readFile(resolve(repoRoot, TOKEN_HOME_REL), "utf8");
  return readPackReadings(cssText, TOKEN_HOME_REL);
}

export async function readRecord(repoRoot) {
  return JSON.parse(await readFile(resolve(repoRoot, RECORDED_REL), "utf8"));
}

export async function runGate(repoRoot) {
  const findings = { drift: [], packs: [], role: [], hex: [], readings: {} };

  for (const [fileRel, lightSelectors] of Object.entries(TOKEN_FILES)) {
    const cssText = await readFile(resolve(repoRoot, fileRel), "utf8");
    findings.drift.push(...checkTokenDrift(cssText, fileRel, lightSelectors));
  }

  const { readings, findings: readFindings } = await readTreeReadings(repoRoot);
  findings.readings = readings;
  findings.packs.push(...readFindings, ...checkRetroLightReading(readings));
  findings.packs.push(...compareReadings(readings, await readRecord(repoRoot)));

  const candidates = listTrackedFiles(repoRoot, ["src", "packages"]).filter(
    (f) => SCAN_EXTENSIONS.test(f) && !TEST_PATH.test(f),
  );
  const tokenFiles = new Set(Object.keys(TOKEN_FILES));

  for (const fileRel of candidates) {
    const source = await readFile(resolve(repoRoot, fileRel), "utf8");
    if (
      /\.(tsx|jsx)$/.test(fileRel) &&
      fileRel !== CANONICAL_TOOLBAR_REL &&
      !NONCANONICAL_TOOLBAR_ALLOWLIST.has(fileRel)
    ) {
      findings.role.push(...scanRoleToolbar(source, fileRel));
    }
    if (!tokenFiles.has(fileRel)) {
      findings.hex.push(...scanGroundHexes(source, fileRel));
    }
  }

  return findings;
}

async function main() {
  const repoRoot = execSync("git rev-parse --show-toplevel", {
    encoding: "utf8",
  }).trim();

  if (process.argv.includes("--write")) {
    const { readings, findings } = await readTreeReadings(repoRoot);
    if (findings.length > 0) {
      console.error(`[toolbar-tokens] FAIL: the pack readings are not complete, nothing written:`);
      for (const f of findings) console.error(`  ${f.file}: ${f.message}`);
      process.exit(1);
    }
    await writeFile(resolve(repoRoot, RECORDED_REL), JSON.stringify(recordDocument(readings), null, 2) + "\n");
    console.log(`[toolbar-tokens] wrote ${RECORDED_REL}:`);
    for (const line of formatReadings(readings)) console.log(line);
    process.exit(0);
  }

  // Check 4 reports on its own and fails the run at the end, so its red does
  // not hide the readings of checks 1-3.
  const allowlistHeld = reportFloorGuard(checkTypeAllowlistAgainstBase({ repoRoot }));

  let findings;
  try {
    findings = await runGate(repoRoot);
  } catch (err) {
    console.error("[toolbar-tokens] FAIL — internal error:", err?.message ?? err);
    process.exit(2);
  }

  console.log("[toolbar-tokens] toolbar readings per pack and mode:");
  for (const line of formatReadings(findings.readings)) console.log(line);

  const total =
    findings.drift.length + findings.packs.length + findings.role.length + findings.hex.length;
  if (total === 0) {
    console.log(
      `[toolbar-tokens] ${allowlistHeld ? "PASS" : "checks 1-3 pass (check 4 failed above)"} — tokens match the spec; pack readings match the record; no non-canonical toolbars; no ground-hex leaks`,
    );
    process.exit(allowlistHeld ? 0 : 1);
  }

  if (findings.drift.length > 0) {
    console.error(`[toolbar-tokens] TOKEN DRIFT (${findings.drift.length}):`);
    for (const f of findings.drift) console.error(`  ${f.file}: ${f.message}`);
  }
  if (findings.packs.length > 0) {
    console.error(`[toolbar-tokens] PACK READINGS (${findings.packs.length}):`);
    for (const f of findings.packs) console.error(`  ${f.file}: ${f.message}`);
    console.error(
      `  To record a deliberate change: node scripts/audit/toolbar-tokens.mjs --write (writes ${RECORDED_REL}).`,
    );
  }
  if (findings.role.length > 0) {
    console.error(
      `[toolbar-tokens] NON-CANONICAL TOOLBARS (${findings.role.length}) — use <Toolbar> from @/components/ui/toolbar:`,
    );
    for (const f of findings.role)
      console.error(`  ${f.file}:${f.line}  ${f.match}`);
  }
  if (findings.hex.length > 0) {
    console.error(
      `[toolbar-tokens] GROUND-HEX LEAKS (${findings.hex.length}) — use var(--toolbar*) / bg-toolbar*:`,
    );
    for (const f of findings.hex)
      console.error(`  ${f.file}:${f.line}  ${f.match}`);
  }
  console.error(
    "\nSpec: https://docs.cinatra.ai/references/design/design-system.html (§Toolbar / §Nested toolbar).\n" +
      "Third-party DOM that cannot mount <Toolbar> goes in NONCANONICAL_TOOLBAR_ALLOWLIST\n" +
      "(scripts/audit/toolbar-tokens.mjs) with a reason.",
  );
  process.exit(1);
}

// Only run as CLI if invoked directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("[toolbar-tokens] FAIL — uncaught:", err?.message ?? err);
    process.exit(2);
  });
}
