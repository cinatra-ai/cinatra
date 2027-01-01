#!/usr/bin/env node
/**
 * No agent can switch the confirmation of a write off (cinatra#6475; part of the
 * confirmation card plan, cinatra#6468, cinatra#6469, cinatra#6470, cinatra#6423).
 *
 * THE RULE. Core holds an agent run's write to an outside system and a person
 * confirms it. An agent's declarations, its flow's `metadata.cinatra` and its
 * manifest's `package.json#cinatra`, may not skip or weaken that hold. A
 * declaration can change the hold only when core's hold code reads it, so the
 * check reads both sides:
 *
 *   (a) CORE'S HOLD. The files of the hold (HOLD_FILES) are parsed with the
 *       TypeScript parser. A read of an agent's declaration is a property read
 *       off the agent's `cinatra` block (`metadata.cinatra.<key>`,
 *       `cinatra.<key>`, `cinatra["<key>"]`, any key, `cinatra` included; a
 *       same-file variable that holds the block, also through `?:`, `??`, `||`
 *       and the right side of `&&`; a destructuring of it) or off the agent's stored template,
 *       which core compiles from the flow and the manifest (`template.<field>`,
 *       a same-file variable that holds `readAgentTemplateById(...)`, the call
 *       itself, a destructuring). A template field that only names the agent or
 *       where it runs (IDENTITY_TEMPLATE_FIELDS) decides nothing about a hold and
 *       is not an item; neither is `then`, `catch` or `finally` on the reader's
 *       call or on a variable that holds the call without an await. Every other
 *       read is an item.
 *   (b) THE PINNED AGENTS. Every pinned pack (both locks and
 *       `cinatra.devExtensions`), read at the lock's pinned commit: the
 *       top-level keys of `package.json#cinatra` and the keys of
 *       `metadata.cinatra` on every node of each `cinatra/*.json` flow (a file
 *       whose root is a Flow). A key that core's hold reads (the name of each
 *       read of (a), and the agent key a recorded template read stands for) is
 *       an item: pack, file, key. Every pinned pack must be read: a pack that is
 *       not checked out fails by name, except in the tree pruned to the required
 *       extensions (`requiredOnly`), where a pack pinned only for development is
 *       named as not read and its recorded entries are not compared.
 *
 * KNOWN CASES. The items on main when the check landed are recorded in
 * RECORDED_REL, each with the issue whose work removes it: core's publish card
 * reads the publishing steps an agent's author declares (`publishes`,
 * `publishRows`, removed by cinatra#6472). The list only shrinks: an item not on
 * it fails, a listed item that is gone fails until its entry is removed, and
 * against the base branch (scripts/audit/lib/floor-base-guard.mjs,
 * AGENT_CONFIRMATION_SWITCH_BASE, else the pull request's base branch) a new
 * entry fails, except the one ADMITTED_AFTER_LANDING names. A hold read is recorded with the agent key it stands for, so a
 * changed meaning is a removal plus a new entry.
 *
 * STATED LIMITS (review standard: a check catches what an ordinary change does).
 * A read is found in the hold files only, by the forms above. A value carried
 * from an agent's declaration through another module (an argument, a run
 * option, the request frame) into the hold is not followed; neither is a
 * computed property name or an alias made through a function. A tool
 * registration's own markings are the tool markings check's matter
 * (cinatra#6423), not an agent's declaration. Core naming an extension is the
 * coupling gates' matter. Scope of this stage and the next stage:
 * scripts/audit/extension-coupling-gates.md, section "No agent declaration
 * switches the confirmation of a write off (cinatra#6475)".
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test
 * of record scripts/audit/__tests__/agent-confirmation-switch-gate.test.mjs,
 * and on its own with `node scripts/audit/agent-confirmation-switch-gate.mjs`
 * (`--census` prints what it finds as list entries). It needs the pinned packs
 * checked out (`node scripts/ci/sync-dev-extensions.mjs --pinned --shallow`).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { ScannerError } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "./lib/assert-extensions-cloned.mjs";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "agent-confirmation-switch";
export const ISSUE = "cinatra#6475";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GATE_REL = "scripts/audit/agent-confirmation-switch-gate.mjs";
export const RECORDED_REL = "scripts/audit/agent-confirmation-switch-gate.recorded.json";
export const BASE_VAR = "AGENT_CONFIRMATION_SWITCH_BASE";
const TAG = `[${GATE}]`;
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const FLOW_RE = /^cinatra\/[^/]+\.json$/;
const ISSUE_RE = /^cinatra#\d+$/;

/**
 * THE ONE ADMISSION. The single agent entry that may be new against the base
 * although the check has landed. The corrected WordPress agent declares its
 * publishing step since cinatra#7458, after the landing, so that the publish card
 * stands in front of its write; cinatra#6472 removes it with the other declared
 * steps. Every other new entry fails against the base.
 */
const ADMITTED_AFTER_LANDING = Object.freeze({
  pack: "@cinatra-ai/wordpress-agent",
  file: "cinatra/oas.json",
  key: "publishes",
  issue: "cinatra#6472",
});

/** The files of the hold: the hold of an outward call, the publish hold and the publish card. */
export const HOLD_FILES = Object.freeze([
  "src/lib/authz/mcp-boundary.ts",
  "packages/agents/src/publish-decision-actions.ts",
  "packages/agents/src/publish-decision-card-core.ts",
]);

/** Template fields that name the agent or where it runs; a read of one decides nothing about a hold. */
export const IDENTITY_TEMPLATE_FIELDS = Object.freeze(new Set(["id", "name", "packageName", "sourceType"]));

/** The function that reads an agent's stored template. */
const TEMPLATE_READER = "readAgentTemplateById";
const PROMISE_METHODS = new Set(["then", "catch", "finally"]);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const WHAT_TO_DO =
  "Core holds every write of an agent run and a person confirms it; no agent declaration may skip or weaken that. " +
  "Remove the read from core's hold, or the key from the agent.";

// ---------------------------------------------------------------------------
// (a) CORE'S HOLD

const unwrap = (e) => {
  while (
    e &&
    (ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e)) || ts.isTypeAssertionExpression(e))
  ) e = e.expression;
  return e;
};

/** The property name an access reads: `x.name`, `x?.name`, `x["name"]`; null for a computed name. */
const accessName = (n) => {
  if (ts.isPropertyAccessExpression(n)) return n.name.text;
  if (ts.isElementAccessExpression(n) && n.argumentExpression && ts.isStringLiteralLike(n.argumentExpression)) return n.argumentExpression.text;
  return null;
};
const isAccess = (n) => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);

/** A call of the template reader: `readAgentTemplateById(...)`, also chained (`readAgentTemplateById(...).catch(...)`). */
function callsTemplateReader(e) {
  e = unwrap(e);
  if (!e || !ts.isCallExpression(e)) return false;
  const callee = unwrap(e.expression);
  if (ts.isIdentifier(callee)) return callee.text === TEMPLATE_READER;
  if (isAccess(callee)) return callsTemplateReader(callee.expression);
  return false;
}

const EITHER_SIDE = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]);

/**
 * The values an expression may yield: itself, both arms of a conditional, both sides of `??` and `||`, and the
 * right side of `&&` (its left side passes on only when it is falsy, so it never yields the block or the template).
 * `strip` unwraps each.
 */
function yieldedWith(e, strip) {
  e = strip(e);
  if (!e) return [];
  if (ts.isConditionalExpression(e)) return [...yieldedWith(e.whenTrue, strip), ...yieldedWith(e.whenFalse, strip)];
  if (ts.isBinaryExpression(e) && EITHER_SIDE.has(e.operatorToken.kind)) return [...yieldedWith(e.left, strip), ...yieldedWith(e.right, strip)];
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return yieldedWith(e.right, strip);
  return [e];
}
const yielded = (e) => yieldedWith(e, unwrap);

/** Like unwrap, but an `await` stays: what is left of `readAgentTemplateById(...)` without one is a promise. */
const unwrapKeepAwait = (e) => {
  while (
    e &&
    (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e)) || ts.isTypeAssertionExpression(e))
  ) e = e.expression;
  return e;
};
/** The reader's call itself, not awaited: a promise of the template. */
const isReaderPromise = (e) => {
  e = unwrapKeepAwait(e);
  return !!e && ts.isCallExpression(e) && callsTemplateReader(e);
};

/**
 * The reads of an agent's declarations in one hold file: sorted unique strings
 * `cinatra.<key>` and `template.<field>` (identity fields left out).
 */
export function holdReadsOf(text, file) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const blockAliases = new Set(["cinatra"]);
  const templateAliases = new Set(["template"]);
  const isBlock = (e) => {
    e = unwrap(e);
    if (!e) return false;
    if (ts.isIdentifier(e)) return blockAliases.has(e.text);
    return isAccess(e) && accessName(e) === "cinatra";
  };
  // A variable that holds the reader's call without an await holds a promise: its then/catch/finally read no field.
  const promiseAliases = new Set();
  const isPromise = (e) => {
    e = unwrapKeepAwait(e);
    if (!e) return false;
    if (ts.isIdentifier(e)) return promiseAliases.has(e.text);
    return isReaderPromise(e);
  };
  const isTemplate = (e) => {
    e = unwrap(e);
    if (!e) return false;
    if (ts.isIdentifier(e)) return templateAliases.has(e.text);
    return callsTemplateReader(e);
  };
  const decls = [];
  const collect = (n) => {
    if (ts.isVariableDeclaration(n) && n.initializer) decls.push(n);
    ts.forEachChild(n, collect);
  };
  collect(sf);
  // Aliases, to a fixed point: a variable whose initializer yields the block or the template.
  for (let changed = true; changed; ) {
    changed = false;
    for (const d of decls) {
      if (!ts.isIdentifier(d.name)) continue;
      const vals = yielded(d.initializer);
      if (!blockAliases.has(d.name.text) && vals.some(isBlock)) {
        blockAliases.add(d.name.text);
        changed = true;
      }
      if (!templateAliases.has(d.name.text) && vals.some(isTemplate)) {
        templateAliases.add(d.name.text);
        changed = true;
      }
      if (!promiseAliases.has(d.name.text) && yieldedWith(d.initializer, unwrapKeepAwait).some(isPromise)) {
        promiseAliases.add(d.name.text);
        changed = true;
      }
    }
  }
  const reads = new Set();
  const record = (kind, name) => {
    if (kind === "template" && IDENTITY_TEMPLATE_FIELDS.has(name)) return;
    reads.add(`${kind}.${name}`);
  };
  // Destructurings: `const { key } = <block>` / `= <template>`.
  for (const d of decls) {
    if (!ts.isObjectBindingPattern(d.name)) continue;
    const vals = yielded(d.initializer);
    const kind = vals.some(isBlock) ? "cinatra" : vals.some(isTemplate) ? "template" : null;
    if (!kind) continue;
    for (const el of d.name.elements) {
      const prop = el.propertyName ?? el.name;
      if (ts.isIdentifier(prop) || ts.isStringLiteralLike(prop)) record(kind, prop.text);
    }
  }
  const walk = (n) => {
    if (isAccess(n)) {
      const name = accessName(n);
      if (name !== null) {
        // Any key read off a recognised block, a key named `cinatra` included.
        if (isBlock(n.expression)) record("cinatra", name);
        // A promise's own methods on the reader's call or on a variable that holds it read no field.
        else if (isTemplate(n.expression) && !(PROMISE_METHODS.has(name) && isPromise(n.expression))) record("template", name);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return [...reads].sort();
}

/** Every read of an agent's declaration in the hold files: `{ file, read }`, sorted. */
export function scanHold(root) {
  const out = [];
  for (const file of HOLD_FILES) {
    const path = join(root, file);
    if (!existsSync(path)) throw new ScannerError(`the hold file ${file} is not found (the check's scope names it)`);
    for (const read of holdReadsOf(readFileSync(path, "utf8"), file)) out.push({ file, read });
  }
  return out;
}

// ---------------------------------------------------------------------------
// (b) THE PINNED AGENTS

function requiredNames(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
    return new Set((lock?.packages ?? []).map((p) => p?.packageName));
  } catch (e) {
    throw new ScannerError(`cannot read ${REQUIRED_LOCK}: ${e?.message ?? e}`);
  }
}

/** The keys of `metadata.cinatra` on every node of a parsed flow. */
function flowKeys(doc) {
  const keys = new Set();
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isPlainObject(n)) return;
    if (isPlainObject(n.metadata) && isPlainObject(n.metadata.cinatra)) for (const k of Object.keys(n.metadata.cinatra)) keys.add(k);
    for (const v of Object.values(n)) walk(v);
  };
  walk(doc);
  return keys;
}

/** The pinned packs' declarations of `holdKeys`: `{ pack, file, key }` sorted; and the packs not read. */
export function scanAgents(root, holdKeys) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const required = requiredNames(root);
  const items = [];
  const notRead = [];
  const packs = pinnedPacks(root);
  const counts = { pinned: packs.length, packsRead: 0, flowsRead: 0 };
  for (const { name, sha } of packs) {
    if (!existsSync(join(root, "extensions", name.slice(1)))) {
      if (required.has(name)) throw new ScannerError(`the pack ${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { dir, rel } = packCheckout(root, name, sha);
    const entries = packFiles(dir, sha, rel);
    counts.packsRead += 1;
    const manifest = entries.find((e) => e.rel === "package.json");
    const cinatra = manifest ? readPinnedJson(dir, sha, manifest, `${rel}/package.json`)?.cinatra : undefined;
    if (isPlainObject(cinatra)) for (const key of Object.keys(cinatra)) if (holdKeys.has(key)) items.push({ pack: name, file: "package.json", key });
    for (const e of entries.filter((x) => FLOW_RE.test(x.rel)).sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
      const parsed = readPinnedJson(dir, sha, e, `${rel}/${e.rel}`);
      if (!isPlainObject(parsed) || parsed.component_type !== "Flow") continue;
      counts.flowsRead += 1;
      for (const key of [...flowKeys(parsed)].sort()) if (holdKeys.has(key)) items.push({ pack: name, file: e.rel, key });
    }
  }
  return { items, notRead: notRead.sort(), counts };
}

// ---------------------------------------------------------------------------
// THE RECORDED LIST

/** A hold read as the code holds it (file and read). */
const holdKey = (e) => `${e.file} :: ${e.read}`;
/** A recorded hold read with its meaning (the agent key it stands for): a changed meaning is a removal plus an addition. */
const holdEntryKey = (e) => `${e.file} :: ${e.read} -> ${e.key}`;
const agentKey = (e) => `${e.pack} :: ${e.file} :: ${e.key}`;

/** What is wrong with the shape of the recorded list (one line each). */
export function dataProblems(recorded) {
  const out = [];
  if (!isPlainObject(recorded)) return ["the list is not an object"];
  for (const s of ["holdReads", "agents"]) if (!Array.isArray(recorded[s])) out.push(`${s} is not an array`);
  if (out.length) return out;
  recorded.holdReads.forEach((e, i) => {
    if (!isPlainObject(e) || typeof e.file !== "string" || typeof e.read !== "string" || typeof e.key !== "string") out.push(`holdReads[${i}] needs file, read and key (strings)`);
    else if (!/^(cinatra|template)\.[^.]+$/.test(e.read)) out.push(`holdReads[${i}] read ${JSON.stringify(e.read)} is not cinatra.<key> or template.<field>`);
    else if (e.read.startsWith("cinatra.") && e.key !== e.read.slice("cinatra.".length)) out.push(`holdReads[${i}] reads ${e.read}, so its key is ${JSON.stringify(e.read.slice("cinatra.".length))}`);
    if (!isPlainObject(e) || typeof e.issue !== "string" || !ISSUE_RE.test(e.issue)) out.push(`holdReads[${i}] names no issue (cinatra#<n>)`);
  });
  const seen = new Set();
  recorded.holdReads.forEach((e, i) => {
    if (!isPlainObject(e)) return;
    if (seen.has(holdKey(e))) out.push(`holdReads[${i}] records ${holdKey(e)} a second time`);
    seen.add(holdKey(e));
  });
  recorded.agents.forEach((e, i) => {
    if (!isPlainObject(e) || typeof e.pack !== "string" || typeof e.file !== "string" || typeof e.key !== "string") out.push(`agents[${i}] needs pack, file and key (strings)`);
    if (!isPlainObject(e) || typeof e.issue !== "string" || !ISSUE_RE.test(e.issue)) out.push(`agents[${i}] names no issue (cinatra#<n>)`);
  });
  return out;
}

const isAdmitted = (e) => agentKey(e) === agentKey(ADMITTED_AFTER_LANDING) && e.issue === ADMITTED_AFTER_LANDING.issue;

/** The growth of the recorded list against the base's copy: an entry the base does not hold, except the one admission. */
export function recordedGrowth(base, head) {
  const out = [];
  for (const [s, keyOf] of [["holdReads", holdEntryKey], ["agents", agentKey]]) {
    if (isPlainObject(base) && !Array.isArray(base[s])) continue;
    const have = new Set((isPlainObject(base) && Array.isArray(base[s]) ? base[s] : []).map(keyOf));
    for (const e of Array.isArray(head?.[s]) ? head[s] : []) if (!have.has(keyOf(e)) && !(s === "agents" && isAdmitted(e))) out.push(`${s} ${keyOf(e)} (new)`);
  }
  return out.sort();
}

/**
 * The keys core's hold reads: the name of every read (`cinatra.<key>`, and a
 * template field by its own name), and the agent key each recorded template
 * read stands for.
 */
export function holdKeysOf(found, recorded) {
  const keys = new Set();
  const byRead = new Map(recorded.holdReads.map((e) => [holdKey(e), e.key]));
  for (const f of found) {
    keys.add(f.read.slice(f.read.indexOf(".") + 1));
    const listed = byRead.get(holdKey(f));
    if (listed !== undefined) keys.add(listed);
  }
  return keys;
}

// ---------------------------------------------------------------------------
// THE CHECK

/**
 * Run the check. Returns `{ ok, lines, counts }`; a failure line starts with
 * `[agent-confirmation-switch] FAIL`. Every pinned pack must be read: a pack
 * that is not checked out fails, by name. Only `requiredOnly` (the caller runs
 * in the tree pruned to the required extensions, where the packs pinned only
 * for development are removed on purpose) names those packs as not read instead.
 */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env, requiredOnly = false } = {}) {
  const lines = [];
  const fail = (title, items, mark) => {
    if (!items.length) return;
    lines.push(`${TAG} FAIL — ${title}:`);
    for (const i of items) lines.push(`  ${mark} ${i}`);
  };
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} cannot be read: ${e?.message ?? e}`], counts: null };
  }
  const shape = dataProblems(recorded);
  if (shape.length) {
    fail(`${RECORDED_REL} is not well formed`, shape, "!");
    return { ok: false, lines, counts: null };
  }

  const guard = compareFloorWithBase({
    gate: GATE,
    envVar: BASE_VAR,
    floorPath: RECORDED_REL,
    headFloor: recorded,
    parse: (text) => JSON.parse(text),
    grown: recordedGrowth,
    repoRoot,
    env,
  });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => {
      const r = readFileAtBase(repoRoot, guard.ref, path);
      return !r.ok && r.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(RECORDED_REL)) {
      guardOk = true;
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${RECORDED_REL} (the change that introduces the check); the list is not compared on this run.`);
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);

  let hold;
  let agents;
  try {
    hold = scanHold(repoRoot);
    agents = scanAgents(repoRoot, holdKeysOf(hold, recorded));
  } catch (e) {
    return { ok: false, lines: [...lines, `${TAG} scanner error (never a pass): ${e?.message ?? e}`], counts: null };
  }

  const listedHold = new Set(recorded.holdReads.map(holdKey));
  const foundHold = new Set(hold.map(holdKey));
  // In the tree pruned to the required extensions, an entry of a pack that is not in the tree (named as not read) is
  // neither gone nor present: it is not compared on that run. In the full tree every pack is read and every entry compared.
  const absent = new Set(requiredOnly ? agents.notRead : []);
  const listedAgents = new Set(recorded.agents.filter((e) => !absent.has(e.pack)).map(agentKey));
  const foundAgents = new Set(agents.items.map(agentKey));
  fail(`core's hold reads an agent's declaration that is not on the list, so that declaration could skip or weaken the confirmation. ${WHAT_TO_DO}`, [...foundHold].filter((k) => !listedHold.has(k)), "+");
  fail(`a pinned agent declares a key that core's hold reads and that is not on the list. ${WHAT_TO_DO}`, [...foundAgents].filter((k) => !listedAgents.has(k)), "+");
  fail(`a listed read is gone from core's hold (remove its entry from ${RECORDED_REL}; the list only shrinks)`, [...listedHold].filter((k) => !foundHold.has(k)), "-");
  fail(`a listed agent no longer declares the key (remove its entry from ${RECORDED_REL}; the list only shrinks)`, [...listedAgents].filter((k) => !foundAgents.has(k)), "-");
  if (agents.notRead.length && requiredOnly) lines.push(`${TAG} not read (the tree holds only the required extensions; pinned only for development): ${agents.notRead.join(", ")}.`);
  else fail("a pinned pack is not checked out, so its declarations are not read (run `node scripts/ci/sync-dev-extensions.mjs --pinned --shallow`)", agents.notRead, "!");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const counts = { ...agents.counts, holdFiles: HOLD_FILES.length, holdReads: hold.length, agentItems: agents.items.length, recorded: recorded.holdReads.length + recorded.agents.length };
  lines.push(
    `${TAG} ${ok ? "OK" : "FAILED"} — hold files read ${counts.holdFiles}, reads of an agent's declaration ${counts.holdReads}; ` +
      `packs read ${counts.packsRead}, flows read ${counts.flowsRead}, declarations of a read key ${counts.agentItems}; recorded ${counts.recorded}. ` +
      `See scripts/audit/extension-coupling-gates.md (${ISSUE}).`,
  );
  return { ok, lines, counts, hold, agents: agents.items, notRead: agents.notRead };
}

/** The items found, as list entries (`--census`); a recorded entry keeps its key and issue. */
export function census(repoRoot = REPO_ROOT) {
  const recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
  const hold = scanHold(repoRoot);
  const byRead = new Map(recorded.holdReads.map((e) => [holdKey(e), e]));
  const byAgent = new Map(recorded.agents.map((e) => [agentKey(e), e]));
  return {
    holdReads: hold.map((f) => byRead.get(holdKey(f)) ?? { ...f, key: f.read.split(".")[1], issue: "cinatra#?" }),
    agents: scanAgents(repoRoot, holdKeysOf(hold, recorded)).items.map((a) => byAgent.get(agentKey(a)) ?? { ...a, issue: "cinatra#?" }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--census")) {
    console.log(JSON.stringify(census(), null, 2));
  } else {
    const r = runCheck();
    for (const l of r.lines) (r.ok ? console.log : console.error)(l);
    process.exit(r.ok ? 0 : 1);
  }
}
