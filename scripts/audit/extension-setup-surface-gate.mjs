#!/usr/bin/env node
// Extension setup surface gate (cinatra#4532, rule 8).
//
// THE RULE. A connector owns its setup surface; no other kind does. The
// manifest declares a setup surface with two `cinatra` keys:
//   - `cinatra.uiSurface` ("schema-config" | "bundled-react", UI_SURFACE_KINDS
//     in packages/sdk-extensions/src/manifest.ts). The product reads it for a
//     connector only: `classifyUiSurface` and `classifyConnectorUiSurfaceErrors`
//     in scripts/extensions/generate-extension-manifest.mjs return null / no
//     error for every other kind, and the runtime install surface
//     (src/lib/connector-runtime-install-surface.ts) serves the connector
//     handler.
//   - `cinatra.configSchema` (the schema-config DATA the host renders the
//     setup page from: src/lib/extension-schema-config.ts,
//     src/lib/connector-ui-render.ts). The generator validates it for a
//     connector only. No contract admits it for another kind (the artifact key
//     allowlist ARTIFACT_ALLOWED_CINATRA_KEYS does not hold it). Two places
//     carry it without a kind filter: the generator copies it onto every
//     record, and src/lib/mcp-server-write-actions.ts scans every record's
//     configSchema for the external MCP write actions. That is an unfiltered
//     read of the connector's surface, not a use for another kind: a
//     configSchema in another kind's pack would reach those places
//     unvalidated. So it is read here.
// So a pinned pack whose `cinatra.kind` is not `connector` declares neither key.
//
// WHERE IT RUNS. As the artifact display gate (extension-artifact-display-gate.mjs),
// this is a gate of its own with its own list; it takes its list helpers from
// the UI imports gate, so it needs the dependencies installed. Its test of
// record (scripts/audit/__tests__/extension-setup-surface-gate.test.mjs) runs
// in the root unit suite (the vitest include `scripts/audit/__tests__/**`, job
// "Perpetual core invariants", after the install, with the pinned extension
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
//     A pack of kind `connector` (spelled exactly) is not read further.
//   - The positions: `cinatra.uiSurface` and `cinatra.configSchema` of a pack
//     of another kind. Absent or `null` declares nothing (the product reads
//     `null` as no declaration; absent is the real form of every such pack
//     today).
//   - The items: `cinatra.uiSurface` when its value is "schema-config" or
//     "bundled-react"; `cinatra.configSchema` when its value is a plain object.
//   - Form not read yet (a scanner error, never a pass): any other value in
//     either position (another string, a number, a boolean, an array; an
//     object for uiSurface).
//
// NOT READ HERE (stated, with the reason):
//   - The setup and settings page FILES the generator looks for (`entryFlags`:
//     `src/setup-page.tsx` and its kin), which make a connector `bundled-react`
//     without a declared uiSurface: next stage.
//   - `cinatra.envOverrides`, `cinatra.requestedHostPorts` and other loader
//     fields: not a setup surface.
//   - `cinatra.artifact.ui`: rule 7 (extension-artifact-display-gate.mjs).
//
// STATED LIMITS. The rule reads the declaration the product reads. A pack that
// disguises a setup surface on purpose (another key, a manifest written at
// build time, a surface built only at run time) is not caught; that needs
// someone to evade the rule deliberately.
//
// FAIL CLOSED (exit 2, never a pass): everything the code gate's pinned-tree
// reading refuses (an absent extension tree, a pack not checked out or without
// its pinned commit, an unreadable tree or manifest, a manifest naming another
// package), a manifest without a readable `cinatra.kind`, a form not read yet,
// and an unreadable list.
//
// THE LIST (extension-setup-surface-gate.baseline.json) holds per package the
// recorded items, seeded once. It is empty today: no pinned pack of another
// kind declares a setup surface. The head's items must be held by it; a
// recorded item that is gone is stale and fails until `--write-baseline`
// shrinks the list; `--write-baseline` never adds an item to an existing list.
// EXTENSION_SETUP_SURFACE_BASE=<ref> (or the pull request's base branch)
// refuses a list that holds an item the base does not hold, with the shared
// floor base guard (lib/floor-base-guard.mjs): a base that cannot be read
// fails closed, and a base that holds neither the list nor this script is the
// introducing change.
//
// Usage:
//   node scripts/audit/extension-setup-surface-gate.mjs                  # check
//   node scripts/audit/extension-setup-surface-gate.mjs --report         # print the items
//   node scripts/audit/extension-setup-surface-gate.mjs --write-baseline # shrink the list (or write the first one)
// Exit 0 = clean, 1 = findings, 2 = scanner error.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson, ScannerError } from "./agent-extension-code-gate.mjs";
import { diffWithList, listGrowth, parseList } from "./agent-extension-ui-imports-gate.mjs";
import { compareFloorWithBase, readFileAtBase, reportFloorGuard } from "./lib/floor-base-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const LIST_REL = "scripts/audit/extension-setup-surface-gate.baseline.json";
export const GATE_REL = "scripts/audit/extension-setup-surface-gate.mjs";
export const LIST_BASE_VAR = "EXTENSION_SETUP_SURFACE_BASE";
const GATE = "extension-setup-surface";
const NOTE =
  "Extension setup surface gate (cinatra#4532): per pinned package of a kind other than connector, the setup surface " +
  "it declares (`cinatra.uiSurface`, `cinatra.configSchema`), a list that may only shrink. Shrink it with " +
  "`node scripts/audit/extension-setup-surface-gate.mjs --write-baseline` once the declaration leaves the package.";

export { diffWithList, listGrowth, parseList, ScannerError };

/** The one kind whose packs own a setup surface. */
export const CONNECTOR_KIND = "connector";
/** The declared surface kinds (UI_SURFACE_KINDS in packages/sdk-extensions/src/manifest.ts). */
export const UI_SURFACE_VALUES = Object.freeze(["schema-config", "bundled-react"]);
export const UI_SURFACE_ITEM = "cinatra.uiSurface";
export const CONFIG_SCHEMA_ITEM = "cinatra.configSchema";

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The setup surface items of a pack of manifest kind `kind`: `[]` for a
 * connector pack and for absent or `null` keys; `"cinatra.configSchema"` for a
 * plain-object configSchema and `"cinatra.uiSurface"` for a declared surface
 * kind, sorted. Any other form is a scanner error "form not read yet" naming
 * `label`.
 */
export function setupSurfaceItems(kind, packageJson, label = "package.json") {
  if (kind === CONNECTOR_KIND) return [];
  const cin = packageJson?.cinatra ?? {};
  const found = [];
  const schema = cin.configSchema;
  if (schema !== undefined && schema !== null) {
    if (!isPlainObject(schema)) throw new ScannerError(`form not read yet: ${label}: cinatra.configSchema of a pack of kind ${JSON.stringify(kind)} is not an object`);
    found.push(CONFIG_SCHEMA_ITEM);
  }
  const surface = cin.uiSurface;
  if (surface !== undefined && surface !== null) {
    if (typeof surface !== "string" || !UI_SURFACE_VALUES.includes(surface)) {
      throw new ScannerError(`form not read yet: ${label}: cinatra.uiSurface of a pack of kind ${JSON.stringify(kind)} is not "schema-config" or "bundled-react"`);
    }
    found.push(UI_SURFACE_ITEM);
  }
  return found;
}

/** The live items over the pinned packages: `{ items: { <package>: { count, items } }, packCount }`. Throws ScannerError. */
export function scanSetupSurfaces(root) {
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
    const found = setupSurfaceItems(kind, pkg, `${rel}/package.json at the pinned commit ${sha}`);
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
  const { items } = scanSetupSurfaces(repoRoot);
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
    scan = scanSetupSurfaces(repoRoot);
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
  const summary = `${total} setupSurfaces in ${Object.keys(scan.items).length} package(s) over ${scan.packCount} pinned package(s)`;
  if (argv.includes("--report")) {
    out.log(`[${GATE}] ${summary}.`);
    for (const k of Object.keys(scan.items).sort()) {
      out.log(`  ${k}: ${scan.items[k].count}`);
      for (const i of scan.items[k].items) out.log(`    ${i}`);
    }
    return 0;
  }
  if (argv.includes("--write-baseline")) {
    if (list) {
      const grew = diffWithList(scan.items, list).fresh;
      if (grew.length) {
        out.error(`[${GATE}] REFUSING --write-baseline — the list only shrinks:`);
        for (const g of grew) out.error(`  + ${g}`);
        return 1;
      }
    }
    writeFileSync(listPath, listDocument(scan.items));
    out.log(`[${GATE}] wrote ${LIST_REL}: ${summary}.`);
    return 0;
  }
  if (!list) {
    out.error(`[${GATE}] SCANNER ERROR — ${LIST_REL} is missing.`);
    return 2;
  }
  let failed = false;
  const { fresh, stale } = diffWithList(scan.items, list);
  if (fresh.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — items the list does not hold (a package of a kind other than connector declares no setup surface):`);
    for (const f of fresh) out.error(`  + ${f}`);
  }
  if (stale.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — recorded items that are gone (shrink the list: --write-baseline):`);
    for (const s of stale) out.error(`  - ${s}`);
  }
  if (!reportFloorGuard(checkListAgainstBase({ repoRoot, env, headList: list }), out)) failed = true;
  if (failed) {
    out.error(`[${GATE}] Fix: a setup surface belongs to a connector package; move cinatra.uiSurface and cinatra.configSchema into the connector extension that talks to the outside system.`);
    return 1;
  }
  out.log(`[${GATE}] OK — ${summary}; no new item.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
