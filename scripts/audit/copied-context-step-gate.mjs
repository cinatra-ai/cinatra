/**
 * Copied context step check (cinatra#5941; epic cinatra#5056).
 *
 * THE RULE. The context step is core's lifecycle screen. An agent declares only
 * its context slots (`metadata.cinatra.contextSlots` in its flow file); core's
 * loader adds the context step from core's own template
 * (docker/wayflow/context_subflow_injection.py, template
 * docker/wayflow/context_subflow_template.json). A pinned flow carries no
 * context step of its own.
 *
 * HOW A COPY IS RECOGNISED. By core's own reading, `readContextMarkers`
 * (src/lib/artifacts/context-attestation.ts), the same function the server's
 * context verifier uses for its legacy rule: a node anywhere in the flow file
 * whose `metadata.cinatra.purpose` is
 * `author-placed-context-resolution-for-<slotId>` or
 * `loader-injected-context-resolution-for-<slotId>`. For a slot with such a
 * marker the loader adds no sub-flow (the legacy rule in the loader's header):
 * the flow's stored bytes, not core's template, run that context step. A stored
 * loader-injected marker is counted for that reason: the loader writes it only
 * into the document it mounts, so a flow FILE that holds it carries a stored
 * copy of the loader's output, which the loader then leaves in place.
 * A flow counts once, whatever number of markers it holds.
 *
 * THE NUMBER. The check holds one number: how many pinned flows carry a copy.
 * It is recorded in `scripts/audit/copied-context-step-gate.recorded.json`
 * (a number, never a package name) and may only shrink:
 *   - more flows with a copy than recorded fails;
 *   - fewer than recorded, with every pinned pack read, fails until the
 *     record is lowered to the number found;
 *   - with the record at zero, any pinned flow with a copy fails;
 *   - on a pull request's run, a record higher than the base's copy fails
 *     (the floor base guard, scripts/audit/lib/floor-base-guard.mjs).
 * The packages found are printed on the run only.
 *
 * FLOW FILES. `cinatra/*.json` at the pack root, at the lock's pinned commit,
 * through the discovery of the agent code gate (`pinnedPacks`, `packCheckout`,
 * `packFiles`, `readPinnedJson`, scripts/audit/agent-extension-code-gate.mjs).
 * A file whose root object is not a Flow (`component_type` "Flow") is not read.
 *
 * AN ABSENT PACK. A pack pinned only by the dev lock or `cinatra.devExtensions`
 * that is not checked out is not read and is named on the run; the number found
 * may then be lower than the record and the run still passes. A pack pinned by
 * the required lock that is not checked out is a scanner error.
 *
 * WHERE IT RUNS. The check imports core's TypeScript source, so it runs in the
 * root vitest suite (`pnpm test:root`) through its test of record
 * scripts/audit/__tests__/copied-context-step-gate.test.mjs, and on its own with
 * `pnpm exec vitest run scripts/audit/__tests__/copied-context-step-gate.test.mjs`.
 * Document: scripts/audit/copied-context-step-gate.md.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson, ScannerError } from "./agent-extension-code-gate.mjs";

export const GATE = "copied-context-step";
export const ISSUE = "cinatra#5941";
export const GATE_REL = "scripts/audit/copied-context-step-gate.mjs";
export const RECORD_REL = "scripts/audit/copied-context-step-gate.recorded.json";
export const BASE_VAR = "COPIED_CONTEXT_STEP_BASE";
export const COUNT_KEY = "flowsWithCopiedContextStep";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
// The flow files the agent code gate reads (its FLOW_RE).
const FLOW_RE = /^cinatra\/[^/]+\.json$/;
const TAG = `[${GATE}]`;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const WHAT_TO_DO =
  "Declare the context slot in metadata.cinatra.contextSlots of the flow and remove the copied sub-flow " +
  "(the marker FlowNode and its context-<slotId>-subflow); core's loader adds the context step from core's template.";

/** Core's own reading of the context markers. Loaded where the TypeScript sources load (vitest). */
export async function loadProduct() {
  const attestation = await import("../../src/lib/artifacts/context-attestation.ts");
  return { readContextMarkers: attestation.readContextMarkers };
}

/** Parse the record: an object whose `flowsWithCopiedContextStep` is a whole number, zero or more. Throws otherwise. */
export function parseRecord(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw)) throw new Error("the record is not an object");
  const n = raw[COUNT_KEY];
  if (!Number.isInteger(n) || n < 0) throw new Error(`the record has no whole number "${COUNT_KEY}" of zero or more`);
  return { [COUNT_KEY]: n };
}

/** Growth of the head record against the base record: a higher number. */
export function recordGrowth(base, head) {
  const was = base?.[COUNT_KEY] ?? 0;
  const now = head[COUNT_KEY];
  return now > was ? [`${COUNT_KEY} (${was} -> ${now})`] : [];
}

function requiredNames(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
    return new Set((lock?.packages ?? []).map((p) => p?.packageName));
  } catch (e) {
    throw new ScannerError(`cannot read ${REQUIRED_LOCK}: ${e?.message ?? e}`);
  }
}

/** The slots a flow's markers name, as `<slotId> (<family>)`, sorted and distinct. */
export function markerItems(product, parsed) {
  return [...new Set(product.readContextMarkers(parsed).map((m) => `${m.slotId} (${m.family})`))].sort();
}

/**
 * Scan the pinned packs. Returns `{ found, notRead, counts }`: `found` holds one
 * `{ flow, markers }` per pinned flow with a copy (`flow` is `<package>: <file>`).
 */
export function scan(root, product) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const required = requiredNames(root);
  const found = [];
  const notRead = [];
  const counts = { packsRead: 0, flowsRead: 0 };
  for (const { name, sha } of pinnedPacks(root)) {
    if (!existsSync(join(root, "extensions", name.slice(1)))) {
      if (required.has(name)) throw new ScannerError(`the pack ${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { dir, rel } = packCheckout(root, name, sha);
    const entries = packFiles(dir, sha, rel);
    counts.packsRead += 1;
    for (const e of entries.filter((x) => FLOW_RE.test(x.rel)).sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
      const parsed = readPinnedJson(dir, sha, e, `${rel}/${e.rel}`);
      if (!isPlainObject(parsed) || parsed.component_type !== "Flow") continue;
      counts.flowsRead += 1;
      const markers = markerItems(product, parsed);
      if (markers.length) found.push({ flow: `${name}: ${e.rel}`, markers });
    }
  }
  found.sort((a, b) => (a.flow < b.flow ? -1 : 1));
  return { found, notRead: notRead.sort(), counts };
}

/**
 * Run the check. `product` defaults to core's own reading. Returns
 * `{ ok, lines, counts, found, notRead, recorded }`; never throws for a finding.
 */
export async function runCheck({ repoRoot = REPO_ROOT, env = process.env, product } = {}) {
  const lines = [];
  let record;
  let scanned;
  try {
    record = parseRecord(readFileSync(join(repoRoot, RECORD_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${RECORD_REL} is not a readable record: ${e?.message ?? e}`], counts: null };
  }
  try {
    scanned = scan(repoRoot, product ?? (await loadProduct()));
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { found, notRead, counts } = scanned;
  const recorded = record[COUNT_KEY];
  let ok = true;

  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: RECORD_REL, headFloor: record, parse: parseRecord, grown: recordGrowth, repoRoot, env });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => {
      const read = readFileAtBase(repoRoot, guard.ref, path);
      return !read.ok && read.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(RECORD_REL)) {
      guardOk = true;
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${RECORD_REL} (the change that introduces the check); the record is not compared on this run.`);
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);
  ok &&= guardOk;

  const listing = found.map((f) => `  ${f.flow}: ${f.markers.join(", ")}`);
  if (found.length > recorded) {
    ok = false;
    lines.push(
      recorded === 0
        ? `${TAG} FAIL — a pinned flow carries a context step of its own: the context step is core's. ${WHAT_TO_DO}`
        : `${TAG} FAIL — ${found.length} pinned flow(s) carry a context step of their own; the record allows ${recorded} and only shrinks. ${WHAT_TO_DO}`,
      ...listing,
    );
  } else if (found.length < recorded && notRead.length === 0) {
    ok = false;
    lines.push(`${TAG} FAIL — ${found.length} pinned flow(s) carry a context step of their own, fewer than the ${recorded} recorded: lower "${COUNT_KEY}" in ${RECORD_REL} to ${found.length}.`, ...listing);
  } else if (found.length) {
    lines.push(`${TAG} pinned flows that carry a context step of their own (recorded, to be removed under cinatra#5944):`, ...listing);
  }
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; the number found may be lower than the record.`);
  const summary = `${counts.packsRead} pack(s) read, ${counts.flowsRead} flow(s) read; ${found.length} carry a context step of their own (recorded: ${recorded}).`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/copied-context-step-gate.md.`);
  return { ok, lines, counts: { ...counts, found: found.length }, found, notRead, recorded };
}
