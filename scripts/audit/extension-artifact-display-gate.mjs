#!/usr/bin/env node
// Extension artifact display gate (cinatra#4532).
//
// THE RULE. An artifact renders its own display; no other kind does. The
// declaration of an artifact display is the versioned `cinatra.artifact.ui`
// block (renderers and registry items: the canonical schema in
// packages/sdk-extensions/src/artifact-contract.ts). The product reads it from
// a record of kind `artifact` only (scripts/extensions/generate-extension-manifest.mjs
// collects the renderer map from `records.filter((r) => r.kind === "artifact")`),
// so the same block in a pack of another kind is a display declared outside an
// artifact package: another kind's work, and dead in the product. So a pinned
// pack whose `cinatra.kind` is not `artifact` declares no `cinatra.artifact.ui`.
//
// WHERE IT RUNS. As the UI imports gate (agent-extension-ui-imports-gate.mjs),
// this is a gate of its own with its own list; it takes its list helpers from
// that gate, so it needs the dependencies installed and does not run in the
// pre-install step of the agent extension code gate. Its test of record
// (scripts/audit/__tests__/extension-artifact-display-gate.test.mjs) runs in
// the root unit suite (job "Perpetual core invariants", after the install,
// with the pinned extension tree cloned), and on a pull request it also
// compares the recorded list with the base.
//
// WHAT THE GATE READS. Over the pinned packages (both locks plus
// `cinatra.devExtensions`: the code gate's `pinnedPacks`), each pack's
// `package.json` from its PINNED COMMIT in its own git checkout (the code
// gate's `packCheckout`, `packFiles`, `readPinnedJson`), never the working
// tree or the index. The manifest is parsed as JSON; nothing is matched as
// text.
//   - The pack: every pinned pack; its kind is the manifest's `cinatra.kind`
//     (the value the generator filters on). A pack of kind `artifact` is not
//     read further.
//   - The position: `cinatra.artifact` of a pack of another kind. Absent or
//     `null` declares nothing (the real form of every such pack today).
//   - The item: `cinatra.artifact.ui`, when that block is a plain object that
//     carries the key `ui`, whatever its value (a malformed block is no good
//     declaration either, so it counts).
//   - Form not read yet (a scanner error, never a pass): a `cinatra.artifact`
//     of another kind's pack that is not a plain object, or a plain object
//     without `ui` (an artifact type claim outside an artifact package is not
//     judged by this stage, and is not let through in silence).
//
// NOT READ HERE (stated, with the reason):
//   - `cinatra.views`: a top-level CROSS-KIND field by its contract
//     (packages/sdk-extensions/src/chat-views-contract.ts), validated for every
//     kind by scripts/extensions/conformance-gate.mjs; a view outside an
//     artifact package is allowed by the product.
//   - `cinatra.dashboardContribution` (artifact carrier only, by
//     `resolveDashboardContributionClaim`): next stage.
//   - A display shipped as code without a declaration (a `.tsx` module, a
//     renderer component): the connector and artifact reach rules, next stage;
//     for agents, skills and workflows the code gate's file classes and the UI
//     imports gate.
//   - A setup surface declared outside a connector: next stage.
//
// STATED LIMITS. The rule reads the declaration the product reads. A pack that
// disguises a display on purpose (another key, a manifest written at build
// time, a display reached only at run time) is not caught; that needs someone
// to evade the rule deliberately.
//
// FAIL CLOSED (exit 2, never a pass): everything the code gate's pinned-tree
// reading refuses (an absent extension tree, a pack not checked out or without
// its pinned commit, an unreadable tree or manifest, a manifest naming another
// package), a manifest without a readable `cinatra.kind`, a form not read yet,
// and an unreadable list.
//
// THE LIST (extension-artifact-display-gate.baseline.json) holds per package
// the recorded items, seeded once. It is empty today: no pinned pack of
// another kind declares an artifact display. The head's items must be held by
// it; a recorded item that is gone is stale and fails until `--write-baseline`
// shrinks the list; `--write-baseline` never adds an item to an existing list.
// EXTENSION_ARTIFACT_DISPLAY_BASE=<ref> (or the pull request's base branch)
// refuses a list that holds an item the base does not hold, with the shared
// floor base guard (lib/floor-base-guard.mjs): a base that cannot be read
// fails closed, and a base that holds neither the list nor this script is the
// introducing change.
//
// Usage:
//   node scripts/audit/extension-artifact-display-gate.mjs                  # check
//   node scripts/audit/extension-artifact-display-gate.mjs --report         # print the items
//   node scripts/audit/extension-artifact-display-gate.mjs --write-baseline # shrink the list (or write the first one)
// Exit 0 = clean, 1 = findings, 2 = scanner error.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson, ScannerError } from "./agent-extension-code-gate.mjs";
import { diffWithList, listGrowth, parseList } from "./agent-extension-ui-imports-gate.mjs";
import { compareFloorWithBase, readFileAtBase, reportFloorGuard } from "./lib/floor-base-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const LIST_REL = "scripts/audit/extension-artifact-display-gate.baseline.json";
export const GATE_REL = "scripts/audit/extension-artifact-display-gate.mjs";
export const LIST_BASE_VAR = "EXTENSION_ARTIFACT_DISPLAY_BASE";
const GATE = "extension-artifact-display";
const NOTE =
  "Extension artifact display gate (cinatra#4532): per pinned package of a kind other than artifact, the artifact display " +
  "it declares (`cinatra.artifact.ui`), a list that may only shrink. Shrink it with " +
  "`node scripts/audit/extension-artifact-display-gate.mjs --write-baseline` once the declaration leaves the package.";

export { diffWithList, listGrowth, parseList, ScannerError };

/** The one kind whose packs own an artifact display. */
export const ARTIFACT_KIND = "artifact";
/** The item of a display declared outside an artifact package. */
export const DISPLAY_ITEM = "cinatra.artifact.ui";

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The artifact display items of a pack of manifest kind `kind`: `[]` for an
 * artifact pack and for an absent or `null` `cinatra.artifact`;
 * `["cinatra.artifact.ui"]` for a plain-object block that carries `ui`. Any
 * other form is a scanner error "form not read yet" naming `label`.
 */
export function artifactDisplayItems(kind, packageJson, label = "package.json") {
  if (kind === ARTIFACT_KIND) return [];
  const block = packageJson?.cinatra?.artifact;
  if (block === undefined || block === null) return [];
  if (!isPlainObject(block)) throw new ScannerError(`form not read yet: ${label}: cinatra.artifact of a pack of kind ${JSON.stringify(kind)} is not an object`);
  if (!Object.prototype.hasOwnProperty.call(block, "ui")) {
    throw new ScannerError(`form not read yet: ${label}: cinatra.artifact of a pack of kind ${JSON.stringify(kind)} declares no ui (an artifact claim outside an artifact package is not read by this stage)`);
  }
  return [DISPLAY_ITEM];
}

/** The live items over the pinned packages: `{ items: { <package>: { count, items } }, packCount }`. Throws ScannerError. */
export function scanArtifactDisplays(root) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const items = Object.create(null);
  const packs = pinnedPacks(root);
  for (const { name, sha } of packs) {
    const { dir, rel } = packCheckout(root, name, sha);
    const entries = packFiles(dir, sha, rel);
    const pkg = readPinnedJson(dir, sha, entries.find((e) => e.rel === "package.json"), `${rel}/package.json`);
    if (pkg?.name !== name) throw new ScannerError(`${rel} at the pinned commit ${sha} names the package ${JSON.stringify(pkg?.name)}, not ${name}`);
    const kind = pkg?.cinatra?.kind;
    if (typeof kind !== "string" || !kind) throw new ScannerError(`the pinned pack ${name} (${rel}) has no readable cinatra.kind`);
    const found = artifactDisplayItems(kind, pkg, `${rel}/package.json at the pinned commit ${sha}`);
    if (found.length) items[name] = { count: found.length, items: found };
  }
  return { items, packCount: packs.length };
}

/** The list file's text. */
export function listDocument(items) {
  const sorted = Object.fromEntries(Object.keys(items).sort().map((k) => [k, { count: items[k].items.length, items: [...items[k].items].sort() }]));
  return `${JSON.stringify({ note: NOTE, items: sorted }, null, 2)}\n`;
}

/**
 * The committed list against the base (lib/floor-base-guard.mjs). A base that
 * cannot be read fails closed; a base that holds neither the list nor this
 * script is the introducing change and passes.
 */
export function checkListAgainstBase({ repoRoot = REPO_ROOT, env = process.env, headList }) {
  const result = compareFloorWithBase({ gate: GATE, envVar: LIST_BASE_VAR, floorPath: LIST_REL, headFloor: headList, parse: (text) => parseList(text), grown: listGrowth, repoRoot, env });
  if (result.status !== "unreadable" || !result.ref) return result;
  const listAtBase = readFileAtBase(repoRoot, result.ref, LIST_REL);
  const gateAtBase = readFileAtBase(repoRoot, result.ref, GATE_REL);
  if (listAtBase.ok || gateAtBase.ok) return result;
  if (/did not resolve/.test(listAtBase.reason ?? "")) return result;
  return {
    status: "introducing",
    ok: true,
    ref: result.ref,
    lines: [`[${GATE}] floor base guard: the base "${result.ref}" holds neither ${LIST_REL} nor ${GATE_REL} — this change introduces the gate, and its list is the seed.`],
  };
}

/**
 * The check of the test of record: the live items against the committed list,
 * and the committed list against the base (on a pull request's run the base is
 * origin/<GITHUB_BASE_REF>). Throws on a scanner error or an unreadable list.
 * Returns `{ fresh, stale, guard }`.
 */
export function checkRecord({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  const { items } = scanArtifactDisplays(repoRoot);
  const { fresh, stale } = diffWithList(items, list);
  const guard = checkListAgainstBase({ repoRoot, env, headList: list });
  return { fresh, stale, guard };
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

/** The command line. Returns the exit code. */
export function main(argv = process.argv.slice(2), { env = process.env, out = console } = {}) {
  const repoRoot = resolve(argValue(argv, "--repo-root") ?? REPO_ROOT);
  const listPath = join(repoRoot, LIST_REL);
  let scan;
  let list = null;
  try {
    scan = scanArtifactDisplays(repoRoot);
    if (existsSync(listPath)) {
      try {
        list = parseList(readFileSync(listPath, "utf8"));
      } catch (err) {
        throw new ScannerError(`${LIST_REL} is not a readable list (${err?.message ?? err})`);
      }
    }
  } catch (err) {
    out.error(`[${GATE}] SCANNER ERROR — ${err instanceof ScannerError ? err.message : err?.stack ?? err}`);
    return 2;
  }
  const total = Object.values(scan.items).reduce((n, e) => n + e.count, 0);
  const summary = `${total} artifactDisplays in ${Object.keys(scan.items).length} package(s) over ${scan.packCount} pinned package(s)`;
  // Every mode fails closed on a missing list: --report and --write-baseline never pass or seed without it.
  if (!list) {
    out.error(`[${GATE}] SCANNER ERROR — ${LIST_REL} is missing.`);
    return 2;
  }
  if (argv.includes("--report")) {
    out.log(`[${GATE}] ${summary}.`);
    for (const k of Object.keys(scan.items).sort()) {
      out.log(`  ${k}: ${scan.items[k].count}`);
      for (const i of scan.items[k].items) out.log(`    ${i}`);
    }
    return 0;
  }
  if (argv.includes("--write-baseline")) {
    const grew = diffWithList(scan.items, list).fresh;
    if (grew.length) {
      out.error(`[${GATE}] REFUSING --write-baseline — the list only shrinks:`);
      for (const g of grew) out.error(`  + ${g}`);
      return 1;
    }
    writeFileSync(listPath, listDocument(scan.items));
    out.log(`[${GATE}] wrote ${LIST_REL}: ${summary}.`);
    return 0;
  }
  let failed = false;
  const { fresh, stale } = diffWithList(scan.items, list);
  if (fresh.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — items the list does not hold (a package of a kind other than artifact declares no artifact display):`);
    for (const f of fresh) out.error(`  + ${f}`);
  }
  if (stale.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — recorded items that are gone (shrink the list: --write-baseline):`);
    for (const s of stale) out.error(`  - ${s}`);
  }
  if (!reportFloorGuard(checkListAgainstBase({ repoRoot, env, headList: list }), out)) failed = true;
  if (failed) {
    out.error(`[${GATE}] Fix: an artifact display belongs to an artifact package; move the cinatra.artifact.ui block into the artifact extension that owns the type.`);
    return 1;
  }
  out.log(`[${GATE}] OK — ${summary}; no new item.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
