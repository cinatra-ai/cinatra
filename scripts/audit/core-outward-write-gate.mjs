#!/usr/bin/env node
/**
 * Core puts nothing into an outside system itself (cinatra#7962, first stage; epic cinatra#7956).
 *
 * THE RULE. An agent puts something into an outside system: a step of its flow calls the
 * tool of a connector. Core asks the person, checks the right and the recorded decision,
 * and carries the call that the step makes. Core does not start such a call on its own,
 * from a background job, a server action or a helper.
 *
 * WHAT IT READS. Tracked `.ts` and `.tsx` files under src/ and packages/, without tests,
 * parsed with the TypeScript parser. Two kinds of use, no words:
 *   (1) WRITERS: the functions of core that write outside. Every use of one as a value
 *       counts (a call, a hand-over, a shorthand property), also under an import's or a
 *       destructuring's other name. A use inside a writer's own body does not count: its
 *       callers are judged instead.
 *   (2) CONTRACTS: the writing members of the connector contracts. A call of such a
 *       member counts in a file that names the contract (its type, a function that hands
 *       out its client, or its capability id).
 * Both sets are fixed below. Each is anchored: a writer that its file no longer declares,
 * or a contract that no longer has a member, fails the check.
 *
 * THE LISTS (core-outward-write-gate.recorded.json). `roads`: the uses that are fine, each
 * with its kind and a reason. `recorded`: the places on main where core writes itself,
 * each with the issue that removes it. The key is file, function and write; `count` is the
 * number of uses (1 when absent). A use on none of the lists fails, a further use in a
 * listed function fails, a listed use that is gone fails until its entry is removed. Against
 * the base branch (lib/floor-base-guard.mjs, CORE_OUTWARD_WRITE_BASE, else the pull
 * request's base) a new `recorded` entry or a higher count fails. A new road is a reviewed
 * change of the list.
 *
 * What is read and refused, with an example for each, and the limits:
 * scripts/audit/core-outward-write-gate.md.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test of record
 * scripts/audit/__tests__/core-outward-write-gate.test.mjs, and on its own with
 * `node scripts/audit/core-outward-write-gate.mjs` (`--census` prints every use found).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { isReadFile } from "./outward-call-decision-road-gate.mjs";

export const GATE = "core-outward-write";
export const ISSUE = "cinatra#7962";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GATE_REL = "scripts/audit/core-outward-write-gate.mjs";
export const LIST_REL = "scripts/audit/core-outward-write-gate.recorded.json";
export const BASE_VAR = "CORE_OUTWARD_WRITE_BASE";
export const ROAD_KINDS = Object.freeze(["agent call", "tool list", "administrator", "account mail"]);
const TAG = `[${GATE}]`;

/** The functions of core that write to an outside system, each with the file that declares it. */
export const WRITERS = Object.freeze({
  invokeConnectorInstanceTool: "src/lib/connector-instance-invoker.ts",
  callConnectorInstanceMcpTool: "src/lib/connector-instance-mcp-transport.ts",
  sendPlatformEmail: "src/lib/email-system.ts",
  sendEmailThroughSystem: "src/lib/email-system.ts",
  syncRunTriggerPmTask: "src/lib/pm-integration-providers.ts",
  deleteRunTriggerPmTask: "src/lib/pm-integration-providers.ts",
  pushSkillStoreToGitHub: "packages/skills/src/github.ts",
  deliverOutbound: "packages/webhooks/src/outbound.ts",
});

const SDK = "packages/sdk-extensions/src";
/**
 * The connector contracts with their writing members. `type` in `file` declares them; a file names
 * the contract when it holds the type or one of `names` as an identifier (a function that hands out
 * the client, the constant of the capability id) or `id` as a text.
 */
export const CONTRACTS = Object.freeze([
  { type: "EmailConnector", file: `${SDK}/email-connector-contract.ts`, id: "email-send", names: ["EMAIL_SEND_CAPABILITY", "resolveEmailSendProviders", "findEmailSendProvider"], writes: ["send"] },
  { type: "EmailSystemProvider", file: `${SDK}/host-connector-services-contract.ts`, id: "email-system", names: ["EMAIL_SYSTEM_CAPABILITY"], writes: ["sendEmail"] },
  { type: "HostWordPressContentService", file: `${SDK}/host-connector-services-contract.ts`, id: "@cinatra-ai/host:wordpress-content", names: ["requireWordPressContentClient", "resolveWordPressContentClient"], writes: ["createDraft", "deletePost", "uploadMedia", "updateDraftMeta", "updatePost"] },
  { type: "HostLinkedInConnectionService", file: `${SDK}/host-connector-services-contract.ts`, id: "@cinatra-ai/host:linkedin-connection", names: ["LinkedInConnectionClient", "requireLinkedInConnectionClient", "resolveLinkedInConnectionClient"], writes: ["publishPost"] },
  { type: "SocialMediaSystemProvider", file: `${SDK}/host-connector-services-contract.ts`, id: "social-media-system", names: ["SOCIAL_MEDIA_SYSTEM_CAPABILITY", "requireSocialMediaSystem", "resolveSocialMediaSystem"], writes: ["publishPost"] },
  { type: "CrmConnector", file: `${SDK}/crm-connector-contract.ts`, id: "crm-provider", names: ["CRM_PROVIDER_CAPABILITY", "lookupCrmProvider", "listCrmProviders"], writes: ["createContact", "updateContact", "createAccount", "updateAccount", "createList", "addListMember", "removeListMember"] },
  { type: "PmConnector", file: `${SDK}/pm-connector-contract.ts`, id: "pm-provider", names: ["PM_PROVIDER_CAPABILITY", "lookupPmProvider", "listPmProviders"], writes: ["upsertTriggerTask", "deleteTriggerTask"] },
  { type: "PmWorkStore", file: `${SDK}/pm-work-store-contract.ts`, id: "pm-work-store", names: ["PM_WORK_STORE_CAPABILITY", "lookupPmWorkStore", "listPmWorkStores", "resolvePersistedPmWorkStore"], writes: ["createWorkItem", "updateWorkItem", "closeWorkItem", "addComment"] },
  { type: "RepositoryClient", file: "src/lib/connector-client-providers.ts", id: "@cinatra-ai/host:github-connection", names: ["GitHubConnectionClient", "requireGitHubConnectionClient", "resolveGitHubConnectionClient", "getGitHubOctokit"], writes: ["createBlob", "createTree", "createCommit", "updateRef"] },
]);

export class ScannerError extends Error {}

// ---------------------------------------------------------------------------
// ONE FILE

const parse = (rel, text) => ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

function unwrap(n) {
  while (n && (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n))) n = n.expression;
  return n;
}

const keyText = (n) => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : null);

const isFunctionLike = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isConstructorDeclaration(n);

/** The outermost function a node stands in, with the names of what holds it: `f`, or `TABLE.[JOBS.X].handle` for a method in a table. */
function unitOf(node) {
  const chain = [];
  for (let p = node.parent; p; p = p.parent) chain.unshift(p);
  const parts = [];
  for (const p of chain) {
    if (p.name && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isClassDeclaration(p) || ts.isPropertyDeclaration(p) || isFunctionLike(p))) parts.push(p.name.getText());
    if (isFunctionLike(p)) break;
  }
  return parts.join(".") || "(module)";
}

/** True inside the body of a writer: a top-level function of the file that declares it. */
function insideWriter(rel, node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) && p.name && ts.isSourceFile(p.parent) && WRITERS[p.name.text] === rel) return true;
  }
  return false;
}

/** True when an identifier is a value in use: no declaration, no import name, no key, no type. An export under another name is a use, for its importers no longer name the writer. */
function isValueUse(id) {
  const p = id.parent;
  if (ts.isExportSpecifier(p)) return p.propertyName === id;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
  if (ts.isBindingElement(p) && (p.name === id || p.propertyName === id)) return false;
  if (ts.isShorthandPropertyAssignment(p) || ts.isPropertyAccessExpression(p)) return true;
  return p.name !== id && !ts.isTypeNode(p) && !ts.isQualifiedName(p);
}

/** Every outward write a file holds: `[{ file, unit, write, line }]`. */
export function readFile(rel, text) {
  const sf = parse(rel, text);
  const uses = [];
  const add = (node, write) => {
    if (!insideWriter(rel, node)) uses.push({ file: rel, unit: unitOf(node), write, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
  };

  // What the file calls things: another name of a writer, something of its own under a writer's name, the contracts it names.
  const local = new Map(Object.keys(WRITERS).map((w) => [w, w]));
  const own = new Set();
  const named = new Set();
  walk(sf, (n) => {
    if (ts.isImportSpecifier(n) || ts.isBindingElement(n)) {
      const from = keyText(n.propertyName);
      if (from && Object.hasOwn(WRITERS, from) && ts.isIdentifier(n.name)) local.set(n.name.text, from);
    }
    if ((ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n) || ts.isParameter(n)) && n.name && ts.isIdentifier(n.name) && WRITERS[n.name.text] !== rel) own.add(n.name.text);
    const word = keyText(n);
    if (word) for (const c of CONTRACTS) if (ts.isIdentifier(n) ? c.type === word || c.names.includes(word) : c.id === word) named.add(c);
  });
  const writes = new Set([...named].flatMap((c) => c.writes));

  walk(sf, (n) => {
    if (ts.isIdentifier(n) && isValueUse(n)) {
      if (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) {
        if (Object.hasOwn(WRITERS, n.text)) add(n, n.text);
      } else if (local.has(n.text) && !own.has(n.text)) add(n, local.get(n.text));
    }
    if (!writes.size) return;
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression);
      const member = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isElementAccessExpression(callee) ? keyText(callee.argumentExpression) : null;
      if (member && writes.has(member)) add(callee, `.${member}`);
    }
    // `const { createWorkItem } = store`: the member leaves its client under a name of the file.
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const member = keyText(n.propertyName ?? n.name);
      if (member && writes.has(member)) add(n, `.${member}`);
    }
  });
  return uses;
}

// ---------------------------------------------------------------------------
// THE TREE

function readAnchor(repoRoot, rel, name) {
  try {
    return parse(rel, readFileSync(join(repoRoot, rel), "utf8"));
  } catch {
    throw new ScannerError(`${rel} cannot be read, and the check looks for \`${name}\` there; correct ${GATE_REL}`);
  }
}

/** Each writer is declared in its file and each contract still has its writing members, else the check cannot judge. */
function readAnchors(repoRoot) {
  for (const [fn, rel] of Object.entries(WRITERS)) {
    const sf = readAnchor(repoRoot, rel, fn);
    if (!sf.statements.some((s) => ts.isFunctionDeclaration(s) && s.name?.text === fn)) throw new ScannerError(`${rel} no longer declares \`${fn}\`; correct WRITERS in ${GATE_REL}`);
  }
  for (const c of CONTRACTS) {
    const sf = readAnchor(repoRoot, c.file, c.type);
    const decl = sf.statements.find((s) => (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) && s.name.text === c.type);
    const members = new Set();
    if (decl) walk(decl, (n) => { if (ts.isMethodSignature(n) || ts.isPropertySignature(n)) members.add(keyText(n.name)); });
    const gone = c.writes.filter((w) => !members.has(w));
    if (gone.length) throw new ScannerError(`${c.file}: \`${c.type}\` no longer has ${gone.map((w) => `\`${w}\``).join(", ")}; correct CONTRACTS in ${GATE_REL}`);
  }
}

/** Every outward write in core. */
export function scan(repoRoot = REPO_ROOT) {
  readAnchors(repoRoot);
  const out = execFileSync("git", ["ls-files", "-z", "--", "src", "packages"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const files = out.split("\0").filter((f) => f && isReadFile(f) && existsSync(join(repoRoot, f))).sort();
  const hints = [...Object.keys(WRITERS), ...CONTRACTS.flatMap((c) => [c.type, c.id, ...c.names])];
  const uses = [];
  for (const rel of files) {
    const text = readFileSync(join(repoRoot, rel), "utf8");
    if (hints.some((h) => text.includes(h))) uses.push(...readFile(rel, text));
  }
  return { uses, filesRead: files.length };
}

// ---------------------------------------------------------------------------
// THE LISTS

export const keyOf = (e) => `${e.file} ${e.unit} ${e.write}`;
export const countOf = (e) => e.count ?? 1;
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v.trim() !== "";

export function listProblems(list) {
  if (!isPlainObject(list) || !Array.isArray(list.roads) || !Array.isArray(list.recorded)) return ["the file needs the arrays `roads` and `recorded`"];
  const out = [];
  const seen = new Set();
  for (const name of ["roads", "recorded"]) {
    list[name].forEach((e, i) => {
      const at = `${name}[${i}]`;
      if (!isPlainObject(e) || !["file", "unit", "write"].every((k) => isText(e[k]))) { out.push(`${at} needs file, unit and write`); return; }
      if (e.count !== undefined && (!Number.isInteger(e.count) || e.count < 1)) out.push(`${at} has a count that is no whole number of 1 or more`);
      if (name === "recorded" && !/^cinatra#[1-9]\d*$/.test(e.issue ?? "")) out.push(`${at} names no issue (cinatra#<n>)`);
      if (name === "roads" && !ROAD_KINDS.includes(e.kind)) out.push(`${at} names no kind of road (${ROAD_KINDS.join(", ")})`);
      if (name === "roads" && !isText(e.reason)) out.push(`${at} gives no reason`);
      if (seen.has(keyOf(e))) out.push(`${at} lists ${keyOf(e)} a second time`);
      seen.add(keyOf(e));
    });
  }
  return out;
}

/** The growth of `recorded` against the base's copy: an entry the base does not hold, or a higher count. */
export function recordedGrowth(base, head) {
  const have = new Map((base?.recorded ?? []).map((e) => [keyOf(e), countOf(e)]));
  return (head?.recorded ?? []).filter((e) => countOf(e) > (have.get(keyOf(e)) ?? 0)).map((e) => `${keyOf(e)} (${have.get(keyOf(e)) ?? 0} -> ${countOf(e)})`).sort();
}

const WHAT_TO_DO = "An agent does this: a step of its flow calls the tool of the connector, and core carries that call";

/** Run the check. Returns `{ ok, lines }`; a failure starts with `[core-outward-write] FAIL`. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  const fail = (title, items) => { if (items.length) lines.push(`${TAG} FAIL — ${title}:`, ...items.map((i) => `  ${i}`)); };
  let list;
  try {
    list = JSON.parse(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${LIST_REL} cannot be read: ${e?.message ?? e}`] };
  }
  fail(`${LIST_REL} is not well formed`, listProblems(list));
  if (lines.length) return { ok: false, lines };

  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: list, parse: (t) => JSON.parse(t), grown: recordedGrowth, repoRoot, env });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => { const r = readFileAtBase(repoRoot, guard.ref, path); return !r.ok && r.reason.includes("is not on the base"); };
    guardOk = notOnBase(GATE_REL) && notOnBase(LIST_REL);
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);
  else lines.push(`${TAG} the base "${guard.ref}" does not hold this check yet (the change that introduces it); the list is not compared on this run.`);

  let found;
  try {
    found = scan(repoRoot);
  } catch (e) {
    return { ok: false, lines: [...lines, `${TAG} FAIL — scanner error: ${e?.message ?? e}`] };
  }
  const uses = new Map();
  for (const u of found.uses) (uses.get(keyOf(u)) ?? uses.set(keyOf(u), []).get(keyOf(u))).push(u.line);
  const listed = new Map([...list.roads, ...list.recorded].map((e) => [keyOf(e), countOf(e)]));
  const entries = [...uses];
  fail(`core writes to an outside system itself, in a place that is on none of the lists. ${WHAT_TO_DO}`, entries.filter(([k]) => !listed.has(k)).map(([k, at]) => `+ ${k} (line ${at.join(", ")})`));
  fail(`a listed place writes to an outside system more often than its entry says. ${WHAT_TO_DO}`, entries.filter(([k, at]) => listed.has(k) && at.length > listed.get(k)).map(([k, at]) => `+ ${k}: ${at.length} uses, listed ${listed.get(k)} (line ${at.join(", ")})`));
  fail(`a listed place is gone or has fewer uses (remove its entry from ${LIST_REL} or lower its count)`, [...listed].filter(([k, n]) => (uses.get(k)?.length ?? 0) < n).map(([k, n]) => `- ${k}: ${uses.get(k)?.length ?? 0} uses, listed ${n}`));

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — files read ${found.filesRead}, outward writes ${found.uses.length}; roads ${list.roads.length}, recorded ${list.recorded.length}. See scripts/audit/core-outward-write-gate.md (${ISSUE}).`);
  return { ok, lines };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--census")) {
    for (const u of scan().uses) console.log(`${keyOf(u)} (line ${u.line})`);
  } else {
    const r = runCheck();
    for (const l of r.lines) (r.ok ? console.log : console.error)(l);
    process.exit(r.ok ? 0 : 1);
  }
}
