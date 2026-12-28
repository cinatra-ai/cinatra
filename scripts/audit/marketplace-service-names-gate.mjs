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
const TYPES_REL = "packages/marketplace-mcp-client/src/types.ts";
const INTERFACE = "MarketplaceMcpClient";
const INPUT_TYPE = /^Marketplace\w*Input$/;
const SENDER = "callMarketplaceTool";
const TAG = `[${GATE}]`;
const WHAT_TO_DO =
  "Prices, products and the approval of an extension belong on the marketplace; core submits an extension and shows the state, the date and a link. " +
  "See scripts/audit/marketplace-service-names-gate.md";

/** Never part of what a call calls: a type, and an inner call, constructor or function, whose own calls are read for themselves. */
const isApart = (n) => ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isFunctionLike(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n));
/** Members of a function that call it. */
const CALLS_IT = new Set(["call", "apply", "bind"]);
const memberName = (n) => (ts.isPropertyAccessExpression(n) ? n.name.text : ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined);
/** Whether a call calls the sender: its name stands in the called expression, in any shape. Of a member access only the name counts, and what stands before `.call`, `.apply` or `.bind`. */
const isCalled = (n) => {
  if (ts.isIdentifier(n)) return n.text === SENDER;
  if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) return memberName(n) === SENDER || (CALLS_IT.has(memberName(n)) && isCalled(n.expression));
  return !isApart(n) && Boolean(ts.forEachChild(n, isCalled));
};

/** The names written in the three places, and what cannot be read as a name. */
function readNames(repoRoot) {
  const members = new Set();
  const services = new Set();
  const fields = new Map();
  const refused = [];
  const parse = (rel) => ts.createSourceFile(rel, readFileSync(join(repoRoot, rel), "utf8"), ts.ScriptTarget.Latest, true);
  const refuse = (node, why) => {
    const sf = node.getSourceFile();
    refused.push(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${why}`);
  };

  // A name counts as written when it is an identifier or a text in quotes.
  const writtenName = (m) => (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) ? m.name.text : undefined);
  const readFields = (owner, list) => {
    for (const f of list) {
      const name = writtenName(f);
      if (name === undefined) refuse(f, `a field of ${owner} has no written name (give each field its own name)`);
      else fields.set(owner, (fields.get(owner) ?? new Set()).add(name));
    }
  };

  const inputTypes = new Set();
  for (const s of parse(TYPES_REL).statements) {
    if (!ts.isInterfaceDeclaration(s) || !INPUT_TYPE.test(s.name.text)) continue;
    inputTypes.add(s.name.text);
    if (s.heritageClauses) refuse(s, `${s.name.text} extends another type (write its fields into its own body)`);
    readFields(s.name.text, s.members);
  }
  // A parameter names one of these types or writes its fields in place. Nothing is looked up from it.
  const readParameter = (owner, p) => {
    const { type } = p;
    if (type && ts.isTypeLiteralNode(type)) readFields(owner, type.members);
    else if (!(type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && inputTypes.has(type.typeName.text)))
      refuse(p, `a parameter of ${owner} is neither an interface Marketplace…Input of ${TYPES_REL} nor written in place (write its fields into such an interface)`);
  };

  const declared = parse(INTERFACE_REL).statements.filter((s) => ts.isInterfaceDeclaration(s) && s.name.text === INTERFACE);
  if (!declared.length) refused.push(`${INTERFACE_REL} holds no interface ${INTERFACE}`);
  for (const node of declared) {
    if (node.heritageClauses) refuse(node, `the interface ${INTERFACE} extends another type (write its functions into its own body)`);
    for (const m of node.members) {
      const name = writtenName(m);
      if (name === undefined) {
        refuse(m, `a member of ${INTERFACE} has no written name (give each function its own name)`);
        continue;
      }
      members.add(name);
      const signature = ts.isMethodSignature(m) ? m : m.type;
      if (signature && ts.isFunctionLike(signature)) for (const p of signature.parameters) readParameter(name, p);
      else refuse(m, `${name} is not written out as a function (write its parameters in ${INTERFACE})`);
    }
  }

  // One form of call is read: the sender by its plain name. Any other call of it is refused.
  const visit = (node) => {
    if (ts.isCallExpression(node) && isCalled(node.expression)) {
      const [service] = node.arguments;
      if (!ts.isIdentifier(node.expression)) refuse(node, `${SENDER} is called in another form than by its plain name (write ${SENDER}("service", …))`);
      else if (service && ts.isStringLiteralLike(service)) services.add(service.text);
      else refuse(node, `a call of ${SENDER} does not name its service (write the name out as its first argument)`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(CALLS_REL));
  return { members, services, fields, refused };
}

const isText = (v) => typeof v === "string" && v.trim() !== "";
/** Where the input fields of an entry stand: in its input type, or in place in its function. */
const ownerOf = (e) => e.input ?? e.name;
/** The input fields that an entry names. A function that has to leave records only how many it has. */
const fieldNames = (e) => (typeof e.fields === "number" ? [] : Object.keys(e.fields ?? {}));
/** The names of a list, as lines: a function of the client, a service of the marketplace, or an input field, which stands under its type, or under its function when it is written in place. */
const keys = (list) => list.flatMap((e) => [...(e.name === undefined ? [] : [`function ${e.name}`]), ...(e.service === undefined ? [] : [`service ${e.service}`]), ...fieldNames(e).map((f) => `field ${ownerOf(e)}.${f}`)]);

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
  for (const e of recorded.stays) {
    const { fields = {} } = e ?? {};
    if (fields === null || typeof fields !== "object" || Array.isArray(fields) || !Object.values(fields).every(isText)) out.push(`stays: ${JSON.stringify(e)} needs in "fields" what each field says`);
  }
  for (const e of recorded.leaving) {
    const { fields = 0 } = e ?? {};
    if (!Number.isInteger(fields) || fields < 0) out.push(`leaving: ${JSON.stringify(e)} needs in "fields" how many input fields it has`);
  }
  if (out.length) return out;
  const all = keys([...recorded.stays, ...recorded.leaving]);
  return all.filter((k, i) => all.indexOf(k) !== i).map((k) => `${k} is recorded twice`);
}

/** What has to leave can only get less, and nothing of it moves to what stays. */
function recordedGrowth(base, head) {
  const leaving = new Set(keys(base.leaving));
  // Compared by the function, wherever its fields stand. The change that brings the fields has a base that records none.
  const functionOf = (e) => e.name ?? e.service;
  const before = new Map(base.leaving.map((e) => [functionOf(e), e.fields ?? 0]));
  const hasFields = base.leaving.some((e) => e.fields !== undefined);
  const grown = hasFields ? head.leaving.filter((e) => before.has(functionOf(e)) && (e.fields ?? 0) > before.get(functionOf(e))) : [];
  return [
    ...keys(head.leaving).filter((k) => !leaving.has(k)).map((k) => `leaving ${k} (new)`),
    ...grown.map((e) => `leaving fields of ${functionOf(e)} (${before.get(functionOf(e))} before, ${e.fields} now)`),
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
  const counted = new Map(recorded.leaving.filter((e) => e.fields !== undefined).map((e) => [ownerOf(e), e.fields]));
  const written = new Set([...[...found.members].map((n) => `function ${n}`), ...[...found.services].map((n) => `service ${n}`), ...[...found.fields].filter(([owner]) => !counted.has(owner)).flatMap(([owner, names]) => [...names].map((n) => `field ${owner}.${n}`))]);
  fail("a name cannot be read", found.refused);
  const added = [...written].filter((k) => !listed.has(k)).sort();
  const isField = (k) => k.startsWith("field ");
  fail(`the marketplace client has a name that is not recorded in ${RECORDED_REL}. ${WHAT_TO_DO}`, added.filter((k) => !isField(k)).map((k) => `+ ${k}`));
  fail(
    `the marketplace client has an input field that is not recorded. Unless it carries a price, a product or a decision about an approval, record it with what it says under "fields" of its function in ${RECORDED_REL}. ${WHAT_TO_DO}`,
    added.filter(isField).map((k) => `+ ${k}`),
  );
  const compared = [...counted].map(([owner, listed]) => ({ owner, listed, now: found.fields.get(owner)?.size ?? 0 }));
  const counts = (e) => `fields of ${e.owner} (${e.listed} recorded, ${e.now} written)`;
  fail(`a function that has to leave takes a new input field. ${WHAT_TO_DO}`, compared.filter((e) => e.now > e.listed).map((e) => `+ ${counts(e)}`));
  fail(`a function that has to leave takes fewer input fields than recorded (lower "fields" in ${RECORDED_REL})`, compared.filter((e) => e.now < e.listed).map((e) => `- ${counts(e)}`));
  fail(`a recorded name is gone from the client (remove it from ${RECORDED_REL})`, [...listed].filter((k) => !written.has(k)).sort().map((k) => `- ${k}`));

  const ok = (guard.ok || introduces) && !failed;
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — functions ${found.members.size}, services ${found.services.size}, input fields ${[...found.fields.values()].reduce((n, names) => n + names.size, 0)}, names that have to leave ${keys(recorded.leaving).length}.`);
  return { ok, lines };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = runCheck({ repoRoot: join(dirname(fileURLToPath(import.meta.url)), "..", ".."), env: process.env });
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}
