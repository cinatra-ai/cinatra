#!/usr/bin/env node
// Extension setup page files gate (cinatra#4532, rule 11).
//
// THE RULE. A setup or settings PAGE FILE is shipped only by a connector
// package. The manifest generator (scripts/extensions/generate-extension-manifest.mjs,
// `entryFlags`) looks in every package for three files at fixed paths:
// `src/setup-page.tsx`, `src/settings-page.tsx` and
// `src/skills-settings-page.tsx`. The product uses what it finds for a
// connector only: `classifyUiSurface` returns null for every other kind (a
// page file makes a connector `bundled-react` without a declared
// `cinatra.uiSurface`), and the three generated loader maps (setup pages,
// settings pages, skills settings tabs) take only records of kind
// `connector`. The `hasSetupPage` / `hasSettingsPage` fields that the
// generator copies onto every record have no runtime reader. So the same file
// in a pack of another kind is a setup surface outside a connector package:
// dead in the product. A pinned pack whose `cinatra.kind` is not `connector`
// ships no file at one of those paths.
//
// WHERE IT RUNS. As the setup surface gate (extension-setup-surface-gate.mjs,
// rule 8), this is a gate of its own with its own list; it takes its list
// helpers from the UI imports gate, so it needs the dependencies installed.
// Its test of record (scripts/audit/__tests__/extension-setup-page-files-gate.test.mjs)
// runs in the root unit suite (the vitest include `scripts/audit/__tests__/**`,
// job "Perpetual core invariants", after the install, with the pinned
// extension tree cloned), and on a pull request it also compares the recorded
// list with the base.
//
// WHAT THE GATE READS. Over the pinned packages (both locks plus
// `cinatra.devExtensions`: the code gate's `pinnedPacks`), each pack's tree
// listing and `package.json` from its PINNED COMMIT in its own git checkout
// (the code gate's `packCheckout`, `packFiles`, `readPinnedJson`), never the
// working tree or the index.
//   - The pack: every pinned pack; its kind is the manifest's `cinatra.kind`.
//     A pack of kind `connector` (spelled exactly) is not read further.
//   - The position: the pack's tree at the pinned commit, at the EXACT paths
//     of SETUP_PAGE_FILES (the generator's own list; a test fails when the
//     generator's source no longer names each of them).
//   - The item: `<path>` when the tree has a regular file (a blob, git mode
//     100644 or 100755) at that exact path, or a directory of that name (an
//     entry under `<path>/`): the generator tests presence with `existsSync`,
//     which is true for both.
//   - Not read by this stage (no item, no error): a symlink (git mode 120000)
//     or a gitlink (160000) at that exact path. `existsSync` follows a link,
//     so whether the product takes it depends on the link's target; resolving
//     a target inside a pinned tree is a later stage.
//
// NOT READ HERE (stated, with the reason):
//   - Other file names or places (`src/pages/<x>-settings-page.tsx`, a test
//     named after a page, a `.jsx` or `.ts` page): the generator does not look
//     for them, so the product does not use them. Next stage, with the reach
//     rules (UI modules the declared surfaces do not reach).
//   - The `./setup-page` and `./settings-page` export subpaths of
//     package.json (EXTENSION_PACKAGE_EXPORT_CONTRACTS in
//     packages/sdk-extensions/src/register.ts): the loader maps name them only
//     for a connector with the file; next stage.
//   - A symlink or a gitlink at one of the exact paths (see above): next
//     stage, with the resolution of a link target inside the pinned tree.
//   - `cinatra.uiSurface`: rule 8 (extension-setup-surface-gate.mjs).
//   - `cinatra.configSchema`: read by the product for every kind; next stage
//     of rule 8.
//
// STATED LIMITS. The rule reads the files the product looks for. A pack that
// disguises a setup page on purpose (another file name or place, a page file
// written at build time, a page registered only at run time) is not caught;
// that needs someone to evade the rule deliberately.
//
// FAIL CLOSED (exit 2, never a pass): everything the code gate's pinned-tree
// reading refuses (an absent extension tree, a pack not checked out or without
// its pinned commit, an unreadable tree or manifest, a manifest naming another
// package), a manifest without a readable `cinatra.kind`, a missing list (in
// every mode) and an unreadable list (an entry without a reason included).
//
// THE LIST (extension-setup-page-files-gate.baseline.json) holds per package
// the recorded items and the reason they are held (`reason`, a non-empty
// text; an entry without one makes the list unreadable), seeded once. It is
// empty today: no pinned pack of another kind ships such a file. The head's
// items must be held by it; a recorded item that is gone is stale and fails
// until `--write-baseline` shrinks the list (keeping each remaining entry's
// reason); `--write-baseline` never adds an item.
// EXTENSION_SETUP_PAGE_FILES_BASE=<ref> (or the pull request's base branch)
// refuses a list that holds an item the base does not hold, with the shared
// floor base guard (lib/floor-base-guard.mjs): a base that cannot be read
// fails closed, and a base that holds neither the list nor this script is the
// introducing change.
//
// Usage:
//   node scripts/audit/extension-setup-page-files-gate.mjs                  # check
//   node scripts/audit/extension-setup-page-files-gate.mjs --report         # print the items
//   node scripts/audit/extension-setup-page-files-gate.mjs --write-baseline # shrink the list
// Exit 0 = clean, 1 = findings, 2 = scanner error.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson, ScannerError } from "./agent-extension-code-gate.mjs";
import { diffWithList, listGrowth, parseList as parseItemList } from "./agent-extension-ui-imports-gate.mjs";
import { compareFloorWithBase, readFileAtBase, reportFloorGuard } from "./lib/floor-base-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const LIST_REL = "scripts/audit/extension-setup-page-files-gate.baseline.json";
export const GATE_REL = "scripts/audit/extension-setup-page-files-gate.mjs";
export const LIST_BASE_VAR = "EXTENSION_SETUP_PAGE_FILES_BASE";
/** The generator whose `entryFlags` list SETUP_PAGE_FILES copies. */
export const GENERATOR_REL = "scripts/extensions/generate-extension-manifest.mjs";
const GATE = "extension-setup-page-files";
const NOTE =
  "Extension setup page files gate (cinatra#4532): per pinned package of a kind other than connector, the setup or " +
  "settings page files it ships at the paths the manifest generator looks for, with the reason they are held, a list that " +
  "may only shrink. Shrink it with `node scripts/audit/extension-setup-page-files-gate.mjs --write-baseline` once the file " +
  "leaves the package.";

export { diffWithList, listGrowth, ScannerError };

/** The one kind whose packs ship a setup or settings page file. */
export const CONNECTOR_KIND = "connector";
/**
 * The exact paths the generator looks for (`entryFlags` in
 * scripts/extensions/generate-extension-manifest.mjs: hasSetupPage,
 * hasSettingsPage, hasSkillsSettingsPage). The generator does not export
 * them; the test holds this copy against its source.
 */
export const SETUP_PAGE_FILES = Object.freeze(["src/setup-page.tsx", "src/settings-page.tsx", "src/skills-settings-page.tsx"]);

/**
 * The list file's entries: `{ <package>: { count, items, reason } }`. Throws
 * when the text is no list or an entry has no non-empty `reason`.
 */
export function parseList(text) {
  const out = parseItemList(text);
  const raw = JSON.parse(text).items;
  for (const k of Object.keys(out)) {
    const reason = raw[k].reason;
    if (typeof reason !== "string" || !reason.trim()) throw new Error(`the entry ${JSON.stringify(k)} has no reason`);
    out[k].reason = reason;
  }
  return out;
}

/** The git modes of a regular file (blob) in a tree listing. */
export const REGULAR_FILE_MODES = Object.freeze(["100644", "100755"]);

/**
 * The setup page file items of a pack of manifest kind `kind` whose pinned
 * tree lists `entries` (`packFiles`' `{ rel, mode }`): `[]` for a connector
 * pack; else each path of SETUP_PAGE_FILES that the tree has as a regular
 * file at that exact path or as a directory of that name, in the list's
 * order. A symlink or a gitlink at the exact path is not read by this stage.
 */
export function setupPageFileItems(kind, entries) {
  if (kind === CONNECTOR_KIND) return [];
  return SETUP_PAGE_FILES.filter((path) =>
    entries.some((e) => (e.rel === path && REGULAR_FILE_MODES.includes(e.mode)) || e.rel.startsWith(`${path}/`)),
  );
}

/** The live items over the pinned packages: `{ items: { <package>: { count, items } }, packCount }`. Throws ScannerError. */
export function scanSetupPageFiles(root) {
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
    const found = setupPageFileItems(kind, entries);
    if (found.length) items[name] = { count: found.length, items: found };
  }
  return { items, packCount: packs.length };
}

/** The list file's text. Each entry's reason comes from the entry itself, else from `reasons` (the prior list). */
export function listDocument(items, reasons = {}) {
  const sorted = Object.fromEntries(
    Object.keys(items)
      .sort()
      .map((k) => [k, { count: items[k].items.length, items: [...items[k].items].sort(), reason: items[k].reason ?? reasons[k]?.reason }]),
  );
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
  const { items } = scanSetupPageFiles(repoRoot);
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
    scan = scanSetupPageFiles(repoRoot);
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
  const summary = `${total} setupPageFiles in ${Object.keys(scan.items).length} package(s) over ${scan.packCount} pinned package(s)`;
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
    writeFileSync(listPath, listDocument(scan.items, list));
    out.log(`[${GATE}] wrote ${LIST_REL}: ${summary}.`);
    return 0;
  }
  let failed = false;
  const { fresh, stale } = diffWithList(scan.items, list);
  if (fresh.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — items the list does not hold (a package of a kind other than connector ships no setup or settings page file):`);
    for (const f of fresh) out.error(`  + ${f}`);
  }
  if (stale.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — recorded items that are gone (shrink the list: --write-baseline):`);
    for (const s of stale) out.error(`  - ${s}`);
  }
  if (!reportFloorGuard(checkListAgainstBase({ repoRoot, env, headList: list }), out)) failed = true;
  if (failed) {
    out.error(`[${GATE}] Fix: a setup or settings page belongs to a connector package; move the page into the connector that owns the setup surface, or remove it.`);
    return 1;
  }
  out.log(`[${GATE}] OK — ${summary}; no new item.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
