#!/usr/bin/env node
// Core tests read no pack tree, and a flow fixture says it is made up
// (cinatra#4853, stage 1; part of cinatra#3087: every extension draws its own
// work). The sibling core-pack-pin-gate.mjs reads the NAMES core tests hold;
// this check reads two structures and knows no pack, no flow and no file name.
//
// (A) A core test or test helper builds a path into the top-level `extensions/`
//     folder of the repository, loads a module from it or opens a file in it.
//     The path is worked out by lib/static-path-values.mjs, whatever pieces it
//     is written in. The finding is the PLACE: `extensions`, `extensions/<scope>`
//     or `extensions/<scope>/<name>`, an unknown part as `*`.
// (B) A JSON fixture holds an agent flow (isFlow) without the marker of a
//     made-up flow, `"madeUpFlow": true` in the flow's own `metadata`.
//
// The files are the ones core-pack-pin-gate.mjs reads (listCoreTestFiles); a
// tracked symbolic link is that check's finding and is not read here. The
// path forms, the marker and the limits: extension-coupling-gates.md, section
// "Core tests read no pack tree, and a made-up flow says so".
//
// THE LIST (core-pack-tree-gate.baseline.json) holds today's findings: per
// file the COUNT of places it enters, and per fixture the count of unmarked
// flows. It names no place: a pack's name does not belong in core, a list of
// them neither. A failure and --report print the places. The list only shrinks, as the sibling's: a finding above it fails, an entry below it
// fails until --write-baseline lowers it, and it is compared with the base
// branch through lib/floor-base-guard.mjs (CORE_PACK_TREE_BASE, else
// GITHUB_BASE_REF). The one change that seeds it is the one whose base holds
// neither the list nor this check.
//
// Exit 0 clean, 1 a finding, a stale entry or a grown list, 2 scanner error.
// Flags: --report, --write-baseline.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { REPO_ROOT, ScannerError, checkFloor, isCoreTestPath, listCoreTestFiles } from "./core-pack-pin-gate.mjs";
import { PULL_REQUEST_BASE_VAR, compareFloorWithBase, raisedCounts, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { createPathReader } from "./lib/static-path-values.mjs";
import { isGeneratedFile } from "../extensions/generated-readings.mjs";

export const GATE_REL = "scripts/audit/core-pack-tree-gate.mjs";
export const BASELINE_REL = "scripts/audit/core-pack-tree-gate.baseline.json";
export const FLOOR_BASE_VAR = "CORE_PACK_TREE_BASE";
export const TREE = "extensions";
export const MARKER = "madeUpFlow";
const TAG = "[core-pack-tree-gate]";
const DOC = "scripts/audit/extension-coupling-gates.md";
const NOTE =
  "Shrink-only list of core tests that build a path into the extensions/ tree (treeReads: per file, the count of places entered) and of flow fixtures " +
  "without the made-up marker (unmarkedFlows: per file, the count) (cinatra#4853). Lower it with `node scripts/audit/core-pack-tree-gate.mjs --write-baseline`; never raise it.";

const SCRIPT_KINDS = { tsx: ts.ScriptKind.TSX, jsx: ts.ScriptKind.JSX, ts: ts.ScriptKind.TS, mts: ts.ScriptKind.TS, cts: ts.ScriptKind.TS };

/** The parsed source file; throws when it does not parse. */
function parseScript(rel, text) {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, SCRIPT_KINDS[rel.split(".").pop()] ?? ts.ScriptKind.JS);
  const [problem] = sf.parseDiagnostics ?? [];
  if (problem) throw new ScannerError(`${TAG} ${rel} does not parse (${ts.flattenDiagnosticMessageText(problem.messageText, " ")}); the check fails closed`);
  return sf;
}

/** The folder's name as a word of its own, not the package `@<scope>/extensions`: a file without it, in itself and in its test helpers, builds no path into the tree. */
const TREE_WORD = new RegExp(`(?<![\\w-]|@[\\w.-]+/)${TREE}(?![\\w-])`);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** True when a JSON value is an agent flow: the component type `Flow`, or a start node with steps and the edges between them. */
export function isFlow(value) {
  return isObject(value) && (value.component_type === "Flow" || (isObject(value.start_node) && Array.isArray(value.nodes) && Array.isArray(value.control_flow_connections)));
}

/** The outermost flows of a JSON document, at any depth; a flow inside a flow belongs to the outer one. */
export function flowsOf(document) {
  const flows = [];
  const visit = (value) => {
    if (isFlow(value)) flows.push(value);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(visit);
  };
  visit(document);
  return flows;
}

export const isMarked = (flow) => isObject(flow.metadata) && flow.metadata[MARKER] === true;

const treeKey = (file) => `treeReads :: ${file}`;
const flowKey = (file) => `unmarkedFlows :: ${file}`;

/** The live findings: per test file the places it enters, sorted, and per fixture the count of unmarked flows. */
export function readFindings(root = REPO_ROOT, files = listCoreTestFiles(root)) {
  const reader = createPathReader({ root, folder: TREE, parse: parseScript, isHelper: isCoreTestPath, isOpaque: isGeneratedFile });
  const places = {};
  const flows = {};
  for (const { rel, link } of files) {
    if (link) continue;
    const text = readFileSync(join(root, rel), "utf8");
    if (isGeneratedFile(rel, text)) continue; // generator output names extensions by design
    if (rel.endsWith(".json")) {
      let document;
      try {
        document = JSON.parse(text);
      } catch (e) {
        throw new ScannerError(`${TAG} ${rel} does not parse as JSON (${e.message}); the check fails closed`);
      }
      const unmarked = flowsOf(document).filter((flow) => !isMarked(flow)).length;
      if (unmarked) flows[rel] = unmarked;
    } else if (TREE_WORD.test(text) || reader.usesHelperNaming(rel, TREE_WORD)) {
      const entered = [...reader.placesBuilt(rel)].sort();
      if (entered.length) places[rel] = entered;
    }
  }
  return { places, flows };
}

/** The findings as the list counts them, `{ key: count }`. */
export function countsOf({ places, flows }) {
  const counts = {};
  for (const [file, entered] of Object.entries(places)) counts[treeKey(file)] = entered.length;
  for (const [file, n] of Object.entries(flows)) counts[flowKey(file)] = n;
  return counts;
}

/** The list as `{ key: count }`; throws on a list that is not one. */
export function parseFloor(text) {
  const doc = JSON.parse(text);
  const flat = {};
  for (const [section, keyOf] of [["treeReads", treeKey], ["unmarkedFlows", flowKey]]) {
    if (!isObject(doc?.[section])) throw new Error(`the list has no \`${section}\` object`);
    for (const [file, n] of Object.entries(doc[section])) {
      if (!Number.isInteger(n) || n < 1) throw new Error(`the count of ${file} is not a positive integer`);
      flat[keyOf(file)] = n;
    }
  }
  return flat;
}

function floorDoc(flat) {
  const doc = { note: NOTE, treeReads: {}, unmarkedFlows: {} };
  for (const key of Object.keys(flat).sort()) {
    const [section, file] = key.split(" :: ");
    doc[section][file] = flat[key];
  }
  return doc;
}

/** The list compared with its copy on the base; a base without the list and the check is the introducing change. */
export function checkBaseGuard({ root = REPO_ROOT, env = process.env, headFloor }) {
  const result = compareFloorWithBase({
    gate: "core-pack-tree-gate",
    envVar: FLOOR_BASE_VAR,
    floorPath: BASELINE_REL,
    headFloor,
    parse: parseFloor,
    grown: raisedCounts,
    repoRoot: root,
    env,
  });
  if (result.status !== "unreadable" || !result.ref || readFileAtBase(root, result.ref, BASELINE_REL).ok) return result;
  const gateAtBase = readFileAtBase(root, result.ref, GATE_REL);
  if (gateAtBase.ok || !/is not on the base/.test(gateAtBase.reason)) return result;
  return {
    status: "introducing",
    ok: true,
    ref: result.ref,
    lines: [`${TAG} floor base guard: the base "${result.ref}" holds neither ${BASELINE_REL} nor the check — the introducing change; nothing to compare.`],
  };
}

function readHeadFloor(root) {
  const path = join(root, BASELINE_REL);
  if (!existsSync(path)) return { problem: `the list ${BASELINE_REL} is missing; an absent list is not an empty one` };
  try {
    return { floor: parseFloor(readFileSync(path, "utf8")) };
  } catch (e) {
    return { problem: `the list ${BASELINE_REL} is not a readable list (${e.message})` };
  }
}

/** The places behind a tree finding, one line each, for a person to read: the list itself holds the count only. */
const placeLines = (findings, change) => (findings.places[change.split(" :: ")[1]?.replace(/ \(\d+ -> \d+\)$/, "")] ?? []).map((p) => `      ${p}`);

/** The whole check: `{ ok, lines, findings, added, stale }`. */
export function runGate({ root = REPO_ROOT, env = process.env } = {}) {
  const head = readHeadFloor(root);
  if (head.problem) return { ok: false, lines: [`${TAG} FAIL — ${head.problem}.`] };
  const guard = checkBaseGuard({ root, env, headFloor: head.floor });
  const findings = readFindings(root);
  const live = countsOf(findings);
  const { added, stale } = checkFloor(head.floor, live);
  const lines = [...guard.lines];
  if (added.length) {
    lines.push(
      `${TAG} FAIL — ${added.length} finding(s) above the shrink-only list (${DOC}).`,
      `  treeReads: a core test builds a path into ${TREE}/. Prove core's rule on a made-up pack in a temporary folder; one pack's facts belong in that pack's own CI.`,
      `  unmarkedFlows: a flow fixture without the marker. A made-up flow carries "${MARKER}": true in its metadata; a copy of a pack's flow does not belong in core.`,
      ...added.flatMap((k) => [`  + ${k}`, ...(k.startsWith("treeReads") ? placeLines(findings, k) : [])]),
    );
  }
  if (stale.length) lines.push(`${TAG} FAIL — ${stale.length} finding(s) are gone from the tree; run --write-baseline to lower the list:`, ...stale.map((k) => `  - ${k}`));
  const ok = guard.ok && !added.length && !stale.length;
  if (ok) {
    const entered = Object.values(findings.places);
    lines.push(`${TAG} OK — ${entered.flat().length} place(s) entered by ${entered.length} file(s), unmarked flows in ${Object.keys(findings.flows).length} fixture(s), all inside the shrink-only list.`);
  }
  return { ok, lines, findings, added, stale };
}

/**
 * The shrink-only writer: a finding stays only as far as the committed list
 * and (when a base is named) the base's list hold it. A missing or malformed
 * list is refused, except on the introducing change, whose live findings seed
 * it.
 */
export function writeBaseline({ root = REPO_ROOT, env = process.env } = {}) {
  const refuse = (why) => ({ ok: false, lines: [`${TAG} --write-baseline REFUSED — ${why}`] });
  const head = readHeadFloor(root);
  const base = checkBaseGuard({ root, env, headFloor: {} });
  if (base.status === "unreadable") return refuse(base.lines.join(" "));
  if (head.problem && base.status === "no-base") {
    return refuse(`${head.problem}. Seeding needs the base: set ${FLOOR_BASE_VAR} (or ${PULL_REQUEST_BASE_VAR} on a pull request) to the base the change lands on.`);
  }
  if (head.problem && base.status !== "introducing") return refuse(`${head.problem}; the base "${base.ref}" holds the list. Restore it from the base and shrink that.`);
  const allowed = (key) => (head.floor ? Math.min(head.floor[key] ?? 0, base.status === "held" ? (base.baseFloor[key] ?? 0) : Infinity) : Infinity);
  const keep = {};
  const refused = [];
  for (const [key, n] of Object.entries(countsOf(readFindings(root)))) {
    if (allowed(key) > 0) keep[key] = Math.min(n, allowed(key));
    if (n > allowed(key)) refused.push(`${key} (${allowed(key)} -> ${n})`);
  }
  writeFileSync(join(root, BASELINE_REL), JSON.stringify(floorDoc(keep), null, 2) + "\n");
  const lines = [...base.lines, `${TAG} list ${head.floor ? "written, shrink only" : "SEEDED"} (${Object.keys(keep).length} entries).`];
  if (refused.length) lines.push(`${TAG} --write-baseline REFUSED ${refused.length} finding(s) above the list — the list only shrinks:`, ...refused.sort().map((k) => `  ! ${k}`));
  return { ok: refused.length === 0, lines, floor: keep };
}

function main() {
  const args = process.argv.slice(2);
  const result = args.includes("--write-baseline") ? writeBaseline() : runGate();
  if (args.includes("--report") && result.findings) {
    for (const [file, entered] of Object.entries(result.findings.places)) console.log([`  ${file}`, ...entered].join("\n      "));
    for (const [file, n] of Object.entries(result.findings.flows)) console.log(`  ${file}\n      ${n} unmarked flow(s)`);
  }
  for (const line of result.lines) (result.ok ? console.log : console.error)(line);
  process.exit(result.ok ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof ScannerError ? e.message : e);
    process.exit(2);
  }
}
