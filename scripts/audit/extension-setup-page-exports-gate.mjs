#!/usr/bin/env node
// Extension setup page exports gate (cinatra#4532, rule 12).
//
// THE RULE. A setup or settings page EXPORT SUBPATH is declared only by a
// connector package. EXTENSION_PACKAGE_EXPORT_CONTRACTS
// (packages/sdk-extensions/src/register.ts) names four package `exports`
// subpaths; its comment gives `./setup-page` and `./settings-page` to
// connectors. The product reads those two subpaths in one place only: the
// manifest generator (scripts/extensions/generate-extension-manifest.mjs)
// emits `<package>/setup-page` and `<package>/settings-page` into the setup
// and settings page loader maps, and both maps are built from records of kind
// `connector` only. No loader, runtime reader or conformance check accepts
// them for another kind (the constant itself is only re-exported by the SDK
// index). So the same subpath in a pack of another kind is a setup surface
// outside a connector package: dead in the product. A pinned pack whose
// `cinatra.kind` is not `connector` declares neither subpath.
//
// WHERE IT RUNS. As the setup page files gate (rule 11), this is a gate of its
// own with its own list; it takes its list helpers from the UI imports gate,
// so it needs the dependencies installed. Its test of record
// (scripts/audit/__tests__/extension-setup-page-exports-gate.test.mjs) runs in
// the root unit suite (the vitest include `scripts/audit/__tests__/**`, job
// "Perpetual core invariants", after the install, with the pinned extension
// tree cloned), and on a pull request it also compares the recorded list with
// the base.
//
// WHAT THE GATE READS. Over the pinned packages (both locks plus
// `cinatra.devExtensions`: the code gate's `pinnedPacks`), each pack's
// `package.json` from its PINNED COMMIT in its own git checkout (the code
// gate's `packCheckout`, `packFiles`, `readPinnedJson`), parsed as JSON, never
// the working tree or the index.
//   - The pack: every pinned pack; its kind is the manifest's `cinatra.kind`.
//     A pack of kind `connector` (spelled exactly) is not read further.
//   - The position: the top-level `exports` value of the manifest. The pinned
//     packs use two forms today: `exports` absent, or an object whose keys are
//     all subpaths (each key starts with ".").
//   - The item: `exports["<key>"]` for a key of that object that is EXACTLY one
//     of CONNECTOR_ONLY_EXPORT_SUBPATHS, whatever its value (a string, a
//     condition object, an array, null).
//   - No item, by definition: `exports` absent declares nothing; a string
//     names the package root (".") only; an empty object declares nothing; an
//     object whose keys are all conditions (no key starts with ".") is the
//     target of "." only, and Node allows no subpath key below a condition, so
//     neither form can hold a subpath key.
//   - Scanner error "a form not read yet" (exit 2, never a pass): `exports` as
//     an array, null, a number or a boolean; an object that mixes subpath keys
//     and condition keys; a subpath pattern (a key with `*`) that could match
//     one of the subpaths as Node matches a pattern (the text before the `*`
//     is a prefix, the text after it a suffix, the `*` takes at least one
//     character), or a key with more than one `*`; a folder mapping (a key
//     ending in "/") that is a prefix of one of the subpaths.
//
// THE SUBPATHS. CONNECTOR_ONLY_EXPORT_SUBPATHS is a copy of the contract's
// connector subpaths, and OTHER_KIND_EXPORT_SUBPATHS names the contract's
// other subpaths with the reason they are not read; the contract is
// TypeScript and not importable from this script. The test parses register.ts
// with the TypeScript parser and fails when the contract's subpaths differ
// from the two lists together, and it holds the generator's two loader maps to
// connector records.
//
// NOT READ HERE (stated, with the reason):
//   - `./skills-settings-page`: the generator emits it for connectors only, but
//     the contract does not name it; next stage.
//   - The value behind a key (whether the target file exists or is the
//     generator's page file): rule 11 reads the page files.
//   - `./mcp-module`, `./register`: the contract gives them to other kinds too
//     (OTHER_KIND_EXPORT_SUBPATHS).
//   - Nested `exports` below a subpath key, `publishConfig.exports`, a
//     tsconfig path alias, config/build-config.manifest.json aliases: next
//     stage.
//
// STATED LIMITS. The rule reads the subpaths the product looks for. A pack
// that disguises a setup subpath on purpose (an `exports` written at build or
// publish time, an import through another subpath or a deep path) is not
// caught; that needs someone to evade the rule deliberately.
//
// FAIL CLOSED (exit 2, never a pass): everything the code gate's pinned-tree
// reading refuses (an absent extension tree, a pack not checked out or without
// its pinned commit, an unreadable tree or manifest, a manifest naming another
// package), a manifest without a readable `cinatra.kind`, an `exports` form not
// read yet (above), a missing list (in every mode) and an unreadable list (an
// entry without a reason included).
//
// THE LIST (extension-setup-page-exports-gate.baseline.json) holds per package
// the recorded items and the reason they are held (`reason`, a non-empty
// text; an entry without one makes the list unreadable), seeded once. It is
// empty today: no pinned pack of another kind declares such a subpath. The
// head's items must be held by it; a recorded item that is gone is stale and
// fails until `--write-baseline` shrinks the list (keeping each remaining
// entry's reason); `--write-baseline` never adds an item.
// EXTENSION_SETUP_PAGE_EXPORTS_BASE=<ref> (or the pull request's base branch)
// refuses a list that holds an item the base does not hold, with the shared
// floor base guard (lib/floor-base-guard.mjs): a base that cannot be read
// fails closed, and a base that holds neither the list nor this script is the
// introducing change.
//
// Usage:
//   node scripts/audit/extension-setup-page-exports-gate.mjs                  # check
//   node scripts/audit/extension-setup-page-exports-gate.mjs --report         # print the items
//   node scripts/audit/extension-setup-page-exports-gate.mjs --write-baseline # shrink the list
// Exit 0 = clean, 1 = findings, 2 = scanner error.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson, ScannerError } from "./agent-extension-code-gate.mjs";
import { diffWithList, listGrowth, parseList as parseItemList } from "./agent-extension-ui-imports-gate.mjs";
import { compareFloorWithBase, readFileAtBase, reportFloorGuard } from "./lib/floor-base-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const LIST_REL = "scripts/audit/extension-setup-page-exports-gate.baseline.json";
export const GATE_REL = "scripts/audit/extension-setup-page-exports-gate.mjs";
export const LIST_BASE_VAR = "EXTENSION_SETUP_PAGE_EXPORTS_BASE";
const GATE = "extension-setup-page-exports";
const NOTE =
  "Extension setup page exports gate (cinatra#4532): per pinned package of a kind other than connector, the setup or " +
  "settings page export subpaths its package.json declares, with the reason they are held, a list that may only shrink. " +
  "Shrink it with `node scripts/audit/extension-setup-page-exports-gate.mjs --write-baseline` once the subpath leaves the package.";

export { diffWithList, listGrowth, ScannerError };

/** The one kind whose packs declare a setup or settings page export subpath. */
export const CONNECTOR_KIND = "connector";
/** The contract's connector subpaths (EXTENSION_PACKAGE_EXPORT_CONTRACTS); the test holds this copy against register.ts. */
export const CONNECTOR_ONLY_EXPORT_SUBPATHS = Object.freeze(["./setup-page", "./settings-page"]);
/** The contract's other subpaths, each with the reason this gate does not read it. */
export const OTHER_KIND_EXPORT_SUBPATHS = Object.freeze({
  "./register": "the one universal contract: every kind exposes it",
  "./mcp-module": "for every MCP-capability kind, not for connectors only",
});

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

/** The subpath that a pattern key (exactly one `*`) could match, as Node matches it; null when none. */
function patternMatch(key) {
  const star = key.indexOf("*");
  const base = key.slice(0, star);
  const trailer = key.slice(star + 1);
  return CONNECTOR_ONLY_EXPORT_SUBPATHS.find((s) => s.length >= key.length && s.startsWith(base) && s.endsWith(trailer)) ?? null;
}

function typeLabel(value) {
  if (value === null) return "a null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/**
 * The export subpath items of a pack of manifest kind `kind` whose manifest
 * has the top-level `exports` value `exportsValue` (undefined when absent):
 * `[]` for a connector pack; else `exports["<key>"]` for each key of a subpath
 * object that is one of CONNECTOR_ONLY_EXPORT_SUBPATHS, sorted. Throws a
 * ScannerError naming `where` for a form not read yet.
 */
export function setupPageExportItems(kind, exportsValue, where) {
  if (kind === CONNECTOR_KIND) return [];
  if (exportsValue === undefined || typeof exportsValue === "string") return [];
  // `what` follows "package.json `exports`" directly (" is ...", ": the ...").
  const notYet = (what) => new ScannerError(`${where}: package.json \`exports\`${what}, a form not read yet`);
  if (exportsValue === null || typeof exportsValue !== "object" || Array.isArray(exportsValue)) throw notYet(` is ${typeLabel(exportsValue)}`);
  const keys = Object.keys(exportsValue);
  const subpathKeys = keys.filter((k) => k.startsWith("."));
  if (subpathKeys.length === 0) return [];
  if (subpathKeys.length !== keys.length) throw notYet(" mixes subpath keys and condition keys");
  const items = [];
  for (const key of keys) {
    if (CONNECTOR_ONLY_EXPORT_SUBPATHS.includes(key)) {
      items.push(`exports[${JSON.stringify(key)}]`);
      continue;
    }
    const stars = key.split("*").length - 1;
    if (stars > 1) throw notYet(`: the subpath pattern ${JSON.stringify(key)} has more than one \`*\``);
    if (stars === 1) {
      const hit = patternMatch(key);
      if (hit) throw notYet(`: the subpath pattern ${JSON.stringify(key)} could match ${JSON.stringify(hit)}`);
      continue;
    }
    if (key.endsWith("/")) {
      const hit = CONNECTOR_ONLY_EXPORT_SUBPATHS.find((s) => s.startsWith(key));
      if (hit) throw notYet(`: the folder mapping ${JSON.stringify(key)} could match ${JSON.stringify(hit)}`);
    }
  }
  return items.sort();
}

/** The live items over the pinned packages: `{ items: { <package>: { count, items } }, packCount }`. Throws ScannerError. */
export function scanSetupPageExports(root) {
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
    const exportsValue = Object.prototype.hasOwnProperty.call(pkg, "exports") ? pkg.exports : undefined;
    const found = setupPageExportItems(kind, exportsValue, `the pinned pack ${name} (${rel})`);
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
  const { items } = scanSetupPageExports(repoRoot);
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
    scan = scanSetupPageExports(repoRoot);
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
  const summary = `${total} setupPageExports in ${Object.keys(scan.items).length} package(s) over ${scan.packCount} pinned package(s)`;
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
    out.error(`[${GATE}] FAIL — items the list does not hold (a package of a kind other than connector declares no setup or settings page export subpath):`);
    for (const f of fresh) out.error(`  + ${f}`);
  }
  if (stale.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — recorded items that are gone (shrink the list: --write-baseline):`);
    for (const s of stale) out.error(`  - ${s}`);
  }
  if (!reportFloorGuard(checkListAgainstBase({ repoRoot, env, headList: list }), out)) failed = true;
  if (failed) {
    out.error(`[${GATE}] Fix: a setup or settings page subpath belongs to a connector package; remove it from the package's exports, or move the page into the connector that owns the setup surface.`);
    return 1;
  }
  out.log(`[${GATE}] OK — ${summary}; no new item.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
