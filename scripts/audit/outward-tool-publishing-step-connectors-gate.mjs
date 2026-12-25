/**
 * Outward tool publishing step check, connector stage (cinatra#6422, second stage;
 * epic cinatra#5056).
 *
 * THE RULE. The first stage (outward-tool-publishing-step-gate.mjs) holds the rule for
 * the tools core itself states as outward: a step of a pinned agent's flow that names a tool
 * that acts outward is a publishing step, or sits under one (core's publish card
 * stands only in front of a top-level node that declares `metadata.cinatra.publishes:
 * true`), and does not declare `publishes: false` or the risk class `read_only`. This
 * stage holds the same rule, with the same judgement, for the tools that the pinned
 * CONNECTORS state as outward: every tool registration states whether it acts outward
 * (cinatra#6423), and a tool that states `outward: {}` (or a subject or binding) is
 * held behind a person's recorded decision at run time, so a step that names it must be
 * on the publish road too.
 *
 * WHAT IT READS (the stated scope of this stage). No word list, no per-extension data
 * and no extension name in core.
 *   - The CONNECTORS' STATEMENTS: a reading handed to this module, `reading.extension`,
 *     one `{ owner, name, statement }` per tool registration of a pinned extension that
 *     the host SERVES (`statement`: "acts-outward" | "none" | "unstated", the host's one
 *     reader of the field, `readOutwardStatement` in packages/mcp-server/src/capability-plan.ts).
 *     The reading is what the host's own registration pass, `registerAllCapabilities`
 *     (src/lib/mcp-server.ts), registers: the pass itself runs, so its own precedence
 *     decides (a module's registration claims a name first and a registry registration
 *     under a claimed name is skipped, so only the registration that is served counts),
 *     and it runs once for every condition below, the registrations of all of them
 *     joined. It lives in the test of record
 *     src/lib/__tests__/outward-tool-publishing-step-connectors.test.ts, as the reading
 *     of the check of cinatra#6423 does (a static reading of the connectors' files would
 *     guess: they register their tools in a loop over a handler map). A tool is outward
 *     here when a served registration states "acts-outward" and no registration of core
 *     states it for the same name (`readCoreOutwardTools`; the first stage judges those).
 *   - THE CONDITIONS READ. The host hands every connector module the trusted actor
 *     resolver of src/lib/mcp-server.ts (`connectorModuleHostOptions.resolveActor`: the
 *     subject user and the organisation of the current request), so a module may register
 *     a tool only for a signed-in actor. The pass therefore runs with no actor, with a
 *     signed-in user who has no organisation, and with a signed-in user in an
 *     organisation (the resolver's own shapes, made up), and the registrations are joined.
 *     Not read: a condition the resolver does not carry (a platform administrator, a
 *     feature flag or an environment variable read at registration time), the discovery
 *     union for a request carrying a verified agent run (it adds the retained versions of
 *     a tool; only the pinned version is read), and a condition read once by an extension's
 *     own `register(ctx)` at activation (the tools it registers are read as the boot
 *     leaves them).
 *   - The pinned packs, the agents, the flow, the tools each step names, whether the
 *     step is a publishing step and the step's own word: as the first stage reads them
 *     (the same `scan`; only the set of outward names differs).
 *
 * STATED LIMITS (this stage).
 *   - A tool that states nothing is not seen: it is not outward here. The tools that
 *     state nothing are recorded by the check of cinatra#6423 (scripts/audit/tools-state-outward-gate.recorded.json);
 *     a tool leaves that list by stating `outward`, and then falls under this check.
 *   - A tool that states `outward: "none"` and acts outward passes (a deliberate false
 *     statement; the review of the connector covers it).
 *   - The tools of external MCP toolboxes and of published agents, the tools of an
 *     extension version other than the pinned one, and everything the first stage does
 *     not read (a model step without a tool list, the step's toolbox, the inner name of
 *     `extension_tool`, a connector's `passthroughStep` declaration, the flags of nodes
 *     between a nested step and its top-level node, a child agent's flow, flow files
 *     other than cinatra/oas.json, a tool name built at run time) are not read here.
 *
 * AN ABSENT PACK. A pack pinned only for development that is not checked out is not
 * read and is named. A recorded item whose agent pack, or whose connector pack, is
 * not checked out is not judged (the connector's tools are not in the reading then).
 * A pack of the required lock that is not checked out is a scanner error. So the same
 * list holds for the full pinned set and for the required set alone.
 *
 * THE LIST. `scripts/audit/outward-tool-publishing-step-connectors-gate.recorded.json`:
 * the findings at the pins when this stage landed, each `{ item, connector, issue }`,
 * sorted by item. An item is `<agent package>: cinatra/oas.json <step id> <tool>`;
 * `connector` names the package that registers the tool (`, `-joined when more than
 * one does). A finding the list does not hold fails; a listed item that is gone fails
 * (remove it); an entry without an issue fails. On a pull request's run the list is
 * compared with the base's copy through the floor base guard
 * (scripts/audit/lib/floor-base-guard.mjs, own variable
 * OUTWARD_TOOL_PUBLISHING_STEP_CONNECTORS_BASE): an item the base does not hold is
 * growth and fails. The list may only shrink. A change that introduces the list (the
 * base holds neither this module nor the list) is not compared.
 *
 * WHERE IT RUNS. This module judges a reading; the test of record boots the host and
 * runs it in the root vitest suite (`pnpm test:root`). Rules and the list:
 * scripts/audit/extension-coupling-gates.md.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { ScannerError } from "../extensions/lib/conformance-rules.mjs";
import { readCoreOutwardTools } from "./lib/core-outward-tools.mjs";
import { loadProduct, scan } from "./outward-tool-publishing-step-gate.mjs";

export const GATE = "outward-tool-publishing-step-connectors";
export const ISSUE = "cinatra#6422";
export const GATE_REL = "scripts/audit/outward-tool-publishing-step-connectors-gate.mjs";
export const LIST_REL = "scripts/audit/outward-tool-publishing-step-connectors-gate.recorded.json";
export const BASE_VAR = "OUTWARD_TOOL_PUBLISHING_STEP_CONNECTORS_BASE";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/;
const TAG = `[${GATE}]`;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The tools the connectors state as outward and core does not: a Map from
 * the tool name to the sorted package names that register it with that statement.
 */
export function connectorOutwardTools(reading, coreNames) {
  const owners = new Map();
  for (const t of reading?.extension ?? []) {
    if (t.statement !== "acts-outward" || coreNames.has(t.name)) continue;
    if (!owners.has(t.name)) owners.set(t.name, new Set());
    owners.get(t.name).add(t.owner);
  }
  return new Map([...owners].map(([name, set]) => [name, [...set].sort()]));
}

/** Parse the recorded list: `findings`, a sorted array of distinct `{ item, connector, issue }`. Throws otherwise. */
export function parseList(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw) || !Array.isArray(raw.findings)) throw new Error("the list has no array \"findings\"");
  const items = [];
  const connectors = new Map();
  for (const f of raw.findings) {
    if (!isPlainObject(f) || typeof f.item !== "string" || f.item === "") throw new Error(`an entry names no item: ${JSON.stringify(f)}`);
    if (typeof f.connector !== "string" || f.connector === "") throw new Error(`the entry "${f.item}" names no connector package`);
    if (typeof f.issue !== "string" || !ISSUE_RE.test(f.issue)) throw new Error(`the entry "${f.item}" names no issue (such as "cinatra#123")`);
    items.push(f.item);
    connectors.set(f.item, f.connector);
  }
  if (new Set(items).size !== items.length) throw new Error("the list names an item twice");
  if (items.some((i, n) => n > 0 && items[n - 1] > i)) throw new Error("the list is not sorted by item");
  return { items, connectors };
}

/** Growth of the head list against the base list: an item the base does not hold. */
export function listGrowth(base, head) {
  const was = new Set(base?.items ?? []);
  return head.items.filter((i) => !was.has(i)).map((i) => `${i} (the base does not hold it)`);
}

const packOf = (item) => item.slice(0, item.indexOf(": "));

/**
 * Run the check over `reading` (see above). `product` defaults to the run's own
 * readers. Returns `{ ok, lines, counts, found, notRead }`; never throws for a finding.
 */
export async function runCheck({ repoRoot = REPO_ROOT, env = process.env, product, reading } = {}) {
  const lines = [];
  let list;
  let scanned;
  let connectorTools;
  try {
    list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${LIST_REL} is not a readable list: ${e?.message ?? e}`], counts: null };
  }
  try {
    if (!reading || !Array.isArray(reading.extension) || reading.extension.length === 0) {
      throw new ScannerError("the reading holds no tool registration of a pinned extension; refusing to pass vacuously");
    }
    connectorTools = connectorOutwardTools(reading, readCoreOutwardTools(repoRoot).outward);
    scanned = scan(repoRoot, product ?? (await loadProduct()), new Set(connectorTools.keys()));
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { found, notRead, counts } = scanned;
  let ok = true;

  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: list, parse: parseList, grown: listGrowth, repoRoot, env });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => {
      const read = readFileAtBase(repoRoot, guard.ref, path);
      return !read.ok && read.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(LIST_REL)) {
      guardOk = true;
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${LIST_REL} (the change that introduces the check); the list is not compared on this run.`);
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);
  ok &&= guardOk;

  const skip = new Set(notRead);
  // The connectors that register the tool of `item` and are on disk; a connector that is not checked out has no share in
  // the reading, so an entry is compared over the connectors that are present, never over the whole set it was recorded with.
  const present = (names) => names.filter((c) => !skip.has(c)).join(", ");
  const connectorOf = (item) => present(connectorTools.get(item.slice(item.lastIndexOf(" ") + 1)) ?? []);
  const recordedConnectorOf = (item) => present(list.connectors.get(item).split(", "));
  const listed = new Set(list.items);
  const fresh = [...found.keys()].sort().filter((i) => !listed.has(i));
  const wrongConnector = [...found.keys()].sort().filter((i) => listed.has(i) && recordedConnectorOf(i) !== connectorOf(i));
  const stale = list.items.filter((i) => !found.has(i) && !skip.has(packOf(i)) && !list.connectors.get(i).split(", ").some((c) => skip.has(c)));
  if (fresh.length) {
    lines.push(
      `${TAG} FAIL — a pinned agent's step names a tool that a connector states as outward and is not a publishing step (core's publish card is shown only in front of a top-level node that declares metadata.cinatra.publishes: true):`,
      ...fresh.map((i) => `  + ${i} — ${found.get(i)} (the tool is registered by ${connectorOf(i)})`),
    );
  }
  if (wrongConnector.length) {
    lines.push(`${TAG} FAIL — recorded items whose connector differs from the one that registers the tool (fix "connector" in ${LIST_REL}):`, ...wrongConnector.map((i) => `  ~ ${i} — recorded "${recordedConnectorOf(i)}", registered by "${connectorOf(i)}"`));
  }
  if (stale.length) lines.push(`${TAG} FAIL — recorded items that are gone (remove them from ${LIST_REL}):`, ...stale.map((i) => `  - ${i}`));
  ok &&= fresh.length + wrongConnector.length + stale.length === 0;
  const recorded = [...found.keys()].sort().filter((i) => listed.has(i));
  if (recorded.length) lines.push(`${TAG} recorded (each with its issue in ${LIST_REL}):`, ...recorded.map((i) => `  = ${i} — ${found.get(i)} (the tool is registered by ${connectorOf(i)})`));
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; their recorded items, and the recorded items of their tools, are not judged.`);
  const summary =
    `${connectorTools.size} connector tool(s) state that they act outward (and core does not state it for them); ${counts.packsRead} pack(s) read, ${counts.agentsRead} agent flow(s) read; ` +
    `${counts.toolsNamed} named tool(s), ${counts.outwardSteps} of them outward by a connector's statement; ${found.size} step(s) off the publish road, ${recorded.length} of them recorded.`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, counts: { ...counts, connectorTools: connectorTools.size, found: found.size, recorded: recorded.length }, found, notRead };
}
