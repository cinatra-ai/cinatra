#!/usr/bin/env node
/**
 * Core puts nothing into an outside system itself (cinatra#7962, first stage; epic cinatra#7956).
 *
 * THE RULE. An agent puts something into an outside system: a step of its flow calls the tool of a
 * connector, and core carries that call. Core does not start such a write on its own.
 *
 * WHAT IT JUDGES. Files, by what they import. A tracked `.ts` or `.tsx` file under src/ and
 * packages/ (without tests) that imports a WRITER by value, or a CONTRACT as a type or a value,
 * must stand on the list with that import. Both sets are fixed below. The check does not read calls.
 * packages/sdk-extensions declares the contracts and is not read.
 *
 * THE LIST (core-outward-write-gate.recorded.json). `allowed`: files that may hold the import, each
 * with a kind and a reason. `recorded`: files on main where core writes itself, each with the issue
 * that removes it. An import that is not listed fails; a listed import that is gone fails until its
 * entry is corrected. Against the base branch (lib/floor-base-guard.mjs, CORE_OUTWARD_WRITE_BASE,
 * else the pull request's base) a new `recorded` import fails. Text: core-outward-write-gate.md.
 *
 * WHERE IT RUNS. In the root vitest suite through scripts/audit/__tests__/core-outward-write-gate.test.mjs,
 * and with `node scripts/audit/core-outward-write-gate.mjs` (`--census` prints every import found).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { isReadFile } from "./outward-call-decision-road-gate.mjs";

export const GATE = "core-outward-write";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GATE_REL = "scripts/audit/core-outward-write-gate.mjs";
export const LIST_REL = "scripts/audit/core-outward-write-gate.recorded.json";
export const KINDS = Object.freeze(["agent call", "core function", "administrator", "account mail", "hands out a client", "reads only"]);
const TAG = `[${GATE}]`;
const SDK = "packages/sdk-extensions/src";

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

/** The connector contracts that can write: their types, their capability ids and the functions that hand out a client. */
export const CONTRACTS = Object.freeze({
  EmailConnector: `${SDK}/email-connector-contract.ts`,
  EMAIL_SEND_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  resolveEmailSendProviders: "src/lib/email-send-providers.ts",
  findEmailSendProvider: "src/lib/email-send-providers.ts",
  EmailSystemProvider: `${SDK}/host-connector-services-contract.ts`,
  EMAIL_SYSTEM_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  HostWordPressContentService: `${SDK}/host-connector-services-contract.ts`,
  requireWordPressContentClient: "src/lib/connector-client-providers.ts",
  HostLinkedInConnectionService: `${SDK}/host-connector-services-contract.ts`,
  LinkedInConnectionClient: "src/lib/connector-client-providers.ts",
  resolveLinkedInConnectionClient: "src/lib/connector-client-providers.ts",
  requireLinkedInConnectionClient: "src/lib/connector-client-providers.ts",
  SocialMediaSystemProvider: `${SDK}/host-connector-services-contract.ts`,
  SOCIAL_MEDIA_SYSTEM_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  resolveSocialMediaSystem: "src/lib/social-media-system-provider.ts",
  requireSocialMediaSystem: "src/lib/social-media-system-provider.ts",
  CrmConnector: `${SDK}/crm-connector-contract.ts`,
  CRM_PROVIDER_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  lookupCrmProvider: `${SDK}/crm-provider-registry-contract.ts`,
  listCrmProviders: `${SDK}/crm-provider-registry-contract.ts`,
  PmConnector: `${SDK}/pm-connector-contract.ts`,
  PM_PROVIDER_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  lookupPmProvider: `${SDK}/pm-provider-registry-contract.ts`,
  listPmProviders: `${SDK}/pm-provider-registry-contract.ts`,
  PmWorkStore: `${SDK}/pm-work-store-contract.ts`,
  PM_WORK_STORE_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  lookupPmWorkStore: `${SDK}/pm-work-store-registry-contract.ts`,
  listPmWorkStores: `${SDK}/pm-work-store-registry-contract.ts`,
  resolvePersistedPmWorkStore: "src/lib/pm-work-store-selection.ts",
  GitHubConnectionClient: "src/lib/connector-client-providers.ts",
  resolveGitHubConnectionClient: "src/lib/connector-client-providers.ts",
  requireGitHubConnectionClient: "src/lib/connector-client-providers.ts",
});
const WATCHED = { ...CONTRACTS, ...WRITERS };

const parse = (rel, text) => ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const walk = (node, visit) => { visit(node); ts.forEachChild(node, (c) => walk(c, visit)); };

/** True when a module specifier means the file `rel`: its base name, or the package that holds it (also a subpath of the contract package). */
function means(specifier, rel) {
  const pkg = /^packages\/([^/]+)\//.exec(rel)?.[1];
  return specifier.split("/").pop() === basename(rel, ".ts") || (pkg && (specifier === `@cinatra-ai/${pkg}` || specifier === `@cinatra-ai/${pkg}/internal`));
}

/** The watched names a file imports, sorted. */
export function watchedImports(rel, text) {
  const sf = parse(rel, text);
  const found = new Set();
  const whole = []; // modules imported without names: `import * as m`, `import(...)`
  const named = new Set();
  const take = (name, typeOnly) => { if (Object.hasOwn(CONTRACTS, name) || (Object.hasOwn(WRITERS, name) && !typeOnly)) found.add(name); };
  walk(sf, (n) => {
    if (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) named.add(n.text);
    if (ts.isImportSpecifier(n)) take((n.propertyName ?? n.name).text, n.isTypeOnly || n.parent.parent.isTypeOnly);
    if (ts.isNamespaceImport(n)) whole.push([n.parent.parent.moduleSpecifier.text, n.parent.isTypeOnly]);
    if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) whole.push([n.argument.literal.text, true]);
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) whole.push([n.arguments[0].text, false]);
    if (ts.isExportDeclaration(n) && n.moduleSpecifier) {
      if (n.exportClause && ts.isNamedExports(n.exportClause)) for (const e of n.exportClause.elements) take((e.propertyName ?? e.name).text, e.isTypeOnly || n.isTypeOnly);
      else for (const [name, file] of Object.entries(WATCHED)) if (means(n.moduleSpecifier.text, file)) take(name, n.isTypeOnly);
    }
  });
  // A module taken as a whole counts for a watched name that the file also names.
  for (const [specifier, typeOnly] of whole) for (const [name, file] of Object.entries(WATCHED)) if (named.has(name) && means(specifier, file)) take(name, typeOnly);
  return [...found].sort();
}

/** Every watched name is still declared in its file, else the check cannot judge. */
function readAnchors(repoRoot) {
  for (const [name, rel] of Object.entries(WATCHED)) {
    const at = join(repoRoot, rel);
    const declared = existsSync(at) && parse(rel, readFileSync(at, "utf8")).statements.some((s) =>
      ts.isVariableStatement(s) ? s.declarationList.declarations.some((d) => d.name.getText() === name) : s.name?.text === name);
    if (!declared) throw new Error(`${rel} no longer declares \`${name}\`; correct WRITERS or CONTRACTS in ${GATE_REL}`);
  }
}

/** Every watched import of core: `<file> <name>`. */
export function scan(repoRoot = REPO_ROOT) {
  readAnchors(repoRoot);
  const out = execFileSync("git", ["ls-files", "-z", "--", "src", "packages"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const files = out.split("\0").filter((f) => f && !f.startsWith("packages/sdk-extensions/") && isReadFile(f) && existsSync(join(repoRoot, f))).sort();
  return { filesRead: files.length, imports: files.flatMap((rel) => watchedImports(rel, readFileSync(join(repoRoot, rel), "utf8")).map((name) => `${rel} ${name}`)) };
}

const isText = (v) => typeof v === "string" && v.trim() !== "";
export const keysOf = (entries) => entries.flatMap((e) => e.imports.map((name) => `${e.file} ${name}`));

export function listProblems(list) {
  if (!Array.isArray(list?.allowed) || !Array.isArray(list?.recorded)) return ["the file needs the arrays `allowed` and `recorded`"];
  const out = [];
  for (const part of ["allowed", "recorded"]) {
    list[part].forEach((e, i) => {
      if (!isText(e?.file) || !Array.isArray(e.imports) || !e.imports.length || !e.imports.every(isText)) out.push(`${part}[${i}] needs file and imports`);
      if (part === "recorded" && !/^cinatra#[1-9]\d*$/.test(e?.issue ?? "")) out.push(`${part}[${i}] names no issue (cinatra#<n>)`);
      if (part === "allowed" && (!KINDS.includes(e?.kind) || !isText(e?.reason))) out.push(`${part}[${i}] needs a kind (${KINDS.join(", ")}) and a reason`);
    });
  }
  if (out.length) return out;
  const keys = keysOf([...list.allowed, ...list.recorded]);
  return [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))].map((k) => `${k} is listed twice`);
}

/** The recorded imports the base does not hold. */
export function recordedGrowth(base, head) {
  const have = new Set(keysOf(base?.recorded ?? []));
  return keysOf(head?.recorded ?? []).filter((k) => !have.has(k)).sort();
}

/** Run the check. Returns `{ ok, lines }`; a failure starts with `[core-outward-write] FAIL`. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  const fail = (title, items) => { if (items.length) lines.push(`${TAG} FAIL — ${title}:`, ...items.map((i) => `  ${i}`)); };
  let list;
  let found;
  try {
    list = JSON.parse(readFileSync(join(repoRoot, LIST_REL), "utf8"));
    fail(`${LIST_REL} is not well formed`, listProblems(list));
    if (lines.length) return { ok: false, lines };
    found = scan(repoRoot);
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — the check cannot read what it needs: ${e?.message ?? e}`] };
  }

  const guard = compareFloorWithBase({ gate: GATE, envVar: "CORE_OUTWARD_WRITE_BASE", floorPath: LIST_REL, headFloor: list, parse: (t) => JSON.parse(t), grown: recordedGrowth, repoRoot, env });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => { const r = readFileAtBase(repoRoot, guard.ref, path); return !r.ok && r.reason.includes("is not on the base"); };
    guardOk = notOnBase(GATE_REL) && notOnBase(LIST_REL);
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);
  else lines.push(`${TAG} the base "${guard.ref}" does not hold this check yet (the change that introduces it); the list is not compared on this run.`);

  const listed = new Set(keysOf([...list.allowed, ...list.recorded]));
  const held = new Set(found.imports);
  fail("a file of core imports what writes to an outside system and is not on the list. An agent does this: a step of its flow calls the tool of the connector, and core carries that call", found.imports.filter((k) => !listed.has(k)).map((k) => `+ ${k}`));
  fail(`a listed import is gone (correct its entry in ${LIST_REL})`, [...listed].filter((k) => !held.has(k)).map((k) => `- ${k}`));
  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — files read ${found.filesRead}, files with a watched import ${new Set(found.imports.map((k) => k.split(" ")[0])).size}; allowed ${list.allowed.length}, recorded ${list.recorded.length}. See scripts/audit/core-outward-write-gate.md (cinatra#7962).`);
  return { ok, lines };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--census")) console.log(scan().imports.join("\n"));
  else {
    const r = runCheck();
    for (const l of r.lines) (r.ok ? console.log : console.error)(l);
    process.exit(r.ok ? 0 : 1);
  }
}
