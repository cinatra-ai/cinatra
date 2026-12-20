/**
 * Embedded copy check (cinatra#6403, first stage; epic cinatra#5056).
 *
 * THE RULE. An agent may carry in its own flow a copy of another agent's flow
 * (an embedded copy: the blog pipeline runs the draft writer's steps from its
 * own file). An agent's instruction text is product behaviour, so a copy must
 * not drift from its source: each step of the copy equals the source agent's
 * step at the version the copy records, except for the differences the copy
 * declares, each with its reason.
 *
 * WHAT A COPY IS (the stated scope of this stage). A copy is recognised ONLY by
 * its source record: a Flow object nested in a pinned agent's flow (any object
 * below the root with `component_type` "Flow") whose `metadata.cinatra` carries
 * a text `packageName`. The record is:
 *   - `metadata.cinatra.packageName`: the source agent's package;
 *   - `metadata.cinatra.packageVersion`: the source version the copy was taken
 *     from;
 *   - `metadata.cinatra.embeddedDifferences` (optional): the declared
 *     differences, a list of `{ step, path, reason }`: `step` the source step's
 *     id, `path` a JSON Pointer (RFC 6901) inside that step ("" is the whole
 *     step: a step left out of the copy or added to it), `reason` a text that
 *     is not empty. A declared path covers its whole subtree.
 * A nested flow without a source record is not read by this stage: it is
 * named on the run as a flow without a source record, and the list may hold it
 * with the issue that adds the record.
 *
 * WHAT IT READS.
 *   - The pinned packs: both extension locks and `cinatra.devExtensions`, each
 *     pack at its lock's commit, through the shared reading of the pinned packs
 *     (scripts/audit/lib/assert-extensions-cloned.mjs). Only git objects at the
 *     pinned commit are read.
 *   - An AGENT is a pack whose pinned `package.json` says `cinatra.kind`
 *     "agent". Its flow is `cinatra/oas.json` at the pinned commit.
 *   - THE SOURCE of a copy: the pack its `packageName` names, which must be an
 *     agent dependency the embedding agent declares (`cinatra.dependencies`,
 *     an entry with that `packageName` and `kind` "agent") and a pack core's
 *     locks pin. Its flow is its `cinatra/oas.json`.
 *   - THE VERSION. The recorded version is resolved the way core's locks pair
 *     a version with a commit: the lock's commit of the source, whose pinned
 *     `package.json` carries the version. A recorded version that is not the
 *     version core pins cannot be read here (the checkouts hold the pinned
 *     commit only) and fails closed: the copy is not compared, and the line
 *     names both versions.
 *   - THE STEPS. A copy's steps are the entries of its `$referenced_components`;
 *     the source's steps are the entries of the source flow's root
 *     `$referenced_components`. A copy may name its steps
 *     `<source name>__<step>` (the source package's name without its scope).
 *     When EVERY key of the copy's `$referenced_components` carries that
 *     prefix, an object key or a text value of the copy's steps that is
 *     exactly the prefix plus a step id (of the source, or of the copy's own
 *     prefixed steps) is read as that id (the
 *     positions the embedding renames: step keys, ids, names and references);
 *     any other text, a prompt that starts with the prefix included, stays as
 *     it is. A copy without the prefix is compared as it stands. Then each
 *     step is compared as JSON (deep equality); a difference is named by the
 *     JSON Pointer of the first place it occurs on each branch (a key on one
 *     side only, a value of another kind, an array of another length, or
 *     another value) and bound to its content: the first 12 hex digits of the
 *     sha256 of both sides' values at that place.
 *
 * WHAT FAILS: a difference no declaration covers; a copy whose recorded version
 * cannot be read; a source record without a version, with a declaration that
 * cannot be read (no step, no reason, or a path that is no RFC 6901 JSON
 * Pointer), or naming a package that is not a declared agent dependency,
 * not pinned by core, or not an agent with a flow. A declaration that covers no
 * difference is named on the run and does not fail.
 *
 * STATED LIMITS (this stage).
 *   - A copy without a source record is not read (see above). Deliberate
 *     evasion is outside the rule: a copy whose record is removed, or whose
 *     step ids are changed so that they no longer match the source's, is not
 *     compared step by step (a step only on one side is still a difference);
 *     a prefixed copy whose step holds both a key `<source name>__<id>` and the
 *     key `<id>` reads the two as one key, and one of them is not seen.
 *   - Next stage: the copy's own `inputs`, `outputs`, `start_node`, `nodes`
 *     and edges, and its `metadata`, are not compared; flow files other than
 *     `cinatra/oas.json` are not read; a recorded tag or commit is not read
 *     (only the version, against core's pin).
 *
 * AN ABSENT PACK. A pack pinned only for development that is not checked out
 * is not read and is named on the run; its recorded items, and those of the
 * copies whose source is such a pack, are neither new nor gone. A pack of the
 * required lock that is not checked out is a scanner error.
 *
 * THE LIST. `scripts/audit/embedded-copy-gate.recorded.json`: the findings at
 * the pins when the check landed, each `{ item, issue, followUp }`, sorted by
 * item, with the issue that removes it and the work that does. An item is
 * `<package>: cinatra/oas.json <copy id> <what>`; a difference's item ends with
 * its content `(content sha256:<12 hex>)`, so a change beneath a recorded
 * difference is a new item (and the old one is gone). A finding the list does not
 * hold fails; a listed item of a pack that was read and is gone fails (remove
 * it); an entry without an issue or a follow-up fails. On a pull request's run
 * the list is compared with the base's copy through the floor base guard
 * (scripts/audit/lib/floor-base-guard.mjs, own variable EMBEDDED_COPY_BASE): an
 * item the base does not hold is growth and fails. The list may only shrink.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test
 * of record scripts/audit/__tests__/embedded-copy-gate.test.mjs, and on its own
 * with `pnpm exec vitest run scripts/audit/__tests__/embedded-copy-gate.test.mjs`.
 * Rules and the list: scripts/audit/extension-coupling-gates.md.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { ScannerError } from "../extensions/lib/conformance-rules.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "./lib/assert-extensions-cloned.mjs";

export const GATE = "embedded-copy";
export const ISSUE = "cinatra#6403";
export const GATE_REL = "scripts/audit/embedded-copy-gate.mjs";
export const LIST_REL = "scripts/audit/embedded-copy-gate.recorded.json";
export const BASE_VAR = "EMBEDDED_COPY_BASE";
export const FLOW_REL = "cinatra/oas.json";
export const DIFFERENCES_KEY = "embeddedDifferences";
export const WHOLE_STEP = "(whole step)";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/;
const TAG = `[${GATE}]`;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const cinatraOf = (node) => (isPlainObject(node?.metadata) && isPlainObject(node.metadata.cinatra) ? node.metadata.cinatra : null);

/** One token of a JSON Pointer. */
const token = (key) => String(key).replaceAll("~", "~0").replaceAll("/", "~1");

/**
 * The places two JSON values differ, as JSON Pointers below `at`: the first
 * place on each branch (a key on one side only, a value of another kind, an
 * array of another length, or another value). Equal values give none.
 */
export function differences(a, b, at = "") {
  if (isDeepStrictEqual(a, b)) return [];
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    return keys.flatMap((k) => (Object.hasOwn(a, k) && Object.hasOwn(b, k) ? differences(a[k], b[k], `${at}/${token(k)}`) : [`${at}/${token(k)}`]));
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) return a.flatMap((v, i) => differences(v, b[i], `${at}/${i}`));
  return [at];
}

/**
 * The copy's value with its renamed step ids read back: an object key or a text
 * value that is EXACTLY `prefix` + a source step id becomes that id. Nothing
 * else changes: a prompt or a key that only starts with the prefix stays as it is.
 */
export function withoutPrefix(value, prefix, stepIds) {
  const strip = (s) => (s.startsWith(prefix) && stepIds.has(s.slice(prefix.length)) ? s.slice(prefix.length) : s);
  if (typeof value === "string") return strip(value);
  if (Array.isArray(value)) return value.map((v) => withoutPrefix(v, prefix, stepIds));
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [strip(k), withoutPrefix(v, prefix, stepIds)]));
  return value;
}

/** Whether `copySteps` (the copy's `$referenced_components`) renames every step with `prefix`. */
export const isPrefixedCopy = (copySteps, prefix) => {
  const keys = Object.keys(copySteps);
  return keys.length > 0 && keys.every((k) => k.startsWith(prefix));
};

/** A JSON Pointer by RFC 6901: "" or "/"-separated tokens whose only escapes are `~0` and `~1`. */
export const isJsonPointer = (path) => typeof path === "string" && /^(?:\/(?:[^~/]|~[01])*)*$/.test(path);

/** The value at a JSON Pointer, or `undefined` when nothing stands there. */
export function valueAt(value, pointer) {
  if (pointer === "") return value;
  let v = value;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (v === null || typeof v !== "object" || !Object.hasOwn(v, key)) return undefined;
    v = v[key];
  }
  return v;
}

/** JSON with every object's keys sorted: one text for one value. */
const canonical = (v) =>
  v === undefined ? "absent" : JSON.stringify(v, (_, x) => (isPlainObject(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/** The content of one difference: the first 12 hex digits of the sha256 of both sides' values at its place. */
export const differenceDigest = (copyValue, sourceValue) =>
  createHash("sha256").update(`copy ${canonical(copyValue)}\nsource ${canonical(sourceValue)}`).digest("hex").slice(0, 12);

/** The prefix a copy may give its steps: the source package's name without its scope, then `__`. */
export const stepPrefix = (packageName) => `${packageName.slice(packageName.indexOf("/") + 1)}__`;

/** Every Flow object below the root of `doc`, in document order. */
export function nestedFlows(doc) {
  const out = [];
  const walk = (node, root) => {
    if (Array.isArray(node)) return node.forEach((v) => walk(v, false));
    if (!isPlainObject(node)) return;
    if (!root && node.component_type === "Flow") out.push(node);
    for (const v of Object.values(node)) walk(v, false);
  };
  walk(doc, true);
  return out;
}

/** The copy's declared differences: `{ entries }`, or `{ problem }` when the declaration cannot be read. */
export function readDeclarations(record) {
  const raw = record[DIFFERENCES_KEY];
  if (raw === undefined) return { entries: [] };
  if (!Array.isArray(raw)) return { problem: `${DIFFERENCES_KEY} is not a list` };
  const entries = [];
  for (const e of raw) {
    const what = JSON.stringify(e);
    if (!isPlainObject(e) || typeof e.step !== "string" || e.step === "") return { problem: `a declared difference names no step: ${what}` };
    if (!isJsonPointer(e.path)) return { problem: `a declared difference has no JSON Pointer path by RFC 6901 ("", or "/"-separated tokens whose only escapes are ~0 and ~1): ${what}` };
    if (typeof e.reason !== "string" || e.reason.trim() === "") return { problem: `a declared difference gives no reason: ${what}` };
    entries.push({ step: e.step, path: e.path });
  }
  return { entries };
}

const covers = (declared, step, path) => declared.some((d) => d.step === step && (d.path === "" || path === d.path || path.startsWith(`${d.path}/`)));

/**
 * Compare one copy with its source flow. Returns `{ found, unused, steps }`:
 * `found` the undeclared differences as `{ step, path, digest }` (`path` "" for
 * a step on one side only; `digest` binds both sides' values at that place),
 * `unused` the declarations that cover no difference. Step ids are read back
 * only when the copy renames EVERY step with the prefix; an unprefixed copy is
 * compared as it stands.
 */
export function compareCopy(copy, sourceFlow, sourcePackage, declared) {
  const prefix = stepPrefix(sourcePackage);
  const rawCopySteps = isPlainObject(copy.$referenced_components) ? copy.$referenced_components : {};
  const sourceSteps = isPlainObject(sourceFlow?.$referenced_components) ? sourceFlow.$referenced_components : {};
  // The step ids a prefixed copy renames: the source's and the copy's own (a step it adds).
  const ids = new Set([...Object.keys(sourceSteps), ...Object.keys(rawCopySteps).map((k) => k.slice(prefix.length))]);
  const copySteps = isPrefixedCopy(rawCopySteps, prefix) ? withoutPrefix(rawCopySteps, prefix, ids) : rawCopySteps;
  const all = [];
  for (const step of [...new Set([...Object.keys(copySteps), ...Object.keys(sourceSteps)])].sort()) {
    const both = Object.hasOwn(copySteps, step) && Object.hasOwn(sourceSteps, step);
    const paths = both ? differences(copySteps[step], sourceSteps[step]) : [""];
    for (const path of paths) all.push({ step, path, digest: differenceDigest(valueAt(copySteps[step], path), valueAt(sourceSteps[step], path)) });
  }
  const found = all.filter((d) => !covers(declared, d.step, d.path));
  const unused = declared.filter((d) => !all.some((x) => covers([d], x.step, x.path)));
  return { found, unused, steps: Object.keys(sourceSteps).length };
}

function requiredNames(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
    return new Set((lock?.packages ?? []).map((p) => p?.packageName));
  } catch (e) {
    throw new ScannerError(`cannot read ${REQUIRED_LOCK}: ${e?.message ?? e}`);
  }
}

/** The pinned `package.json` and agent flow of a checked-out pack. */
function readPack(root, name, sha) {
  const { dir, rel } = packCheckout(root, name, sha);
  const entries = new Map(packFiles(dir, sha, rel).map((e) => [e.rel, e]));
  const pkg = readPinnedJson(dir, sha, entries.get("package.json"), `${rel}/package.json`);
  const isAgent = pkg?.cinatra?.kind === "agent";
  const flowEntry = entries.get(FLOW_REL);
  const flow = isAgent && flowEntry ? readPinnedJson(dir, sha, flowEntry, `${rel}/${FLOW_REL}`) : null;
  return { pkg, isAgent, flow };
}

const declaresAgentDependency = (pkg, source) =>
  Array.isArray(pkg?.cinatra?.dependencies) && pkg.cinatra.dependencies.some((d) => isPlainObject(d) && d.packageName === source && d.kind === "agent");

/**
 * Scan the pinned packs. Returns `{ found, noRecord, unused, notRead, notJudged, counts }`;
 * `found` maps each item (`<package>: cinatra/oas.json <copy id> <what>`) to its reason.
 */
export function scan(root) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const required = requiredNames(root);
  const pins = new Map(pinnedPacks(root).map((p) => [p.name, p.sha]));
  const found = new Map();
  const noRecord = new Set();
  const unused = [];
  const notRead = [];
  const notJudged = [];
  const counts = { packsRead: 0, agentsRead: 0, copies: 0, copiesCompared: 0, stepsCompared: 0, declared: 0, withoutRecord: 0 };
  const cache = new Map();
  const present = (name) => existsSync(join(root, "extensions", name.slice(1)));
  const packOf = (name) => {
    if (!cache.has(name)) cache.set(name, readPack(root, name, pins.get(name)));
    return cache.get(name);
  };
  for (const name of [...pins.keys()].sort()) {
    if (!present(name)) {
      if (required.has(name)) throw new ScannerError(`the pack ${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { pkg, isAgent, flow } = packOf(name);
    counts.packsRead += 1;
    if (!isAgent || !isPlainObject(flow)) continue;
    counts.agentsRead += 1;
    for (const copy of nestedFlows(flow)) {
      const id = typeof copy.id === "string" ? copy.id : "(no id)";
      const at = `${name}: ${FLOW_REL} ${id}`;
      const record = cinatraOf(copy);
      if (typeof record?.packageName !== "string") {
        counts.withoutRecord += 1;
        noRecord.add(`${at} (no source record)`);
        continue;
      }
      counts.copies += 1;
      const source = record.packageName;
      const recordProblem = (why) => found.set(`${at} (source record)`, `the copy records ${source}: ${why}`);
      const declarations = readDeclarations(record);
      if (declarations.problem) {
        found.set(`${at} (declared differences)`, declarations.problem);
        continue;
      }
      if (typeof record.packageVersion !== "string" || record.packageVersion === "") {
        recordProblem("it records no packageVersion");
        continue;
      }
      if (!declaresAgentDependency(pkg, source)) {
        recordProblem(`${name} declares no agent dependency on it (cinatra.dependencies)`);
        continue;
      }
      if (!pins.has(source)) {
        recordProblem("core's locks pin no such pack, so its flow cannot be read");
        continue;
      }
      if (!present(source)) {
        if (required.has(source)) throw new ScannerError(`the pack ${source} is pinned by ${REQUIRED_LOCK} and is not checked out`);
        notJudged.push(`${at} (its source ${source} is not checked out)`);
        continue;
      }
      const src = packOf(source);
      if (!src.isAgent || !isPlainObject(src.flow)) {
        recordProblem(`at core's pin it is not an agent with ${FLOW_REL}`);
        continue;
      }
      if (src.pkg?.version !== record.packageVersion) {
        found.set(
          `${at} (version)`,
          `the copy records ${source} ${record.packageVersion}; core pins ${source} at ${src.pkg?.version} (commit ${pins.get(source).slice(0, 12)}), so the recorded version cannot be read: take the copy from the pinned version`,
        );
        continue;
      }
      counts.copiesCompared += 1;
      counts.declared += declarations.entries.length;
      const result = compareCopy(copy, src.flow, source, declarations.entries);
      counts.stepsCompared += result.steps;
      for (const d of result.found) {
        found.set(`${at} ${d.step} ${d.path === "" ? WHOLE_STEP : d.path} (content sha256:${d.digest})`, d.path === "" ? `the step is on one side only (copy or ${source} ${record.packageVersion})` : `differs from ${source} ${record.packageVersion}`);
      }
      for (const d of result.unused) unused.push(`${at} ${d.step} ${d.path === "" ? WHOLE_STEP : d.path}`);
    }
  }
  return { found, noRecord, unused: unused.sort(), notRead: notRead.sort(), notJudged: notJudged.sort(), counts };
}

/** Parse the recorded list: `findings`, a sorted array of distinct `{ item, issue, followUp }`. Throws otherwise. */
export function parseList(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw) || !Array.isArray(raw.findings)) throw new Error("the list has no array \"findings\"");
  const items = [];
  for (const f of raw.findings) {
    if (!isPlainObject(f) || typeof f.item !== "string" || f.item === "") throw new Error(`an entry names no item: ${JSON.stringify(f)}`);
    if (typeof f.issue !== "string" || !ISSUE_RE.test(f.issue)) throw new Error(`the entry "${f.item}" names no issue (such as "cinatra#123")`);
    if (typeof f.followUp !== "string" || f.followUp.trim() === "") throw new Error(`the entry "${f.item}" names no follow-up`);
    items.push(f.item);
  }
  if (new Set(items).size !== items.length) throw new Error("the list names an item twice");
  if (items.some((i, n) => n > 0 && items[n - 1] > i)) throw new Error("the list is not sorted by item");
  return { items };
}

/** Growth of the head list against the base list: an item the base does not hold. */
export function listGrowth(base, head) {
  const was = new Set(base?.items ?? []);
  return head.items.filter((i) => !was.has(i)).map((i) => `${i} (the base does not hold it)`);
}

/** Run the check. Returns `{ ok, lines, counts, found, noRecord, notRead }`; never throws for a finding. */
export async function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  let list;
  let scanned;
  try {
    list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${LIST_REL} is not a readable list: ${e?.message ?? e}`], counts: null };
  }
  try {
    scanned = scan(repoRoot);
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { found, noRecord, unused, notRead, notJudged, counts } = scanned;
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

  const listed = new Set(list.items);
  const skipPacks = new Set(notRead);
  const skipCopies = notJudged.map((l) => l.slice(0, l.indexOf(" (its source ")));
  const skipped = (item) => skipPacks.has(item.slice(0, item.indexOf(": "))) || skipCopies.some((c) => item === c || item.startsWith(`${c} `));
  const fresh = [...found.keys()].sort().filter((i) => !listed.has(i));
  const stale = list.items.filter((i) => !found.has(i) && !noRecord.has(i) && !skipped(i));
  if (fresh.length) {
    lines.push(`${TAG} FAIL — an embedded copy differs from its source agent's step and declares no such difference (declare it in metadata.cinatra.${DIFFERENCES_KEY} of the copy, with its reason, or take the copy from the source):`, ...fresh.map((i) => `  + ${i} — ${found.get(i)}`));
  }
  if (stale.length) lines.push(`${TAG} FAIL — recorded items that are gone (remove them from ${LIST_REL}):`, ...stale.map((i) => `  - ${i}`));
  ok &&= fresh.length + stale.length === 0;
  const recorded = [...found.keys()].sort().filter((i) => listed.has(i));
  if (recorded.length) lines.push(`${TAG} recorded (each with its issue in ${LIST_REL}):`, ...recorded.map((i) => `  = ${i} — ${found.get(i)}`));
  if (unused.length) lines.push(`${TAG} declared differences that cover no difference (not a failure; remove them):`, ...unused.map((i) => `  ~ ${i}`));
  if (noRecord.size) lines.push(`${TAG} not read (a nested flow without a source record; stated limit of this stage):`, ...[...noRecord].sort().map((i) => `  ? ${i}${listed.has(i) ? " (recorded)" : ""}`));
  if (notJudged.length) lines.push(`${TAG} not compared:`, ...notJudged.map((i) => `  ? ${i}`));
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; their recorded items are not judged.`);
  const summary =
    `${counts.packsRead} pack(s) read, ${counts.agentsRead} agent flow(s) read; ${counts.copies} copy(ies) with a source record, ${counts.copiesCompared} compared over ${counts.stepsCompared} source step(s) with ${counts.declared} declared difference(s); ` +
    `${counts.withoutRecord} nested flow(s) without a source record; ${found.size} finding(s), ${recorded.length} of them recorded.`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, counts: { ...counts, found: found.size, recorded: recorded.length }, found, noRecord, notRead };
}
