#!/usr/bin/env node
/**
 * Core talks to the marketplace only through a recorded list of names
 * (cinatra#7998). What it reads, what it refuses, what it does not read and what
 * to do when it fails: scripts/audit/marketplace-service-names-gate.md.
 *
 * It runs in the root vitest suite through its test of record
 * (scripts/audit/__tests__/marketplace-service-names-gate.test.mjs) and on its
 * own: `node scripts/audit/marketplace-service-names-gate.mjs`.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { compareFloorWithBase, introducesList, isPermitReason } from "./lib/floor-base-guard.mjs";

const GATE = "marketplace-service-names";
const GATE_REL = "scripts/audit/marketplace-service-names-gate.mjs";
const RECORDED_REL = "scripts/audit/marketplace-service-names-gate.recorded.json";
const INTERFACE_REL = "packages/marketplace-mcp-client/src/client.ts";
const CALLS_REL = "packages/marketplace-mcp-client/src/http-client.ts";
const INTERFACE = "MarketplaceMcpClient";
const SENDER = "callMarketplaceTool";
const TAG = `[${GATE}]`;
const WHAT_TO_DO =
  "Prices, products and the approval of an extension belong on the marketplace; core submits an extension and shows the state, the date and a link. " +
  "See scripts/audit/marketplace-service-names-gate.md";

/** What can stand around the function in a call: `f!(…)`, `(f)(…)`, `(f as T)(…)`, `(f satisfies T)(…)`. */
const isWrap = (n) => ts.isNonNullExpression(n) || ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n);

/** The names written in the two places, and what cannot be read as a name. */
function readNames(repoRoot) {
  const members = new Set();
  const services = new Set();
  const refused = [];
  const parse = (rel) => ts.createSourceFile(rel, readFileSync(join(repoRoot, rel), "utf8"), ts.ScriptTarget.Latest, true);
  const refuse = (node, why) => {
    const sf = node.getSourceFile();
    refused.push(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${why}`);
  };

  const declared = parse(INTERFACE_REL).statements.filter((s) => ts.isInterfaceDeclaration(s) && s.name.text === INTERFACE);
  if (!declared.length) refused.push(`${INTERFACE_REL} holds no interface ${INTERFACE}`);
  for (const node of declared) {
    if (node.heritageClauses) refuse(node, `the interface ${INTERFACE} extends another type (write its functions into its own body)`);
    for (const m of node.members) {
      if (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) members.add(m.name.text);
      else refuse(m, `a member of ${INTERFACE} has no written name (give each function its own name)`);
    }
  }

  // Every use of the sender is its declaration, an import under its own name, a type, or a call that names its service.
  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === SENDER) readUse(node);
    ts.forEachChild(node, visit);
  };
  const readUse = (node) => {
    const { parent } = node;
    if (ts.isTypeQueryNode(parent)) return;
    if (ts.isImportSpecifier(parent) && parent.name === node) return;
    if ((ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent)) && parent.name === node) return;
    let callee = node;
    while (isWrap(callee.parent)) callee = callee.parent;
    const call = callee.parent;
    if (!ts.isCallExpression(call) || call.expression !== callee) {
      refuse(node, `${SENDER} is used in another way than by calling it (call it where the service is named)`);
      return;
    }
    const [service] = call.arguments;
    if (service && ts.isStringLiteralLike(service)) services.add(service.text);
    else refuse(node, `a call of ${SENDER} does not name its service (write the name out as its first argument)`);
  };
  visit(parse(CALLS_REL));
  return { members, services, refused };
}

const isText = (v) => typeof v === "string" && v.trim() !== "";
/** The names of a list, as lines: a function of the client, or a service of the marketplace. */
const keys = (list) => list.flatMap((e) => [...(e.name === undefined ? [] : [`function ${e.name}`]), ...(e.service === undefined ? [] : [`service ${e.service}`])]);

const NEEDS_LISTS = 'it needs the lists "stays" and "leaving"';
const hasLists = (recorded) => Array.isArray(recorded?.stays) && Array.isArray(recorded?.leaving);

function recordProblems(recorded) {
  if (!hasLists(recorded)) return [NEEDS_LISTS];
  const out = [];
  const entry = (e, list, ok, needs) => {
    const named = [e?.name, e?.service].filter((v) => v !== undefined);
    if (!named.length || !named.every(isText) || !ok) out.push(`${list}: ${JSON.stringify(e)} needs a name or a service, and ${needs}`);
  };
  for (const e of recorded.stays) entry(e, "stays", isPermitReason(e?.reason), "a reason that says why core needs it");
  for (const e of recorded.leaving) entry(e, "leaving", /^cinatra#\d+$/.test(e?.issue ?? ""), "the issue that removes it (cinatra#123)");
  if (out.length) return out;
  const all = keys([...recorded.stays, ...recorded.leaving]);
  return all.filter((k, i) => all.indexOf(k) !== i).map((k) => `${k} is recorded twice`);
}

/** What has to leave can only get less, and nothing of it moves to what stays. */
function recordedGrowth(base, head) {
  const leaving = new Set(keys(base.leaving));
  return [
    ...keys(head.leaving).filter((k) => !leaving.has(k)).map((k) => `leaving ${k} (new)`),
    ...keys(head.stays).filter((k) => leaving.has(k)).map((k) => `stays ${k} (moved from what has to leave)`),
  ].sort();
}

/** Run the check. Returns `{ ok, lines }`; a failure line starts with the tag and `FAIL`. */
export function runCheck({ repoRoot, env }) {
  const lines = [];
  let failed = false;
  const fail = (title, items) => {
    if (!items.length) return;
    failed = true;
    lines.push(`${TAG} FAIL — ${title}:`, ...items.map((i) => `  ${i}`));
  };
  let recorded;
  let found;
  try {
    recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
    found = readNames(repoRoot);
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — a file cannot be read (never a pass): ${e?.message ?? e}`] };
  }
  const problems = recordProblems(recorded);
  if (problems.length) {
    fail(`${RECORDED_REL} is not well formed`, problems);
    return { ok: false, lines };
  }

  const guard = compareFloorWithBase({
    gate: GATE,
    envVar: "MARKETPLACE_SERVICE_NAMES_BASE",
    floorPath: RECORDED_REL,
    headFloor: recorded,
    parse: (text) => {
      // Only the lists are asked for, so a later change can ask more of an entry than the base did.
      const base = JSON.parse(text);
      if (!hasLists(base)) throw new Error(NEEDS_LISTS);
      return base;
    },
    grown: recordedGrowth,
    repoRoot,
    env,
  });
  // Only the change that brings the check has a base with neither the check nor its record.
  const introduces = guard.status === "unreadable" && Boolean(guard.ref) && introducesList(repoRoot, guard.ref, { list: RECORDED_REL, script: GATE_REL });
  if (introduces) lines.push(`${TAG} floor base guard: the base "${guard.ref}" does not hold this check yet, so the record is not compared.`);
  else lines.push(...guard.lines);

  const listed = new Set(keys([...recorded.stays, ...recorded.leaving]));
  const written = new Set([...[...found.members].map((n) => `function ${n}`), ...[...found.services].map((n) => `service ${n}`)]);
  fail("a name cannot be read", found.refused);
  fail(`the marketplace client has a name that is not recorded in ${RECORDED_REL}. ${WHAT_TO_DO}`, [...written].filter((k) => !listed.has(k)).sort().map((k) => `+ ${k}`));
  fail(`a recorded name is gone from the client (remove it from ${RECORDED_REL})`, [...listed].filter((k) => !written.has(k)).sort().map((k) => `- ${k}`));

  const ok = (guard.ok || introduces) && !failed;
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — functions ${found.members.size}, services ${found.services.size}, names that have to leave ${keys(recorded.leaving).length}.`);
  return { ok, lines };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = runCheck({ repoRoot: join(dirname(fileURLToPath(import.meta.url)), "..", ".."), env: process.env });
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}
