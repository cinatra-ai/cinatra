#!/usr/bin/env node
// Extension dashboard contribution gate (cinatra#4532, rule 9).
//
// THE RULE. An artifact package owns a ready-made dashboard; no other kind
// does. The manifest declares it with `cinatra.dashboardContribution`. The
// product reads it for an artifact only: `resolveDashboardContributionClaim`
// (packages/sdk-extensions/src/dashboard-contribution-contract.ts, with its
// byte mirror in scripts/extensions/generate-extension-manifest.mjs) returns
// null for every other kind (DASHBOARD_CONTRIBUTION_CARRIER_KINDS is
// ["artifact"]); the adoption reconciler (src/lib/dashboards/
// reconcile-contribution-adoptions.ts) and the template reconciler skip every
// other kind, the catalog facet (packages/marketplace-sync/src/
// package-mapper.ts) is false for every other kind, and the publish check
// (`validateDashboardContributionForPublish`) refuses it on every other kind.
// So a pinned pack whose `cinatra.kind` is not `artifact` declares no
// `cinatra.dashboardContribution`.
//
// WHERE IT RUNS. As the setup surface gate (extension-setup-surface-gate.mjs),
// this is a gate of its own with its own list; it takes its list helpers from
// the UI imports gate, so it needs the dependencies installed. Its test of
// record (scripts/audit/__tests__/extension-dashboard-contribution-gate.test.mjs)
// runs in the root unit suite (the vitest include `scripts/audit/__tests__/**`,
// job "Perpetual core invariants", after the install, with the pinned extension
// tree cloned), and on a pull request it also compares the recorded list with
// the base.
//
// WHAT THE GATE READS. Over the pinned packages (both locks plus
// `cinatra.devExtensions`: the code gate's `pinnedPacks`), each pack's
// `package.json` from its PINNED COMMIT in its own git checkout (the code
// gate's `packCheckout`, `packFiles`, `readPinnedJson`), never the working
// tree or the index. The manifest is parsed as JSON; nothing is matched as
// text.
//   - The pack: every pinned pack; its kind is the manifest's `cinatra.kind`.
//     A pack of kind `artifact` (spelled exactly) is not read further.
//   - The position: `cinatra.dashboardContribution` of a pack of another kind.
//     Absent or `null` declares nothing (absent is the real form of every such
//     pack today).
//   - The item: `cinatra.dashboardContribution` when its value is a plain JSON
//     object, the one form the product reads (`isPlainObject` in the resolver).
//     No pinned pack declares the key today, of any kind.
//   - Form not read yet (a scanner error, never a pass): any other value in
//     that position (a string, a number, a boolean, an array).
//
// NOT READ HERE (stated, with the reason):
//   - The artifact type claim (`cinatra.artifact` without `ui`) outside an
//     artifact package: next stage.
//   - The dashboard template FILES an artifact pack ships (the sidecar, a
//     `form:"dashboard"` template): read only for an artifact pack by the
//     product; not a manifest declaration.
//   - `cinatra.artifact.ui`: rule 7 (extension-artifact-display-gate.mjs);
//     `cinatra.uiSurface`: rule 8 (extension-setup-surface-gate.mjs).
//
// STATED LIMITS. The rule reads the declaration the product reads. A pack that
// disguises a dashboard contribution on purpose (another key, a manifest
// written at build time, a dashboard built only at run time) is not caught;
// that needs someone to evade the rule deliberately.
//
// FAIL CLOSED (exit 2, never a pass): everything the code gate's pinned-tree
// reading refuses (an absent extension tree, a pack not checked out or without
// its pinned commit, an unreadable tree or manifest, a manifest naming another
// package), a manifest without a readable `cinatra.kind`, a form not read yet,
// and an unreadable or missing list, in every mode.
//
// THE LIST (extension-dashboard-contribution-gate.baseline.json) holds per
// package the recorded items, seeded once. It is empty today: no pinned pack of
// another kind declares a dashboard contribution. The head's items must be held
// by it; a recorded item that is gone is stale and fails until
// `--write-baseline` shrinks the list; `--write-baseline` never adds an item to
// an existing list and never writes a missing one.
// EXTENSION_DASHBOARD_CONTRIBUTION_BASE=<ref> (or the pull request's base
// branch) refuses a list that holds an item the base does not hold, with the
// shared floor base guard (lib/floor-base-guard.mjs): a base that cannot be
// read fails closed, and a base that holds neither the list nor this script is
// the introducing change.
//
// Usage:
//   node scripts/audit/extension-dashboard-contribution-gate.mjs                  # check
//   node scripts/audit/extension-dashboard-contribution-gate.mjs --report         # print the items
//   node scripts/audit/extension-dashboard-contribution-gate.mjs --write-baseline # shrink the list
// Exit 0 = clean, 1 = findings, 2 = scanner error.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson, ScannerError } from "./agent-extension-code-gate.mjs";
import { diffWithList, listGrowth, parseList } from "./agent-extension-ui-imports-gate.mjs";
import { compareFloorWithBase, readFileAtBase, reportFloorGuard } from "./lib/floor-base-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const LIST_REL = "scripts/audit/extension-dashboard-contribution-gate.baseline.json";
export const GATE_REL = "scripts/audit/extension-dashboard-contribution-gate.mjs";
export const LIST_BASE_VAR = "EXTENSION_DASHBOARD_CONTRIBUTION_BASE";
const GATE = "extension-dashboard-contribution";
const NOTE =
  "Extension dashboard contribution gate (cinatra#4532): per pinned package of a kind other than artifact, the dashboard " +
  "contribution it declares (`cinatra.dashboardContribution`), a list that may only shrink. Shrink it with " +
  "`node scripts/audit/extension-dashboard-contribution-gate.mjs --write-baseline` once the declaration leaves the package.";

export { diffWithList, listGrowth, parseList, ScannerError };

/** The one kind whose packs carry a dashboard contribution (DASHBOARD_CONTRIBUTION_CARRIER_KINDS). */
export const ARTIFACT_KIND = "artifact";
export const DASHBOARD_CONTRIBUTION_ITEM = "cinatra.dashboardContribution";

const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * The dashboard contribution items of a pack of manifest kind `kind`: `[]` for
 * an artifact pack and for an absent or `null` claim;
 * `["cinatra.dashboardContribution"]` for a plain object. Any other form is a
 * scanner error "form not read yet" naming `label`.
 */
export function dashboardContributionItems(kind, packageJson, label = "package.json") {
  if (kind === ARTIFACT_KIND) return [];
  const claim = packageJson?.cinatra?.dashboardContribution;
  if (claim === undefined || claim === null) return [];
  if (!isPlainObject(claim)) {
    throw new ScannerError(`form not read yet: ${label}: cinatra.dashboardContribution of a pack of kind ${JSON.stringify(kind)} is not an object`);
  }
  return [DASHBOARD_CONTRIBUTION_ITEM];
}

/** The live items over the pinned packages: `{ items: { <package>: { count, items } }, packCount }`. Throws ScannerError. */
export function scanDashboardContributions(root) {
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
    const found = dashboardContributionItems(kind, pkg, `${rel}/package.json at the pinned commit ${sha}`);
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
 * origin/<GITHUB_BASE_REF>). Throws on a scanner error or an unreadable or
 * missing list. Returns `{ fresh, stale, guard }`.
 */
export function checkRecord({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  const { items } = scanDashboardContributions(repoRoot);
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
    scan = scanDashboardContributions(repoRoot);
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
  // Every mode needs the recorded list: a report or a write without it would pass, or seed a
  // second time, where the default run fails closed.
  if (!list) {
    out.error(`[${GATE}] SCANNER ERROR — ${LIST_REL} is missing.`);
    return 2;
  }
  const total = Object.values(scan.items).reduce((n, e) => n + e.count, 0);
  const summary = `${total} dashboardContributions in ${Object.keys(scan.items).length} package(s) over ${scan.packCount} pinned package(s)`;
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
    out.error(`[${GATE}] FAIL — items the list does not hold (a package of a kind other than artifact declares no dashboard contribution):`);
    for (const f of fresh) out.error(`  + ${f}`);
  }
  if (stale.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — recorded items that are gone (shrink the list: --write-baseline):`);
    for (const s of stale) out.error(`  - ${s}`);
  }
  if (!reportFloorGuard(checkListAgainstBase({ repoRoot, env, headList: list }), out)) failed = true;
  if (failed) {
    out.error(`[${GATE}] Fix: a ready-made dashboard belongs to an artifact package; move cinatra.dashboardContribution into the artifact extension of the type it shows.`);
    return 1;
  }
  out.log(`[${GATE}] OK — ${summary}; no new item.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
