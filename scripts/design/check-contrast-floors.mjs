#!/usr/bin/env node
// The contrast floors (cinatra#5874): the validator and the pack checks read
// their roles, pairs and floors from ONE file, and write no floor of their own.
//
// scripts/design/baselines/contrast-floors.json is a copy of the `roles` of
// the design source's contrast floors file. Two checks:
//
//   1. THE SHAPE. Every role has a kind (`contrast` or `difference`), a list
//      of [ink, ground] pairs, an error floor (a number or null) and a warning
//      floor for light and for dark. A role with an error floor keeps its
//      warning floor at or above it.
//
//   2. THE DESIGN SOURCE. With `--design-floors <path>` (or
//      CINATRA_DESIGN_CONTRAST_FLOORS) the design source's file is read, and
//      its `roles` must equal the copy. Without the path the source is not
//      read, because the design source is private; the shape is still checked.
//
// Usage:
//   node scripts/design/check-contrast-floors.mjs [--design-floors <path>]
//
// Exit codes: 0 pass, 1 findings, 2 internal error (a file missing or not JSON).

import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const FLOORS_REL = "scripts/design/baselines/contrast-floors.json";
export const KINDS = Object.freeze(["contrast", "difference"]);
export const MODES = Object.freeze(["light", "dark"]);

const isNumber = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;

/** The findings of the shape check, as sentences. An empty list is a pass. */
export function shapeFindings(floors) {
  const findings = [];
  const roles = floors && typeof floors === "object" ? floors.roles : null;
  if (!roles || typeof roles !== "object" || Object.keys(roles).length === 0) {
    return ["the file has no `roles` object"];
  }
  for (const [name, role] of Object.entries(roles)) {
    if (!KINDS.includes(role.kind)) findings.push(`${name}: the kind must be one of ${KINDS.join(", ")}`);
    if (!Array.isArray(role.pairs) || role.pairs.length === 0) {
      findings.push(`${name}: the role lists no pair`);
    } else {
      for (const pair of role.pairs) {
        const ok = Array.isArray(pair) && pair.length === 2 && pair.every((key) => typeof key === "string" && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(key));
        if (!ok) findings.push(`${name}: ${JSON.stringify(pair)} is not an [ink, ground] pair of key names`);
      }
    }
    if (role.error !== null && !isNumber(role.error)) findings.push(`${name}: the error floor must be a number or null`);
    for (const mode of MODES) {
      const warning = role.warning?.[mode];
      if (!isNumber(warning)) {
        findings.push(`${name}: the ${mode} warning floor must be a number`);
      } else if (isNumber(role.error) && warning < role.error) {
        findings.push(`${name}: the ${mode} warning floor (${warning}) is under the error floor (${role.error})`);
      }
    }
  }
  return findings;
}

/** The findings of the comparison with the design source's file. */
export function sourceFindings(floors, source) {
  const findings = [];
  const mine = floors.roles ?? {};
  const theirs = source.roles ?? {};
  for (const name of Object.keys(theirs)) {
    if (!(name in mine)) findings.push(`${name}: the design source has this role, the copy does not`);
    else if (!isDeepStrictEqual(mine[name], theirs[name])) findings.push(`${name}: the copy differs from the design source`);
  }
  for (const name of Object.keys(mine)) {
    if (!(name in theirs)) findings.push(`${name}: the copy has this role, the design source does not`);
  }
  return findings;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.error(`check-contrast-floors: cannot read ${path}: ${error.message}`);
    process.exit(2);
  }
}

function main(argv) {
  const flag = argv.indexOf("--design-floors");
  const sourcePath = flag !== -1 ? argv[flag + 1] : process.env.CINATRA_DESIGN_CONTRAST_FLOORS;
  const floors = readJson(join(ROOT, FLOORS_REL));
  const findings = shapeFindings(floors);
  if (sourcePath) findings.push(...sourceFindings(floors, readJson(sourcePath)));
  if (findings.length > 0) {
    for (const finding of findings) console.error(`check-contrast-floors: ${finding}`);
    process.exit(1);
  }
  const roles = Object.keys(floors.roles).length;
  const pairs = Object.values(floors.roles).reduce((sum, role) => sum + role.pairs.length, 0);
  console.log(
    `check-contrast-floors: PASS (${roles} roles, ${pairs} pairs${sourcePath ? ", equal to the design source" : "; the design source was not read"})`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
