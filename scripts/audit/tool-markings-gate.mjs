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
 * organisation, a signed-in user in an organisation), and core's registrations in the
 * host's MCP registration pass. Each registration is handed here as
 * `{ owner, name, config }`; `readMarkings` reads `config.annotations`. No word list and
 * no per-extension data in core.
 *
 * STATED LIMITS. The markings are read, never what the tool does: a tool that declares
 * `readOnlyHint: true` and writes passes (a deliberate false declaration; the review of
 * the connector covers it). Not read: the tools of an extension version other than the
 * pinned one, of external MCP toolboxes and of published agents; the reserved built-ins
 * the runtime server registers after the pass; the primitive handler maps, which carry
 * no registration. A name that core and an extension both register is judged as the
 * extension's.
 *
 * THE LIST. `scripts/audit/tool-markings-gate.recorded.json`: `unmarked`, each
 * `{ item, issue }` sorted by item, item `<package>: <tool>` (core's own tools under the
 * root package name). A tool that misses a marking and is not listed fails; a listed
 * item that declares all five now, or is gone, fails until it is removed. A pack pinned
 * only for development that is not on disk is not read; its recorded items are not
 * judged. On a pull request's run the list is compared with the base's copy through the
 * floor base guard (scripts/audit/lib/floor-base-guard.mjs, own variable
 * TOOL_MARKINGS_BASE): an item the base does not hold is growth and fails.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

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

/**
 * Read the markings of one registration's config. Returns `{ missing, readsAndWrites, key }`:
 * `missing` names each of the five markings the config does not declare in a form the
 * standard gives it (`title` a text that is not empty, a hint `true` or `false`);
 * `readsAndWrites` is true when `readOnlyHint` and `destructiveHint` are both `true`.
 * `key` is the five values as declared, in one text, so two registrations can be compared.
 * A config or `annotations` that cannot be read misses all five.
 */
export function readMarkings(config) {
  let annotations;
  try {
    annotations = isPlainObject(config) ? config.annotations : undefined;
  } catch {
    annotations = undefined;
  }
  if (!isPlainObject(annotations)) return { missing: [...MARKINGS], readsAndWrites: false, key: "no annotations" };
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
  return { missing, readsAndWrites: value("readOnlyHint") === true && value("destructiveHint") === true, key };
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
    const notOnBase = (path) => {
      const read = readFileAtBase(repoRoot, guard.ref, path);
      return !read.ok && read.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(LIST_REL)) {
      return { ok: true, lines: [`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${LIST_REL} (the change that introduces the check); the list is not compared on this run.`] };
    }
  }
  return { ok: guard.ok, lines: guard.lines };
}
