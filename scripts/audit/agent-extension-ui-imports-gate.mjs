#!/usr/bin/env node
// Agent extension UI imports gate (cinatra#4532).
//
// THE RULE. An agent, a skill or a workflow has no screen of its own: core
// draws an agent's HITL step with its one generic gate from the declaration.
// So in a pinned package of such a kind, a code file imports and re-exports no
// UI package. The dependency side of the same rule is the class
// `uiDependencies` of scripts/audit/agent-extension-code-gate.mjs; this gate is
// the import side. Both use that gate's one list `UI_PACKAGES`.
//
// WHERE IT RUNS. The rule parses code with the TypeScript parser, so it needs
// the dependencies installed. The agent extension code gate runs before the
// install and imports node built-ins only, so this rule is a gate of its own:
// its test of record (scripts/audit/__tests__/agent-extension-ui-imports-gate.test.mjs)
// runs in the root unit suite (job "Perpetual core invariants", after the
// install, with the pinned extension tree cloned), and on a pull request it
// also compares the recorded list with the base.
//
// WHAT THE GATE READS. Over the pinned packages (both locks plus
// `cinatra.devExtensions`: the code gate's `pinnedPacks`), each pack from its
// PINNED COMMIT in its own git checkout at `extensions/<scope>/<name>` (the
// code gate's `packCheckout`, `packFiles`, `readPinnedJson`), never the
// working tree or the index.
//   - The pack: one that is an agent, a skill or a workflow by the code gate's
//     `isRolePack` (manifest kind `skill` or `workflow`, kind `agent`, or a
//     pinned tree with `cinatra/oas.json`). Packs of another kind (connector,
//     artifact) are not read.
//   - The file: a regular file of the pinned tree whose base name ends in
//     `.ts .tsx .mts .cts .js .jsx .mjs .cjs` (the case of the extension
//     aside), that is no declaration file (`.d.ts`, `.d.mts`, `.d.cts`,
//     `.d.<ext>.ts`) and no test file by the code gate's `isTestFile` (a base
//     name `*.test.<ext>` or `*.spec.<ext>`; no folder name decides):
//     `isUiImportFile`. A link or gitlink entry is not read (its target, when
//     it is a tracked file of the pack, is read as itself).
//   - The reading: the file's blob at the pinned commit, parsed with the
//     TypeScript parser; the script kind follows the extension (JSX is parsed
//     in `.tsx`, `.jsx`, `.js`, `.mjs`, `.cjs`). It is never matched as text.
//   - The position: an import declaration (`import … from "<s>"`,
//     `import "<s>"`) or an export declaration with a module specifier
//     (`export … from "<s>"`), wherever the parser finds one. Type-only
//     declarations count: a pack that types against a UI package still
//     depends on it.
//   - The specifier: a name of `UI_PACKAGES` or a subpath of one
//     (`<name>/…`): `isUiSpecifier`. The spelling is exact.
//   - The item: `<path> -> <specifier>`, one per file and specifier, recorded
//     per package.
//
// OVERLAP. A `.tsx` or `.jsx` file with such an import is also an item of the
// code gate's `jsxFiles`; a file of an agent is also an item of its class 1,
// and under `src/` of its class 9; a file under `src/components/ui/` also of
// `primitiveCopies`.
//
// STATED LIMITS AND NEXT STAGE (not read here): a dynamic `import()`;
// `require(...)` and `import … = require(...)`; a renderer that reaches the UI
// through another helper module of the pack; JSX in a file without such an
// import; the connector and artifact reach rules; an artifact display declared
// outside an artifact package; a setup surface declared outside a connector.
//
// FAIL CLOSED (exit 2, never a pass): everything the code gate's pinned-tree
// reading refuses (an absent extension tree, a pack not checked out or without
// its pinned commit, an unreadable tree or manifest, a manifest naming another
// package, no readable `cinatra.kind`), a code file that does not parse (the
// error names it), a blob that cannot be read, a path that holds a newline,
// and an unreadable list.
//
// THE LIST (agent-extension-ui-imports-gate.baseline.json) holds per package
// the recorded items, a multiset. The head's items must be contained in it; a
// recorded item that is gone is stale and fails until `--write-baseline`
// shrinks the list; `--write-baseline` never adds an item to an existing list.
// AGENT_EXTENSION_UI_IMPORTS_BASE=<ref> (or the pull request's base branch)
// refuses a list that holds an item the base does not hold, with the shared
// floor base guard (lib/floor-base-guard.mjs): a base that cannot be read
// fails closed, and a base that holds neither the list nor this script is the
// introducing change.
//
// Usage:
//   node scripts/audit/agent-extension-ui-imports-gate.mjs                  # check
//   node scripts/audit/agent-extension-ui-imports-gate.mjs --report         # print the items
//   node scripts/audit/agent-extension-ui-imports-gate.mjs --write-baseline # shrink the list (or write the first one)
// Exit 0 = clean, 1 = findings, 2 = scanner error.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import tsDefault from "typescript";
import {
  isRolePack,
  isTestFile,
  missingItems,
  packCheckout,
  packFiles,
  pinnedPacks,
  readPinnedJson,
  ScannerError,
  UI_PACKAGES,
} from "./agent-extension-code-gate.mjs";
import { compareFloorWithBase, readFileAtBase, reportFloorGuard } from "./lib/floor-base-guard.mjs";

const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const LIST_REL = "scripts/audit/agent-extension-ui-imports-gate.baseline.json";
export const GATE_REL = "scripts/audit/agent-extension-ui-imports-gate.mjs";
export const LIST_BASE_VAR = "AGENT_EXTENSION_UI_IMPORTS_BASE";
const GATE = "agent-extension-ui-imports";
const NOTE =
  "Agent extension UI imports gate (cinatra#4532): per agent, skill or workflow package, each code file with each UI " +
  "package it imports or re-exports (`<path> -> <specifier>`), a multiset that may only shrink. Shrink it with " +
  "`node scripts/audit/agent-extension-ui-imports-gate.mjs --write-baseline` once an import leaves the package.";

export { ScannerError };

export const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
export const DECLARATION_FILE_RE = /\.d\.(?:[^./]+\.)?[mc]?ts$/i;

/** Is `rel` a code file this gate reads (a code kind, no declaration file, no test file)? */
export function isUiImportFile(rel) {
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  return CODE_FILE_RE.test(name) && !DECLARATION_FILE_RE.test(name) && !isTestFile(rel);
}

/** Is `spec` a UI package of the dependency rule's list, or a subpath of one? */
export function isUiSpecifier(spec) {
  return UI_PACKAGES.some((p) => spec === p || spec.startsWith(`${p}/`));
}

function scriptKindOf(rel) {
  const ext = rel.slice(rel.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "tsx") return ts.ScriptKind.TSX;
  if (ext === "jsx") return ts.ScriptKind.JSX;
  if (ext === "js" || ext === "mjs" || ext === "cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * The UI specifiers of the static import and re-export declarations of `text`
 * (the file `rel`), sorted, each once. A file that does not parse is a
 * scanner error naming `label`.
 */
export function uiImportSpecifiers(rel, text, label = rel) {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKindOf(rel));
  const diag = sf.parseDiagnostics ?? [];
  if (diag.length) {
    const d = diag[0];
    const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
    throw new ScannerError(`${label} does not parse (${ts.flattenDiagnosticMessageText(d.messageText, " ")} at ${line + 1}:${character + 1}); the check fails closed`);
  }
  const found = new Set();
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (isUiSpecifier(node.moduleSpecifier.text)) found.add(node.moduleSpecifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...found].sort();
}

// The pack's own git only: no inherited GIT_* variable redirects the repository, no replace ref swaps an object, no lazy fetch completes a partial clone.
const GIT_ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_NO_LAZY_FETCH: "1" };

/** The blobs of `rels` at `sha` from one `git cat-file --batch` in `dir`, as Buffers in the same order. */
function readBlobs(dir, sha, rels, what) {
  if (!rels.length) return [];
  const bad = rels.find((r) => r.includes("\n"));
  if (bad !== undefined) throw new ScannerError(`${what}: the path ${JSON.stringify(bad)} holds a newline`);
  let out;
  try {
    out = execFileSync("git", ["--no-replace-objects", "-C", dir, "cat-file", "--batch"], {
      input: rels.map((r) => `${sha}:${r}\n`).join(""),
      env: GIT_ENV,
      maxBuffer: 512 << 20,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (e) {
    throw new ScannerError(`${what}: ${String(e?.stderr ?? "").trim() || e?.code || e?.message || e}`);
  }
  const blobs = [];
  let pos = 0;
  for (const rel of rels) {
    const eol = out.indexOf(10, pos);
    const header = eol < 0 ? "" : out.subarray(pos, eol).toString("utf8");
    const m = /^[0-9a-f]+ blob (\d+)$/.exec(header);
    if (!m) throw new ScannerError(`${what}: ${rel} is not a readable blob (${header || "no answer"})`);
    const start = eol + 1;
    const end = start + Number(m[1]);
    if (end > out.length) throw new ScannerError(`${what}: ${rel} is cut short`);
    blobs.push(out.subarray(start, end));
    pos = end + 1;
  }
  return blobs;
}

/** The items of one pack: `<path> -> <specifier>`, sorted; `entries` is the pack's `packFiles` list, `label` its folder. */
export function uiImportItems(dir, sha, entries, label) {
  const rels = entries.filter((e) => !e.link && isUiImportFile(e.rel)).map((e) => e.rel).sort();
  const blobs = readBlobs(dir, sha, rels, `cannot read the code files of ${label} at the pinned commit ${sha}`);
  const items = [];
  rels.forEach((rel, i) => {
    for (const spec of uiImportSpecifiers(rel, blobs[i].toString("utf8"), `${label}/${rel} at the pinned commit ${sha}`)) items.push(`${rel} -> ${spec}`);
  });
  return items.sort();
}

/** The live items over the pinned packages: `{ items: { <package>: { count, items } }, packCount }`. Throws ScannerError. */
export function scanUiImports(root) {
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
    if (!isRolePack(kind, entries)) continue;
    const found = uiImportItems(dir, sha, entries, rel);
    if (found.length) items[name] = { count: found.length, items: found };
  }
  return { items, packCount: packs.length };
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The list file parsed: `{ <package>: { count, items } }` with no prototype. Throws on any other shape. */
export function parseList(text) {
  const doc = JSON.parse(text);
  if (!isPlainObject(doc) || !isPlainObject(doc.items)) throw new Error("the list carries no items object");
  const out = Object.create(null);
  for (const [k, v] of Object.entries(doc.items)) {
    if (!isPlainObject(v) || !Array.isArray(v.items) || v.items.some((i) => typeof i !== "string") || v.count !== v.items.length) {
      throw new Error(`the entry ${JSON.stringify(k)} is not { count, items }`);
    }
    out[k] = { count: v.count, items: [...v.items] };
  }
  return out;
}

const keysOf = (...maps) => [...new Set(maps.flatMap((m) => Object.keys(m ?? {})))].sort();
const itemsOf = (map, k) => (map && Object.prototype.hasOwnProperty.call(map, k) ? map[k].items : []);

/** The live items against the list: `fresh` (not held) and `stale` (gone), each as `<package>: <item>` lines. */
export function diffWithList(found, list) {
  const fresh = [];
  const stale = [];
  for (const k of keysOf(found, list)) {
    for (const i of missingItems(itemsOf(found, k), itemsOf(list, k))) fresh.push(`${k}: ${i}`);
    for (const i of missingItems(itemsOf(list, k), itemsOf(found, k))) stale.push(`${k}: ${i}`);
  }
  return { fresh, stale };
}

/** The items of a head list a base list does not hold. */
export function listGrowth(base, head) {
  const lines = [];
  for (const k of keysOf(head)) for (const i of missingItems(itemsOf(head, k), itemsOf(base, k))) lines.push(`${k}: ${i} (the base does not hold it)`);
  return lines;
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
  const { items } = scanUiImports(repoRoot);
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
    scan = scanUiImports(repoRoot);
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
  const summary = `${total} uiImports in ${Object.keys(scan.items).length} package(s) over ${scan.packCount} pinned package(s)`;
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
    out.error(`[${GATE}] FAIL — items the list does not hold (a code file of an agent, skill or workflow extension imports or re-exports no UI package):`);
    for (const f of fresh) out.error(`  + ${f}`);
  }
  if (stale.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — recorded items that are gone (shrink the list: --write-baseline):`);
    for (const s of stale) out.error(`  - ${s}`);
  }
  if (!reportFloorGuard(checkListAgainstBase({ repoRoot, env, headList: list }), out)) failed = true;
  if (failed) {
    out.error(`[${GATE}] Fix: core draws an agent's HITL step from its cinatra.fieldRenderers declaration; the pack ships no screen and imports no UI package.`);
    return 1;
  }
  out.log(`[${GATE}] OK — ${summary}; no new item.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
