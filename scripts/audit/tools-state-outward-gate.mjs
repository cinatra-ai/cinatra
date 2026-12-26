/**
 * Every tool registration states whether it acts outward (cinatra#6423, first stage;
 * epic cinatra#5056).
 *
 * THE RULE. During an agent run the host holds a tool call for a person's recorded
 * decision when the tool's name is in core's own set or its registration states that
 * it acts outward. The SDK contract (packages/sdk-extensions/src/mcp-connector-contract.ts,
 * `ExtensionToolOutwardDeclaration`) gives a registration three states: `outward: {}`
 * (or a subject or binding) ACTS OUTWARD, `outward: "none"` DOES NOT, and no field
 * STATES NOTHING. A tool that states nothing is not held. This check fails for every
 * tool registration of a pinned extension that states nothing, unless the recorded
 * list holds it, and holds the count of core's registrations that state nothing.
 *
 * WHAT IT READS. This module judges a reading; the reading itself boots the host's own
 * registration in-process and lives in the test of record
 * src/lib/__tests__/extension-tools-state-outward.test.ts (it needs the root vitest
 * suite's module graph). That test reads every `ctx.mcp.registerTool` registration in
 * the host registry after the boot loader activated the pinned extensions, every
 * `registerTool` call of each connector MCP module of the generated manifest, and core's
 * registrations in the host's MCP registration pass, each through the host's one reader
 * of the field, `readOutwardStatement` (packages/mcp-server/src/capability-plan.ts).
 * No word list and no per-extension data in core.
 *
 * STATED LIMITS. The statement is read, never what the tool does: a tool that states
 * `"none"` and acts outward passes (a deliberate false statement; the review of the
 * connector covers it). Not read: the tools of an extension version other than the
 * pinned one, of external MCP toolboxes and of published agents; the reserved
 * built-ins the runtime server registers after the pass; the primitive handler maps,
 * which carry no registration. A name that core and an extension both register is
 * judged as the extension's.
 *
 * THE LIST. `scripts/audit/tools-state-outward-gate.recorded.json`: `unstated`, each
 * `{ item, issue }` sorted by item, item `<package>: <tool>`; `core`, `{ unstated,
 * issue }`, the count of core's registrations that state nothing. A tool that states
 * nothing and is not listed fails; a listed item that states it now, or is gone, fails
 * until it is removed; core's count must equal the recorded one. A pack pinned only for
 * development that is not on disk is not read; its recorded items are not judged. On a
 * pull request's run the list is compared with the base's copy through the floor base
 * guard (scripts/audit/lib/floor-base-guard.mjs, own variable TOOLS_STATE_OUTWARD_BASE):
 * an item the base does not hold, or a higher core count, is growth and fails.
 *
 * NEXT STAGES. Stage 2: core's registrations and the generated authorization inventory
 * carry the statement, and core's name set shrinks as they state it. Stage 3: the
 * publishing-step check of cinatra#6422 reads the connectors' statements.
 * Rules and the list: scripts/audit/extension-coupling-gates.md.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "tools-state-outward";
export const ISSUE = "cinatra#6423";
export const GATE_REL = "scripts/audit/tools-state-outward-gate.mjs";
export const LIST_REL = "scripts/audit/tools-state-outward-gate.recorded.json";
export const BASE_VAR = "TOOLS_STATE_OUTWARD_BASE";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/;
const TAG = `[${GATE}]`;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Parse the recorded list into `{ items, core }`; throws when the text is not one. */
export function parseList(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw) || !Array.isArray(raw.unstated)) throw new Error("the list has no array \"unstated\"");
  const items = [];
  for (const e of raw.unstated) {
    if (!isPlainObject(e) || typeof e.item !== "string" || !/^\S+: \S+$/.test(e.item)) throw new Error(`an entry names no item "<package>: <tool>": ${JSON.stringify(e)}`);
    if (typeof e.issue !== "string" || !ISSUE_RE.test(e.issue)) throw new Error(`the entry "${e.item}" names no issue (such as "cinatra#123")`);
    items.push(e.item);
  }
  if (new Set(items).size !== items.length) throw new Error("the list names an item twice");
  if (items.some((i, n) => n > 0 && items[n - 1] > i)) throw new Error("the list is not sorted by item");
  const core = raw.core;
  if (!isPlainObject(core) || !Number.isInteger(core.unstated) || core.unstated < 0) throw new Error("the list has no \"core\" with a whole number \"unstated\"");
  if (typeof core.issue !== "string" || !ISSUE_RE.test(core.issue)) throw new Error("the \"core\" entry names no issue (such as \"cinatra#123\")");
  return { items, core: core.unstated };
}

/** Growth of the head list against the base list: an item the base does not hold, or a higher core count. */
export function listGrowth(base, head) {
  const was = new Set(base.items);
  const grown = head.items.filter((i) => !was.has(i)).map((i) => `${i} (the base does not hold it)`);
  if (head.core > base.core) grown.push(`core: ${head.core} unstated (the base records ${base.core})`);
  return grown;
}

const itemOf = (t) => `${t.owner}: ${t.name}`;
const packOf = (item) => item.slice(0, item.indexOf(": "));
// A tool registered on both extension roads is one item: it states nothing when one of
// its registrations states nothing, else it acts outward when one says so.
const statementOf = (s) => (s.has("unstated") ? "unstated" : s.has("acts-outward") ? "acts-outward" : "none");

/**
 * Judge a reading against the recorded list. `reading.extension` holds one
 * `{ owner, name, statement }` per extension registration, `reading.core` one statement
 * per core registration (`"acts-outward" | "none" | "unstated"`). `notRead` names the
 * packs that are not on disk (pinned only for development); their recorded items are
 * not judged. Returns `{ ok, lines, counts, fresh, stale }`.
 */
export function judge(reading, list, notRead = []) {
  const lines = [];
  const byItem = new Map();
  for (const t of reading.extension) {
    if (!byItem.has(itemOf(t))) byItem.set(itemOf(t), new Set());
    byItem.get(itemOf(t)).add(t.statement);
  }
  const unstated = new Set([...byItem].filter(([, s]) => statementOf(s) === "unstated").map(([i]) => i));
  const listed = new Set(list.items);
  const skip = new Set(notRead);
  const fresh = [...unstated].sort().filter((i) => !listed.has(i));
  const stale = list.items.filter((i) => !unstated.has(i) && !skip.has(packOf(i)));
  const coreUnstated = reading.core.filter((s) => s === "unstated").length;
  if (fresh.length) {
    lines.push(
      `${TAG} FAIL — a tool registration of a pinned extension states nothing about acting outward; state \`outward: {}\` (it sends, publishes or writes into an outside system others see) or \`outward: "none"\` (it does not):`,
      ...fresh.map((i) => `  + ${i}`),
    );
  }
  if (stale.length) {
    lines.push(
      `${TAG} FAIL — recorded tools that now state their outward status or are gone (remove them from ${LIST_REL}):`,
      ...stale.map((i) => `  - ${i}${byItem.has(i) ? " (states it now)" : " (no longer registered)"}`),
    );
  }
  if (coreUnstated !== list.core) {
    lines.push(
      coreUnstated > list.core
        ? `${TAG} FAIL — ${coreUnstated} of core's tool registrations state nothing about acting outward; the list records ${list.core}. State \`outward\` on the new registration.`
        : `${TAG} FAIL — ${coreUnstated} of core's tool registrations state nothing about acting outward; lower "core.unstated" in ${LIST_REL} from ${list.core} to ${coreUnstated}.`,
    );
  }
  const ok = fresh.length + stale.length === 0 && coreUnstated === list.core;
  const count = (s) => [...byItem.values()].filter((v) => statementOf(v) === s).length;
  const coreCount = (s) => reading.core.filter((c) => c === s).length;
  const counts = {
    packs: new Set([...byItem.keys()].map(packOf)).size,
    extensionTools: byItem.size,
    actsOutward: count("acts-outward"),
    none: count("none"),
    unstated: count("unstated"),
    coreTools: reading.core.length,
    coreActsOutward: coreCount("acts-outward"),
    coreNone: coreCount("none"),
    coreUnstated,
  };
  if (notRead.length) lines.push(`${TAG} not read (not on disk, pinned only for development): ${notRead.join(", ")}; their recorded items are not judged.`);
  const summary =
    `${counts.extensionTools} extension tool(s) of ${counts.packs} pack(s): ${counts.actsOutward} act outward, ${counts.none} do not, ${counts.unstated} state nothing (${unstated.size - fresh.length} recorded); ` +
    `${counts.coreTools} core registration(s): ${counts.coreActsOutward} act outward, ${counts.coreNone} do not, ${coreUnstated} state nothing.`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, counts, fresh, stale };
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
