#!/usr/bin/env node
// Writes the default pack blocks of packages/design/src/tokens.css from the
// design system's built pack values (cinatra#5876).
//
// INPUT
//   scripts/design/design-tokens/<pack>.json  a copy of the design system's
//       built theme file for one pack: `light` and `dark`, every key resolved
//       to a value. Nobody edits it by hand; a new build of the design system
//       is copied over it.
//   scripts/design/pack-map.json  the application's form of the default pack:
//       for each token name, `mapped` takes the value of one pack key from the
//       input, `derived` writes an alias (or a value) the application keeps.
//       The map also carries the comments of the generated region.
//
// OUTPUT
//   The two neutral blocks of tokens.css, between the markers
//     /* BEGIN GENERATED (shadcn-neutral, <mode>) ... */
//     /* END GENERATED (shadcn-neutral, <mode>) */
//   The selectors, the file header, `:root` and the retro blocks stay hand
//   written. The generator replaces only the text between the two markers.
//
// CONFORMANCE
//   After the write, every name of the four pack blocks that the input of its
//   pack also holds must resolve (through `var()` inside its block and
//   `:root`) to the input value. So a `derived` alias is correct only if it
//   lands on the design system's value. The retro blocks are hand written:
//   the check compares them too, and RETRO_PENDING lists the differences that
//   an open change closes. A pending entry that no longer differs is reported,
//   so it can go.
//
// Usage:
//   node scripts/design/generate-pack-tokens.mjs          # rewrite the regions
//   node scripts/design/generate-pack-tokens.mjs --check  # exit 1 when a region
//                                                         # is stale or a value
//                                                         # is not konform
//
// Exit codes: 0 pass, 1 findings, 2 internal error (a file or a marker missing).

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export const TOKENS_REL = "packages/design/src/tokens.css";
export const MAP_REL = "scripts/design/pack-map.json";
export const INPUT_DIR_REL = "scripts/design/design-tokens";

export const MODES = Object.freeze(["light", "dark"]);

/** The selector each pack block lists first, by pack and mode. */
export const BLOCKS = Object.freeze({
  "shadcn-neutral": Object.freeze({
    light: ':root[data-theme="neutral"]:not([data-mode="dark"])',
    dark: ':root[data-theme="neutral"][data-mode="dark"]',
  }),
  retro: Object.freeze({ light: ".cinatra", dark: ".dark" }),
});

/** The pack the generator writes. The retro blocks are checked only. */
export const GENERATED_PACK = "shadcn-neutral";

/**
 * Retro values that differ from the design system today and that an open
 * change closes (the retro dark toolbar levels and the retro dark radius).
 * Keyed by the first selector of the block, then by token name.
 */
export const RETRO_PENDING = Object.freeze({
  ".dark": Object.freeze({
    "--toolbar-l2": "the application mixes the toolbar into the page; the pack holds the muted ground",
    "--toolbar-l3": "the application mixes the toolbar into the page; the pack holds the muted ground",
    "--radius": "the dark block re-declares 0.625rem; the pack holds 0.5rem in both modes",
  }),
});

export const beginMarker = (pack, mode) =>
  `/* BEGIN GENERATED (${pack}, ${mode}) by scripts/design/generate-pack-tokens.mjs: do not edit by hand. */`;
export const endMarker = (pack, mode) => `/* END GENERATED (${pack}, ${mode}) */`;

const INDENT = "  ";

/** A comment from an array of lines, in the file's style. */
function comment(lines) {
  if (lines.length === 1) return [`${INDENT}/* ${lines[0]} */`];
  return lines.map((line, i) => {
    const lead = i === 0 ? `${INDENT}/* ` : `${INDENT}   `;
    const tail = i === lines.length - 1 ? " */" : "";
    return `${lead}${line}${tail}`.replace(/\s+$/, "");
  });
}

const forMode = (value, mode) =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value[mode] : value;

/** The value the map gives one name in one mode. Throws on a key the input does not hold. */
export function mapValue(entry, name, input, mode) {
  if (entry.kind === "mapped") {
    const value = input[mode]?.[entry.from];
    if (value === undefined) {
      throw new Error(`${name}: the map names the pack key "${entry.from}", which the input does not hold in ${mode} mode`);
    }
    return value;
  }
  if (entry.kind === "derived") {
    const value = forMode(entry.value, mode);
    if (typeof value !== "string") throw new Error(`${name}: a derived entry needs a value for ${mode} mode`);
    return value;
  }
  throw new Error(`${name}: unknown kind ${entry.kind}`);
}

/** The lines of one generated region, markers included, without the trailing newline. */
export function renderRegion(map, input, pack, mode) {
  const lines = [`${INDENT}${beginMarker(pack, mode)}`];
  for (const [name, entry] of Object.entries(map.tokens)) {
    const note = forMode(entry.note, mode);
    if (entry.blankLineBefore) lines.push("");
    if (Array.isArray(note)) lines.push(...comment(note));
    const trailing = entry.trailing ? ` /* ${entry.trailing} */` : "";
    lines.push(`${INDENT}${name}: ${mapValue(entry, name, input, mode)};${trailing}`);
  }
  lines.push(`${INDENT}${endMarker(pack, mode)}`);
  return lines.join("\n");
}

/** Replace each generated region of the stylesheet. Throws when a marker is missing or doubled. */
export function writeRegions(css, map, input, pack = GENERATED_PACK) {
  let out = css;
  for (const mode of MODES) {
    const begin = beginMarker(pack, mode);
    const end = endMarker(pack, mode);
    const b = out.indexOf(begin);
    const e = out.indexOf(end);
    if (b < 0 || e < 0 || e < b) throw new Error(`${TOKENS_REL}: the markers of the (${pack}, ${mode}) region are missing`);
    if (out.indexOf(begin, b + 1) >= 0 || out.indexOf(end, e + 1) >= 0) {
      throw new Error(`${TOKENS_REL}: the (${pack}, ${mode}) region is marked twice`);
    }
    const lineStart = out.lastIndexOf("\n", b) + 1;
    out = out.slice(0, lineStart) + renderRegion(map, input, pack, mode) + out.slice(e + end.length);
  }
  return out;
}

/** Top-level rules of a stylesheet, comments stripped first. */
export function rules(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = [];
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
        const body = {};
        for (const decl of stripped.slice(bodyStart, i).replace(/\{[^{}]*\}/g, "").split(";")) {
          const m = /^\s*(--[A-Za-z0-9-]+)\s*:\s*([\s\S]+)$/.exec(decl);
          if (m) body[m[1]] = m[2].replace(/\s+/g, " ").trim();
        }
        out.push({ parts: selector.split(",").map((p) => p.trim()), body });
        selectorStart = i + 1;
      }
    }
  }
  return out;
}

function block(all, selector) {
  const found = all.filter((r) => r.parts.includes(selector));
  if (found.length !== 1) throw new Error(`${TOKENS_REL}: expected one block whose selector list names ${selector}, found ${found.length}`);
  return found[0].body;
}

/** Follow `var(--x)` through the tables, the last table first. */
function resolve(tables, name, depth = 0) {
  if (depth > 12) return undefined;
  for (let i = tables.length - 1; i >= 0; i -= 1) {
    const raw = tables[i][name];
    if (raw === undefined) continue;
    const ref = /^var\(\s*(--[A-Za-z0-9-]+)\s*\)$/.exec(raw);
    return ref ? resolve(tables, ref[1], depth + 1) : raw;
  }
  return undefined;
}

const norm = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : v);

/**
 * Compare each pack block with its input. Returns the findings (a value that
 * differs and is not pending), the pending differences, and the pending
 * entries that no longer differ.
 */
export function conformance(css, inputs, pending = RETRO_PENDING) {
  const all = rules(css);
  const root = block(all, ":root");
  const findings = [];
  const pendingHits = [];
  const stalePending = [];
  for (const [pack, selectors] of Object.entries(BLOCKS)) {
    const input = inputs[pack];
    if (!input) throw new Error(`no input for the pack ${pack}`);
    for (const mode of MODES) {
      const selector = selectors[mode];
      const body = block(all, selector);
      const tables = [root, body];
      const waived = pending[selector] ?? {};
      for (const name of Object.keys(body)) {
        const key = name.slice(2);
        if (!(key in input[mode])) continue;
        const want = norm(input[mode][key]);
        const got = norm(resolve(tables, name));
        const line = `${pack} ${mode} ${name}: the application resolves ${got ?? "nothing"}, the design system holds ${want}`;
        if (got === want) {
          if (name in waived) stalePending.push(`${selector} ${name}`);
        } else if (name in waived) {
          pendingHits.push(`${line} (pending: ${waived[name]})`);
        } else {
          findings.push(line);
        }
      }
    }
  }
  return { findings, pendingHits, stalePending };
}

/** The map's pack and version must name the input it is written for. */
export function checkContract(map, input) {
  const out = [];
  if (map.contract?.pack !== input.meta?.pack) out.push(`${MAP_REL}: contract.pack is ${map.contract?.pack}, the input is ${input.meta?.pack}`);
  if (map.contract?.version !== input.meta?.version) {
    out.push(`${MAP_REL}: contract.version is ${map.contract?.version}, the input is ${input.meta?.version}`);
  }
  return out;
}

export function readInputs(root = ROOT) {
  const inputs = {};
  for (const pack of Object.keys(BLOCKS)) {
    inputs[pack] = JSON.parse(readFileSync(join(root, INPUT_DIR_REL, `${pack}.json`), "utf8"));
  }
  return inputs;
}

/** Generate in memory. Returns the new stylesheet and every finding. */
export function run({ css, map, inputs }) {
  const findings = [...checkContract(map, inputs[GENERATED_PACK])];
  const next = writeRegions(css, map, inputs[GENERATED_PACK]);
  const report = conformance(next, inputs);
  findings.push(...report.findings);
  return { next, stale: next !== css, findings, pendingHits: report.pendingHits, stalePending: report.stalePending };
}

function main() {
  const check = process.argv.includes("--check");
  let result;
  try {
    const css = readFileSync(join(ROOT, TOKENS_REL), "utf8");
    const map = JSON.parse(readFileSync(join(ROOT, MAP_REL), "utf8"));
    result = run({ css, map, inputs: readInputs() });
  } catch (err) {
    console.error(`generate-pack-tokens: ${err.message}`);
    process.exit(2);
  }
  for (const line of result.pendingHits) console.log(`pending  ${line}`);
  for (const line of result.stalePending) console.log(`resolved ${line}: remove it from RETRO_PENDING`);
  for (const line of result.findings) console.error(`FAIL     ${line}`);
  if (check) {
    if (result.stale) {
      console.error(`FAIL     ${TOKENS_REL} is stale: run \`node scripts/design/generate-pack-tokens.mjs\` and commit the result.`);
    }
    if (result.stale || result.findings.length) process.exit(1);
    console.log(`generate-pack-tokens --check: ${TOKENS_REL} is current and konform.`);
    return;
  }
  if (result.stale) {
    writeFileSync(join(ROOT, TOKENS_REL), result.next);
    console.log(`generate-pack-tokens: wrote ${TOKENS_REL}.`);
  } else {
    console.log(`generate-pack-tokens: ${TOKENS_REL} is current.`);
  }
  if (result.findings.length) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
