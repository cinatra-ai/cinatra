/**
 * Every MCP tool registration declares the five tool markings (cinatra#6423; epic
 * cinatra#5056). Documentation: scripts/audit/tool-markings-gate.md.
 *
 * THE RULE. The MCP standard revision 2026-07-28 describes a tool with five markings in
 * its `annotations`: `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint` and
 * `openWorldHint`. Every tool registration, core's own and each pinned extension's,
 * declares all five: `title` a text that is not empty, each hint `true` or `false`.
 *   1. A tool that misses a marking fails, unless the recorded list holds it.
 *   2. A tool whose markings say that it both only reads and destroys
 *      (`readOnlyHint: true` together with `destructiveHint: true`) fails, listed or not.
 *   3. A tool whose registrations declare different markings fails, listed or not: a
 *      connector module read under several conditions of the host's actor resolver, or a
 *      tool on both extension roads, declares the same five markings on every registration.
 *
 * WHAT IT READS. This module judges a reading; the reading boots the host's own
 * registration in-process and lives in the test of record
 * src/lib/__tests__/tool-markings-gate.test.ts (it needs the root vitest suite's module
 * graph). The test reads every `ctx.mcp.registerTool` registration in the host registry
 * after the boot loader activated the pinned extensions, every `registerTool` call of
 * each connector MCP module of the generated manifest (built and read once for each
 * condition of the host's trusted actor resolver: no actor, a signed-in user without an
 * organisation, a signed-in user in an organisation), core's registrations in the
 * host's MCP registration pass (run with no connector MCP module and no extension
 * registration), the tool of each published agent and the built-ins the runtime server
 * registers after the pass. Each registration is handed here as
 * `{ owner, name, config }`; `readMarkings` reads `config.annotations`. No word list and
 * no per-extension data in core.
 *
 * STATED LIMITS. The markings are read, never what the tool does: a tool that declares
 * `readOnlyHint: true` and writes passes (a deliberate false declaration; the review of
 * the connector covers it). Not read: the tools of an extension version other than the
 * pinned one and of external MCP toolboxes; the primitive handler maps, which carry no
 * registration. A published agent's tool is read with made-up published agents: its
 * registration is the same for each agent. Core's registrations are read in a pass
 * of their own, so a name that an extension also registers is two items.
 *
 * THE LIST. `scripts/audit/tool-markings-gate.recorded.json`: `unmarked`, each
 * `{ item, issue }` sorted by item, item `<package>: <tool>` (core's own tools under the
 * root package name). A tool that misses a marking and is not listed fails; a listed
 * item that declares all five now, or is gone, fails until it is removed. A pack pinned
 * only for development that is not on disk is not read; its recorded items are not
 * judged. On a pull request's run the list is compared with the base's copy through the
 * floor base guard (scripts/audit/lib/floor-base-guard.mjs, own variable
 * TOOL_MARKINGS_BASE): an item the base does not hold is growth and fails.
 *
 * THE RECORDED VALUES (cinatra#7223). `scripts/audit/tool-markings-values.recorded.json`
 * holds the hints of every pinned connector tool that declares at least one, so a value
 * cannot change unseen when a pin moves. `judgeValues` compares the reading with that list;
 * `compareValuesWithBase` compares the list with the base's copy: a hint that turns less
 * careful needs a reason in its entry.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { compareFloorWithBase, isPermitReason, readBaseFloor } from "./lib/floor-base-guard.mjs";

export const GATE = "tool-markings";
export const ISSUE = "cinatra#6423";
export const GATE_REL = "scripts/audit/tool-markings-gate.mjs";
export const LIST_REL = "scripts/audit/tool-markings-gate.recorded.json";
export const DOC_REL = "scripts/audit/tool-markings-gate.md";
export const BASE_VAR = "TOOL_MARKINGS_BASE";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The five markings, in the order the standard names them. */
export const MARKINGS = Object.freeze(["title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]);
const HINTS = MARKINGS.slice(1);
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/;
const TAG = `[${GATE}]`;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Keep what readMarkings reads before a module reuses the config or its annotations. */
export function snapshotMarkings(config) {
  try {
    const annotations = isPlainObject(config) ? config.annotations : undefined;
    if (!isPlainObject(annotations)) return {};
    const copy = {};
    for (const key of MARKINGS) {
      try {
        const value = annotations[key];
        if (value !== undefined) copy[key] = value;
      } catch {
        // Like readMarkings, treat an unreadable marking as missing.
      }
    }
    return { annotations: copy };
  } catch {
    return {};
  }
}

/**
 * Read the markings of one registration's config. Returns `{ missing, readsAndWrites, key }`:
 * `missing` names each of the five markings the config does not declare in a form the
 * standard gives it (`title` a text that is not empty, a hint `true` or `false`);
 * `readsAndWrites` is true when `readOnlyHint` and `destructiveHint` are both `true`.
 * `key` is the five values as declared, in one text, so two registrations can be compared.
 * `hints` holds each of the four hints that is declared `true` or `false`.
 * A config or `annotations` that cannot be read misses all five.
 */
export function readMarkings(config) {
  let annotations;
  try {
    annotations = isPlainObject(config) ? config.annotations : undefined;
  } catch {
    annotations = undefined;
  }
  if (!isPlainObject(annotations)) return { missing: [...MARKINGS], readsAndWrites: false, key: "no annotations", hints: {} };
  const value = (key) => {
    try {
      return annotations[key];
    } catch {
      return undefined;
    }
  };
  const missing = [];
  const title = value("title");
  if (typeof title !== "string" || title.trim() === "") missing.push("title");
  for (const hint of HINTS) if (typeof value(hint) !== "boolean") missing.push(hint);
  const key = JSON.stringify(MARKINGS.map((m) => {
    const v = value(m);
    return typeof v === "string" || typeof v === "boolean" ? v : v === undefined ? null : `<${typeof v}>`;
  }));
  const hints = Object.fromEntries(HINTS.map((hint) => [hint, value(hint)]).filter(([, v]) => typeof v === "boolean"));
  return { missing, readsAndWrites: value("readOnlyHint") === true && value("destructiveHint") === true, key, hints };
}

/** Parse the recorded list into `{ items }`; throws when the text is not one. */
export function parseList(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw) || !Array.isArray(raw.unmarked)) throw new Error("the list has no array \"unmarked\"");
  const items = [];
  for (const e of raw.unmarked) {
    if (!isPlainObject(e) || typeof e.item !== "string" || !/^\S+: \S+$/.test(e.item)) throw new Error(`an entry names no item "<package>: <tool>": ${JSON.stringify(e)}`);
    if (typeof e.issue !== "string" || !ISSUE_RE.test(e.issue)) throw new Error(`the entry "${e.item}" names no issue (such as "cinatra#123")`);
    items.push(e.item);
  }
  if (new Set(items).size !== items.length) throw new Error("the list names an item twice");
  if (items.some((i, n) => n > 0 && items[n - 1] > i)) throw new Error("the list is not sorted by item");
  return { items };
}

/** Growth of the head list against the base list: an item the base does not hold. */
export function listGrowth(base, head) {
  const was = new Set(base.items);
  return head.items.filter((i) => !was.has(i)).map((i) => `${i} (the base does not hold it)`);
}

const itemOf = (t) => `${t.owner}: ${t.name}`;
const packOf = (item) => item.slice(0, item.indexOf(": "));

/**
 * Judge a reading against the recorded list. `reading` holds one `{ owner, name, config }`
 * per registration. A tool registered more than once (under several actor conditions, or
 * on both extension roads) is one item: it misses a marking when one of its registrations
 * misses it, reads and writes when one of them says so, and varies when two of them
 * declare different markings. `notRead` names the packs that are not on disk (pinned only
 * for development); their recorded items are not judged. Returns
 * `{ ok, lines, counts, fresh, stale, readsAndWrites, varies }`.
 */
export function judge(reading, list, notRead = []) {
  const lines = [];
  const byItem = new Map();
  for (const t of reading) {
    const read = readMarkings(t.config);
    const seen = byItem.get(itemOf(t)) ?? { missing: new Set(), readsAndWrites: false, keys: new Set() };
    for (const m of read.missing) seen.missing.add(m);
    seen.readsAndWrites ||= read.readsAndWrites;
    seen.keys.add(read.key);
    byItem.set(itemOf(t), seen);
  }
  const unmarked = new Set([...byItem].filter(([, s]) => s.missing.size > 0).map(([i]) => i));
  const listed = new Set(list.items);
  const skip = new Set(notRead);
  const fresh = [...unmarked].sort().filter((i) => !listed.has(i));
  const stale = list.items.filter((i) => !unmarked.has(i) && !skip.has(packOf(i)));
  const readsAndWrites = [...byItem].filter(([, s]) => s.readsAndWrites).map(([i]) => i).sort();
  const varies = [...byItem].filter(([, s]) => s.keys.size > 1).map(([i]) => i).sort();
  const missingOf = (i) => MARKINGS.filter((m) => byItem.get(i).missing.has(m)).join(", ");
  if (fresh.length) {
    lines.push(
      `${TAG} FAIL — a tool registration does not declare the five markings of the MCP standard (revision 2026-07-28); declare them in its \`annotations\`: \`title\` (a text), \`readOnlyHint\`, \`destructiveHint\`, \`idempotentHint\` and \`openWorldHint\` (each true or false):`,
      ...fresh.map((i) => `  + ${i} (misses ${missingOf(i)})`),
    );
  }
  if (readsAndWrites.length) {
    lines.push(
      `${TAG} FAIL — a tool's markings say that it both only reads and destroys (\`readOnlyHint: true\` with \`destructiveHint: true\`); a tool that only reads declares \`destructiveHint: false\`, a tool that writes declares \`readOnlyHint: false\`:`,
      ...readsAndWrites.map((i) => `  ! ${i}`),
    );
  }
  if (varies.length) {
    lines.push(
      `${TAG} FAIL — a tool's registrations declare different markings (under different actor conditions, or on the two extension roads); declare the same five markings on every registration:`,
      ...varies.map((i) => `  ~ ${i}`),
    );
  }
  if (stale.length) {
    lines.push(
      `${TAG} FAIL — recorded tools that now declare all five markings or are gone (remove them from ${LIST_REL}):`,
      ...stale.map((i) => `  - ${i}${byItem.has(i) ? " (declares them now)" : " (no longer registered)"}`),
    );
  }
  const ok = fresh.length + stale.length + readsAndWrites.length + varies.length === 0;
  const counts = {
    packages: new Set([...byItem.keys()].map(packOf)).size,
    tools: byItem.size,
    marked: byItem.size - unmarked.size,
    unmarked: unmarked.size,
    recorded: unmarked.size - fresh.length,
    readsAndWrites: readsAndWrites.length,
    varies: varies.length,
  };
  if (notRead.length) lines.push(`${TAG} not read (not on disk, pinned only for development): ${notRead.join(", ")}; their recorded items are not judged.`);
  const summary = `${counts.tools} tool(s) of ${counts.packages} package(s): ${counts.marked} declare the five markings, ${counts.unmarked} do not (${counts.recorded} recorded).`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and ${DOC_REL}.`);
  return { ok, lines, counts, fresh, stale, readsAndWrites, varies };
}

/** Read the recorded list of the tree at `repoRoot`. */
export function readList(repoRoot = REPO_ROOT) {
  return parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
}

/**
 * Compare the recorded list with the base's copy (the floor base guard). The change
 * that introduces the check (its base holds neither this module nor the list) is not
 * compared. Returns `{ ok, lines }`.
 */
export function compareListWithBase({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: readList(repoRoot), parse: parseList, grown: listGrowth, repoRoot, env });
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    // Only a base whose tree lists neither file is the change that introduces the
    // check; a file that is listed and cannot be read is not.
    const absent = (path, shape) => readBaseFloor(repoRoot, guard.ref, path, shape).absent === true;
    if (absent(GATE_REL, "object") && absent(LIST_REL, { arrayAt: "unmarked" })) {
      return { ok: true, lines: [`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${LIST_REL} (the change that introduces the check); the list is not compared on this run.`] };
    }
  }
  return { ok: guard.ok, lines: guard.lines };
}

// ---------------------------------------------------------------------------
// The recorded values of the pinned connectors' tools (cinatra#7223).
// ---------------------------------------------------------------------------

export const VALUES_REL = "scripts/audit/tool-markings-values.recorded.json";
export const VALUES_ISSUE = "cinatra#7223";
/** The command that reads the tools and prints the lines to paste into the list. */
export const VALUES_COMMAND = "pnpm exec vitest run --config vitest.config.ts src/lib/__tests__/tool-markings-gate.test.ts";
/**
 * The hints that need a reason when they turn less careful, each with its careful value:
 * the value the MCP standard gives a tool that does not declare the hint.
 */
const CAREFUL = Object.freeze({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });

const shown = (v) => (v === undefined ? "not declared" : String(v));
/** The hints whose two values differ, a declared one against an undeclared one too. */
const changedHints = (was, is) => HINTS.filter((h) => was[h] !== is[h]);
/** The hints that turn from the careful value to the other one. */
const lessCareful = (was, is) => Object.keys(CAREFUL).filter((h) => (was[h] ?? CAREFUL[h]) === CAREFUL[h] && (is[h] ?? CAREFUL[h]) !== CAREFUL[h]);

/** One line of the list, as it is pasted into it. */
export function valueLine(item, hints, reason) {
  const entry = { item, ...Object.fromEntries(HINTS.filter((h) => h in hints).map((h) => [h, hints[h]])) };
  if (reason !== undefined) entry.reason = reason;
  return `    ${JSON.stringify(entry)},`;
}

/** Parse the recorded values into `{ entries }`; throws when the text is not a list of them. */
export function parseValues(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw) || !Array.isArray(raw.values)) throw new Error("the list has no array \"values\"");
  for (const e of raw.values) {
    if (!isPlainObject(e) || typeof e.item !== "string" || !/^\S+: \S+$/.test(e.item)) throw new Error(`an entry names no item "<package>: <tool>": ${JSON.stringify(e)}`);
    const unknown = Object.keys(e).filter((k) => k !== "item" && k !== "reason" && !HINTS.includes(k));
    if (unknown.length) throw new Error(`the entry "${e.item}" has an unknown key: ${unknown.join(", ")}`);
    const hints = HINTS.filter((h) => h in e);
    if (hints.length === 0 || hints.some((h) => typeof e[h] !== "boolean")) throw new Error(`the entry "${e.item}" holds each of its hints as true or false, at least one`);
    if ("reason" in e && !isPermitReason(e.reason)) throw new Error(`the entry "${e.item}" has a reason that is not a sentence (at least six words of three letters or more)`);
  }
  const items = raw.values.map((e) => e.item);
  if (new Set(items).size !== items.length) throw new Error("the list names an item twice");
  if (items.some((i, n) => n > 0 && items[n - 1] > i)) throw new Error("the list is not sorted by item");
  return { entries: raw.values };
}

/** Read the recorded values of the tree at `repoRoot`. */
export function readValues(repoRoot = REPO_ROOT) {
  return parseValues(readFileSync(join(repoRoot, VALUES_REL), "utf8"));
}

/**
 * Judge a reading against the recorded values. The tools are the reading's, without core's
 * own (`coreOwner`; core's tests hold their values): each one that declares at least one hint
 * has an entry with the same values. `notRead` names the packs that are not on disk; their
 * entries are not judged. Returns `{ ok, lines, added, changed, gone }`.
 */
export function judgeValues(reading, values, { coreOwner, notRead = [] }) {
  const declared = new Map();
  for (const t of reading) {
    const { hints } = readMarkings(t.config);
    if (t.owner === coreOwner || Object.keys(hints).length === 0) continue;
    declared.set(itemOf(t), [...(declared.get(itemOf(t)) ?? []), hints]);
  }
  const listed = new Map(values.entries.map((e) => [e.item, e]));
  const skip = new Set(notRead);
  const added = [...declared.keys()].filter((i) => !listed.has(i)).sort();
  const gone = [...listed.keys()].filter((i) => !declared.has(i) && !skip.has(packOf(i)));
  const changed = [];
  const paste = [];
  const differences = [];
  for (const item of [...declared.keys()].sort()) {
    const entry = listed.get(item);
    if (!entry) {
      paste.push(valueLine(item, declared.get(item)[0]));
      continue;
    }
    // Registrations of one tool that differ fail the markings check itself; the first
    // one that differs from the entry is named here.
    const hints = declared.get(item).find((h) => changedHints(entry, h).length > 0);
    if (!hints) continue;
    changed.push(item);
    differences.push(...changedHints(entry, hints).map((h) => `  ~ ${item}: ${h} was ${shown(entry[h])}, is ${shown(hints[h])}`));
    paste.push(valueLine(item, hints, lessCareful(entry, hints).length ? "" : undefined));
  }
  const lines = [];
  if (changed.length) lines.push(`${TAG} FAIL — a connector tool declares another value than ${VALUES_REL} records:`, ...differences);
  if (added.length) lines.push(`${TAG} FAIL — a connector tool that declares markings is not in ${VALUES_REL}:`, ...added.map((i) => `  + ${i}`));
  if (gone.length) lines.push(`${TAG} FAIL — an entry of ${VALUES_REL} has no tool that declares markings; remove it:`, ...gone.map((i) => `  - ${i}`));
  if (paste.length) {
    lines.push(
      `${TAG} Paste into ${VALUES_REL}, sorted by item${paste.some((l) => l.includes('"reason":""')) ? ' (fill each empty "reason" with one sentence: why the less careful value is right)' : ""}:`,
      ...paste,
    );
  }
  const ok = added.length + gone.length + changed.length === 0;
  if (!ok) lines.push(`${TAG} \`${VALUES_COMMAND}\` prints these lines. See ${VALUES_ISSUE} and ${DOC_REL}.`);
  else lines.push(`${TAG} OK — the recorded values hold ${declared.size} connector tool(s).`);
  return { ok, lines, added, changed, gone };
}

/** A reason as it is compared with the base's: blanks alone make no new one. */
const reasonText = (reason) => reason?.trim().replace(/\s+/g, " ");

/** Entries whose values turned less careful against the base's without a reason of this change. */
export function loosenedWithoutReason(base, head) {
  const was = new Map(base.entries.map((e) => [e.item, e]));
  const out = [];
  for (const e of head.entries) {
    const b = was.get(e.item);
    if (!b) continue;
    const hints = lessCareful(b, e);
    if (hints.length === 0 || (e.reason !== undefined && reasonText(e.reason) !== reasonText(b.reason))) continue;
    out.push(`${e.item}: ${hints.map((h) => `${h} was ${shown(b[h])}, is ${shown(e[h])}`).join("; ")}`);
  }
  return out;
}

/**
 * Compare the recorded values with the base's copy (the floor base guard). The change
 * that introduces the list is not compared: git lists the base's tree and the list is not
 * in it. A base copy that cannot be read for another reason fails.
 * Returns `{ ok, lines }`.
 */
export function compareValuesWithBase({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: VALUES_REL, headFloor: readValues(repoRoot), parse: parseValues, grown: loosenedWithoutReason, repoRoot, env });
  if (!guard.ok && guard.status === "unreadable" && guard.ref && readBaseFloor(repoRoot, guard.ref, VALUES_REL, { arrayAt: "values" }).absent === true) {
    return { ok: true, lines: [`${TAG} floor base guard: the base "${guard.ref}" does not hold ${VALUES_REL} (the change that introduces it); the values are not compared on this run.`] };
  }
  if (guard.status !== "grew") return { ok: guard.ok, lines: guard.lines };
  return {
    ok: false,
    lines: [
      `${TAG} FAIL — a recorded value turned less careful (a write became a read, a destructive tool not destructive, or an outside system inside) without a reason; give the entry of ${VALUES_REL} a "reason" of one sentence, new for this change:`,
      ...guard.lines.slice(1),
    ],
  };
}
