#!/usr/bin/env node
// THE FLOOR GATE — plan `PLAN: Agents Lifecycle (B)` §5, acceptance item 3
// (cinatra#2931 W4).
//
//   "The conformance gate counts artifact types whose review would land on the
//    fallback — not packages missing a display file. For the bundled fleet it
//    lands immediately as 'no new fallbacks' and finishes at none."
//
// WHAT IT COUNTS. Exactly the state the card's metadata floor is for: an artifact
// TYPE the instance can produce whose review resolves through NO renderer at all
// — no semantic renderer at the row's base identity, no BOUND representation
// provider for any form the type declares. It is deliberately NOT "packages
// missing a display file": a type covered by a system representation provider is
// not counted.
//
// WHAT IT NEVER COUNTS. Defensive states keep their own honest readings and are
// not fallbacks (plan §5): a claimant DECLARED for the type but absent from this
// build is `requires-rebuild`; a deleted or unreadable target and a runtime
// failure are per-ROW protections with no type-level reading at all.
//
// HOW IT RESOLVES. The classifier mirrors, rung for rung, the resolution the
// review path actually runs — `bindArtifactReviewPorts.resolveMount` in
// src/app/artifacts/[id]/review-target-prepare.ts feeding the pure
// `pickArtifactRenderer` leaf:
//
//   1. semantic        — a semantic detail renderer resolves for (type, winner).
//   2. representation  — a BOUND representation provider covers a declared form.
//   3. FALLBACK        — counted.
//
// THE FORM RUNG IS GONE (cinatra#3319 acceptance 2). It counted the host's own
// text and markdown viewers as coverage. Those viewers retired with the core
// content arms, so counting them would report coverage that exists nowhere in
// the running application: what a reader meets for a declared form no installed
// pack provides for is the floor, and that is now what this gate counts.
//
// EVERY REACHABLE WINNER, NOT JUST THE UNASSERTED ONE. `pickArtifactRenderer`
// takes the semantic arm only when the renderer's claimant IS the row's
// PRESENTATION identity winner, and `resolvePresentationIdentity` can move that
// winner onto any live claimant of the type (a classic assertion, a matcher
// draft at its threshold, or a binding). An assertion therefore does not only ADD
// a renderer — it can REMOVE one: a row whose owner ships a detail renderer, and
// which is asserted onto a live claimant that ships none, resolves no semantic
// renderer at all. So the classifier resolves each type against EVERY reachable
// winner — its base identity (the type id's namespace definer) plus every pack
// that claims it — and counts the type when ANY of them lands a declared form on
// the fallback. The registry is keyed (objectTypeId, packageName, slot), so a
// winner's renderer counts only for the types that winner actually CLAIMS.
//
// The winner set is a deliberate OVER-approximation: production additionally
// requires an assertion to exist and its extension to be live for the org, which
// is row and install state no static gate can see. So the gate can be red for a
// type production would always render — a false RED, which is loud and fixable,
// never a false green.
//
// THE BUILD MAP IS THE AUTHORITY FOR A BUNDLED PACK, NOT ITS MANIFEST. Reading
// `cinatra.artifact.ui.renderers.detail` out of a manifest would credit a
// renderer production may not have: the bridge parses `ui` TOLERANTLY, so a
// malformed or ABI-incompatible block is DROPPED while the pack's types stay
// registered (cinatra#1621) — the pack then resolves no semantic renderer at all.
// Every rung of that validation (the strict envelope, the closed slot enum, the
// contained entry path, the SDK ABI range) is the generator's job, and the
// generator emits `GENERATED_ARTIFACT_RENDERERS` from these same manifests under
// a fail-closed CI drift check. So for a BUNDLED pack the presence of
// `<pkg>::detail` in the build map IS the statement "this pack ships a renderer
// production will resolve", and this gate reads exactly that. (`requires-rebuild`
// — declared, valid, but absent from THIS build — is the state of a RUNTIME-
// installed marketplace claimant, which is not what this gate scans; for the
// bundled fleet the map and the manifests are generated together.)
//
// SYSTEM PROVIDERS ONLY. A representation provider counts only when the host
// binds it for EVERY org: `systemRepresentationProviderSpecs` projects the
// generated build map filtered to `resolution: "required"`, and expands each
// declared pattern to the EXACT inline forms it matches — never the raw
// wildcard, because a system base renders by pointing at the preview route, which
// 415s everything outside that set. A bundled `guardedOptional` provider is bound
// per ORG from its install rows, so it is not assumed here.
//
// A PARTIAL FLEET IS NOT A PASS. A tree missing one companion repo would simply
// not see that pack's types, so a floor type it declares would be reported by
// neither the count nor the baseline diff. The materialized set is checked
// against the pinned clone-back locks before anything is classified.
//
// NOTHING IS RE-LISTED HERE. Every rule the classifier needs is read from the
// CURRENT text of its single canonical source (the conformance-gate design
// principle, scripts/extensions/lib/conformance-rules.mjs), without its comments and
// parsed FAIL-CLOSED — a source whose shape this gate cannot fully account for is
// exit 2, never a partial parse that passes.
//
// BASELINE. Shrink-only, exactly like the sibling artifact ratchets: the live
// floor set must EQUAL the committed baseline (a new floor type fails; a stale
// entry fails and must be deleted), and the committed baseline may only shrink
// against the base branch (against the merge base when the base moved and the
// change does not touch the baseline: lib/floor-base-guard.mjs). So the gate
// "lands immediately as no new fallbacks" and can only ever "finish at none".
// The one admitted exception is a
// DECLARED one-for-one rename (the baseline's `renames` list, cinatra#4366):
// the old id stands on the base floor and leaves, the new id keeps its package
// and form, so the count cannot grow (see `readDeclaredRenames`).
//
// Usage:
//   node scripts/audit/artifact-review-floor-gate.mjs [--json]
//        [--extensions-root <dir>] [--baseline <file>] [--repo-root <dir>]
//        [--allow-partial-fleet]   (fixture trees only — never in CI)
// Env:
//   ARTIFACT_REVIEW_FLOOR_BASE  base ref for the shrink-only check (optional).
//
// Exit codes: 0 = conform, 1 = finding(s), 2 = infra/usage error (an unreadable
// or unaccounted canonical source, an unmaterialized extension tree, or a base
// ref this gate cannot read — NEVER a silent pass).

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { floorComparisonBase, readBaseFloor } from "./lib/floor-base-guard.mjs";
import { stripComments } from "./lib/strip-comments.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(__dirname, "..", "..");

export const CANONICAL_SOURCES = Object.freeze({
  mimeAllowlist: "src/lib/artifacts/artifact-read.ts",
  previewCaps: "src/lib/artifacts/preview-transport-class-caps-mb.json",
  dashboardMime: "src/lib/dashboards/dashboard-artifact-twin-writer.ts",
  generatedRenderers: "src/lib/generated/artifact-renderers.ts",
});

export class InfraError extends Error {}

function readSource(repoRoot, relPath) {
  const full = join(repoRoot, relPath);
  if (!existsSync(full)) throw new InfraError(`canonical source missing: ${relPath}`);
  return readFileSync(full, "utf8");
}

// ---------------------------------------------------------------------------
// Rule derivation. Each reader strips comments first, or reads with the parser (so
// a quoted example in prose can never enter a rule set), and then ACCOUNTS FOR THE WHOLE construct:
// a literal the reader cannot attribute to a parsed rule is an InfraError, not
// a silently narrower rule set.
// ---------------------------------------------------------------------------

/** The transport classes the preview route serves: the keys of the byte-cap file
 * the app itself loads. Anything but a positive number is refused. */
export function readTransportClasses(capsJson) {
  let caps;
  try {
    caps = JSON.parse(capsJson);
  } catch {
    throw new InfraError("could not read the preview byte caps");
  }
  const entries = caps !== null && typeof caps === "object" && !Array.isArray(caps) ? Object.entries(caps) : [];
  if (entries.length === 0 || entries.some(([, mb]) => !(Number.isFinite(mb) && mb > 0))) {
    throw new InfraError("the preview byte caps must name at least one class, each with a positive number");
  }
  return new Set(entries.map(([transportClass]) => transportClass));
}

// BYTE-MIRROR of `isScriptCapableForm` in the same TS leaf as
// `representationMatchSpecificity` below, pinned by the gate's own test.
const SCRIPT_CAPABLE_FORMS = new Set(["text/html", "application/xhtml+xml"]);
export function isScriptCapableForm(mime) {
  const essence = (mime.split(";", 1)[0] ?? "").trim().toLowerCase();
  return SCRIPT_CAPABLE_FORMS.has(essence);
}

/** `node` as it runs: without the parentheses, `!`, `as`, `satisfies`, `<T>` and the type arguments (`Set<string>`) around it. */
function asItRuns(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) || ts.isExpressionWithTypeArguments(node))) {
    node = node.expression;
  }
  return node;
}

/** Whether `node` is the name `name` when it runs. */
function isNamed(node, name) {
  const found = asItRuns(node);
  return found !== undefined && ts.isIdentifier(found) && found.text === name;
}

/** The value `node` gives, also when `Object.freeze()` stands around it. */
function valueOf(node) {
  const value = asItRuns(node);
  if (!value || !ts.isCallExpression(value) || value.arguments.length !== 1) return value;
  const called = asItRuns(value.expression);
  return ts.isPropertyAccessExpression(called) && isNamed(called.expression, "Object") && called.name.text === "freeze" ? valueOf(value.arguments[0]) : value;
}

/** Whether `node` or a part of it names `add`, `delete` or `clear` of the set `name`. */
function changesSet(node, name) {
  return (ts.isPropertyAccessExpression(node) && isNamed(node.expression, name) && ["add", "delete", "clear"].includes(node.name.text))
    || ts.forEachChild(node, (part) => changesSet(part, name)) === true;
}

/**
 * Every form the host list names, served or not. The declaration is read with the
 * TypeScript parser, so its layout does not count: `new Set(...)`, with or without a
 * type argument, over an array of written-out strings, which may be empty. Anything
 * else in it is refused, and so is a list that the file changes later.
 */
export function readListedForms(text) {
  const file = ts.createSourceFile("list.ts", text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const list = file.statements
    .filter((statement) => ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === "PREVIEW_INLINE_MIME_ALLOWLIST");
  if (!list) throw new InfraError("could not read PREVIEW_INLINE_MIME_ALLOWLIST");
  const unparsed = (what) => new InfraError(`PREVIEW_INLINE_MIME_ALLOWLIST carries unparsed syntax (${what}) — this gate cannot derive it`);
  if (changesSet(file, list.name.text)) throw unparsed("it is changed after its declaration");
  const set = valueOf(list.initializer);
  if (!set || !ts.isNewExpression(set) || !isNamed(set.expression, "Set")) throw unparsed("no new Set");
  const [first, ...more] = set.arguments ?? [];
  if (first === undefined) return [];
  const forms = valueOf(first);
  if (more.length > 0 || !ts.isArrayLiteralExpression(forms)) throw unparsed("no written-out array");
  return forms.elements.map((element) => {
    const form = asItRuns(element);
    if (!ts.isStringLiteralLike(form)) throw unparsed(ts.SyntaxKind[form.kind]);
    return form.text;
  });
}

/**
 * The host-listed forms the preview route really serves: a listed form counts
 * only when its transport class has a byte cap and it cannot run script — the
 * one filter `systemRepresentationProviderSpecs()` applies to the same list.
 */
export function readMimeAllowlist(text, capsJson) {
  const listed = readListedForms(text);
  const classes = readTransportClasses(capsJson);
  return new Set(
    listed.filter((mime) => classes.has(mime.slice(0, mime.indexOf("/"))) && !isScriptCapableForm(mime)),
  );
}

/** The dashboard representation form's MIME (the form declares none in a manifest). */
export function readDashboardMime(text) {
  const m = stripComments(text).match(/const DASHBOARD_RESOURCE_MIME = "([^"]+)"/);
  if (!m) throw new InfraError("could not read DASHBOARD_RESOURCE_MIME");
  return m[1];
}

/** Every entry of the generated build map, with the fields the host's own
 * provider projection reads (`resolution`, `packageName`, `slot`,
 * `representations`). FAIL CLOSED when an entry does not parse. */
export function readGeneratedRendererEntries(text) {
  const table = stripComments(text).match(
    /export const GENERATED_ARTIFACT_RENDERERS: Record<string, GeneratedArtifactRendererEntry> = \{([\s\S]*?)\n\};/,
  );
  if (!table) throw new InfraError("could not read GENERATED_ARTIFACT_RENDERERS");
  const body = table[1];
  // FAIL CLOSED on table residue: every non-blank line of the map literal must
  // BE an entry. A spread, a computed key or a conditional would otherwise be
  // skipped silently, and the derived provider set would be narrower than the
  // build map the host actually resolves through.
  const lines = body.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  for (const line of lines) {
    if (!/^"[^"]+":\s*\{.*\},?$/.test(line)) {
      throw new InfraError(
        `GENERATED_ARTIFACT_RENDERERS carries a line this gate cannot parse (${line.slice(0, 60)}) — it cannot derive its providers`,
      );
    }
  }
  const entries = [];
  for (const line of lines) {
    const key = line.match(/^"([^"]+)":/)[1];
    const resolution = line.match(/resolution:\s*"([a-zA-Z]+)"/);
    const packageName = line.match(/"packageName":"([^"]+)"/);
    // The v1 slot enum is CAMEL-CASED (`listRow`, since S7/M2) — this reader
    // must admit every slot the generator can emit. A lowercase-only class
    // made the gate fail closed the moment ANY extension adopted the list-row
    // slot (Lifecycle D W7, cinatra#3095): the slot is a per-extension OPTION
    // and is never part of this gate's rule set, so it must PARSE here and
    // then be ignored by the classifier, which reads the `detail` slot alone.
    const slot = line.match(/"slot":"([A-Za-z]+)"/);
    const reps = line.match(/"representations":\[([^\]]*)\]/);
    if (!resolution || !packageName || !slot || !reps) {
      throw new InfraError(`generated renderer entry "${key}" does not parse — this gate cannot derive its providers`);
    }
    entries.push({
      key,
      resolution: resolution[1],
      packageName: packageName[1],
      slot: slot[1],
      representations: [...reps[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]),
    });
  }
  if (entries.length === 0) throw new InfraError("GENERATED_ARTIFACT_RENDERERS parsed empty");
  return entries;
}

// ---------------------------------------------------------------------------
// Resolution mirrors.
// ---------------------------------------------------------------------------

// BYTE-MIRROR of `representationMatchSpecificity` in
// packages/objects/src/artifact-renderer-registry.ts (a .mjs gate cannot import
// the TS leaf). The mirror is pinned by the gate's own test, which extracts the
// canonical function's body and fails on any drift.
export function representationMatchSpecificity(pattern, mime) {
  if (pattern === mime) return 3;
  if (pattern === "*/*") return 1;
  const star = pattern.indexOf("/*");
  if (star > 0 && star === pattern.length - 2) {
    const prefix = pattern.slice(0, star + 1);
    if (mime.startsWith(prefix)) return 2;
  }
  return -1;
}

/** True iff `pattern` is an exact MIME (`type/subtype`), never a wildcard. */
function isExactMimePattern(pattern) {
  if (pattern.includes("*")) return false;
  const slash = pattern.indexOf("/");
  return slash > 0 && slash < pattern.length - 1;
}

/**
 * The forms the system base `packageName` may be bound to: the host-listed forms
 * plus the exact forms its own `preview` renderer declares, in a transport class
 * the preview route serves and never one that can run script (cinatra#4847). The
 * mirror of `inlineFormsOf` in the registrar.
 */
export function inlineFormsOf(entries, mimeAllowlist, transportClasses, packageName) {
  if (!(transportClasses instanceof Set)) throw new InfraError("the served transport classes are required");
  const declared = entries
    .filter((e) => e.resolution === "required" && e.slot === "preview" && e.packageName === packageName)
    .flatMap((e) => e.representations)
    .filter(isExactMimePattern);
  return new Set(
    [...mimeAllowlist, ...declared].filter(
      (form) => transportClasses.has(form.slice(0, form.indexOf("/"))) && !isScriptCapableForm(form),
    ),
  );
}

/**
 * The representation providers bound for EVERY org at the review path's slot —
 * the mirror of `systemRepresentationProviderSpecs()` in
 * src/lib/artifacts/system-artifact-renderer-registrar.ts: the generated map
 * filtered to `resolution: "required"`, each declared pattern expanded to the
 * EXACT inline forms it matches (`inlineFormsOf`), never the raw wildcard. A bundled
 * `guardedOptional` provider binds per ORG from its install rows and is not
 * assumed here.
 */
export function boundRepresentationProviders(entries, mimeAllowlist, transportClasses, slot = "detail") {
  const byMime = new Map();
  for (const entry of entries) {
    if (entry.resolution !== "required") continue;
    if (entry.slot !== slot) continue;
    const inlineForms = inlineFormsOf(entries, mimeAllowlist, transportClasses, entry.packageName);
    for (const pattern of entry.representations) {
      for (const mime of inlineForms) {
        if (representationMatchSpecificity(pattern, mime) < 0) continue;
        if (!byMime.has(mime)) byMime.set(mime, entry.packageName);
      }
    }
  }
  return byMime;
}

/** The type id's NAMESPACE — the BASE identity's winner for a row of this type
 * (`resolveEffectiveIdentity`: `@scope/pkg:slug` → `@scope/pkg`). */
export function typeNamespace(objectTypeId) {
  const idx = objectTypeId.indexOf(":");
  if (idx <= 0) return null;
  const pkg = objectTypeId.slice(0, idx);
  return /^@[\w-]+\/[\w-]+$/.test(pkg) ? pkg : null;
}

/** A pack's declared representation forms, as the MIMEs a written row can carry. */
export function declaredFormMimes(accepts, dashboardMime) {
  const mimes = [];
  for (const m of accepts?.file?.mimeTypes ?? []) mimes.push(m);
  for (const m of accepts?.connectorRef?.resolvedMimeTypes ?? []) mimes.push(m);
  if (accepts?.dashboard === true) mimes.push(dashboardMime);
  return [...new Set(mimes)];
}

// ---------------------------------------------------------------------------
// Discovery — the shipped registry the review path resolves through.
// ---------------------------------------------------------------------------

/** Every package the tree carries ON DISK, by the name its manifest declares,
 * whatever its kind. The completeness check compares the pinned locks against
 * this set: a pinned pack whose lock entry declares no kind can only be checked
 * for presence, because an absent pack has no manifest to read its kind from. */
export function discoverPackNames(root) {
  const names = new Set();
  for (const dir of packageDirs(root)) {
    const pkg = readPackManifest(dir);
    if (typeof pkg?.name === "string") names.add(pkg.name);
  }
  return names;
}

/** Every artifact-pack DIRECTORY the tree carries, by package name — including a
 * pack that declares no `objectTypes` (it mints no type, but it IS materialized).
 * This is what the completeness check compares the pinned locks against. */
export function discoverArtifactPackNames(root) {
  const names = new Set();
  for (const dir of packageDirs(root)) {
    const pkg = readPackManifest(dir);
    if (pkg?.cinatra?.kind !== "artifact") continue;
    if (typeof pkg.name === "string") names.add(pkg.name);
  }
  return names;
}

function readPackManifest(dir) {
  const manifestPath = join(dir, "package.json");
  try {
    return JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    throw new InfraError(`unreadable extension manifest: ${manifestPath}`);
  }
}

/** The bundled-scan layout `registerArtifactExtensions` walks: a package dir
 * (one holding a `package.json`) at the root, or under a vendor dir (one holding
 * none). The kind is read from the manifest, never from the dir's name. */
function packageDirs(root) {
  if (!existsSync(root)) return [];
  const isPackageDir = (dir) => existsSync(join(dir, "package.json"));
  const dirs = [];
  const scan = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && isPackageDir(join(dir, e.name))) dirs.push(join(dir, e.name));
    }
  };
  scan(root);
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.isDirectory() && !isPackageDir(join(root, e.name))) scan(join(root, e.name));
  }
  return dirs;
}

export function discoverArtifactPacks(root) {
  const packs = [];
  for (const dir of packageDirs(root)) {
    const pkg = readPackManifest(dir);
    if (pkg?.cinatra?.kind !== "artifact") continue;
    const artifact = pkg.cinatra.artifact;
    // A manifest declaring no `objectTypes` mints NO type (the bridge's no-op
    // path) — it can put nothing under review, so it is not scanned.
    if (!artifact || !Array.isArray(artifact.objectTypes)) continue;
    packs.push({
      packageName: pkg.name,
      types: artifact.objectTypes.map((t) => t?.type).filter((t) => typeof t === "string"),
      accepts: artifact.accepts ?? {},
    });
  }
  return packs.sort((a, b) => (a.packageName < b.packageName ? -1 : 1));
}

/**
 * The live artifact TYPES the fleet can put under review, with the forms their
 * rows can carry. A pack registers only the types it OWNS (`registerDeclaredArtifactTypes`:
 * ownership is by NAMESPACE), but a well-formed CROSS-NAMESPACE claim still names a
 * live type this pack writes into — its owner registers it — so both are counted,
 * each carrying the declaring pack's forms. A non-namespaced claim is skipped
 * exactly as the bridge skips it.
 */
export function inventoryTypes(packs, dashboardMime) {
  const byType = new Map();
  for (const pack of packs) {
    const forms = declaredFormMimes(pack.accepts, dashboardMime);
    for (const type of pack.types) {
      if (typeNamespace(type) === null) continue; // malformed id: the bridge skips it
      const entry = byType.get(type) ?? { type, declaredBy: [], formMimes: [] };
      entry.declaredBy.push(pack.packageName);
      for (const m of forms) if (!entry.formMimes.includes(m)) entry.formMimes.push(m);
      byType.set(type, entry);
    }
  }
  return [...byType.values()].sort((a, b) => (a.type < b.type ? -1 : 1));
}

// ---------------------------------------------------------------------------
// The classifier — the review path's ladder, rung for rung.
// ---------------------------------------------------------------------------

/**
 * Every identity that can WIN a row of this type, and therefore every semantic
 * resolution a reader can actually reach.
 *
 * `pickArtifactRenderer` takes the semantic arm only when the renderer's claimant
 * IS the row's presentation-identity winner, and `resolvePresentationIdentity`
 * can move that winner onto ANY live claimant of the type (classic assertion,
 * matcher draft, or binding). So the reachable winners are the row's BASE
 * identity — the type id's namespace definer — plus every pack that claims the
 * type. A type is safe only when EVERY one of them resolves a renderer; if any
 * reachable winner resolves none, a reader can be looking at that row.
 */
export function reachableWinners(type, packs) {
  const names = new Set();
  const base = typeNamespace(type);
  if (base) names.add(base); // always reachable: the unasserted row
  for (const pack of packs) if (pack.types.includes(type)) names.add(pack.packageName);
  return [...names].sort();
}

export function classifyDeclaredTypes(input) {
  const { packs, mimeAllowlist, transportClasses, generatedEntries, dashboardMime } = input;

  const packsByName = new Map(packs.map((p) => [p.packageName, p]));
  const loadable = new Set(generatedEntries.map((e) => e.key));
  const providers = boundRepresentationProviders(generatedEntries, mimeAllowlist, transportClasses, "detail");

  /** The semantic rung for ONE (type, winner): the registry is keyed
   * (objectTypeId, packageName, slot), so the winner must CLAIM this exact type
   * AND ship a detail renderer THE BUILD CARRIES. `null` = this winner resolves
   * none, and the declared forms decide. */
  const semanticFor = (type, winnerName) => {
    const pack = packsByName.get(winnerName);
    if (!pack) return null;
    if (!pack.types.includes(type)) return null;
    return loadable.has(`${winnerName}::detail`) ? "semantic" : null;
  };

  const rows = [];
  for (const entry of inventoryTypes(packs, dashboardMime)) {
    const winners = reachableWinners(entry.type, packs);
    const bare = winners.filter((w) => semanticFor(entry.type, w) === null);

    if (bare.length === 0) {
      // Every reachable winner resolves a renderer for this type.
      rows.push({ type: entry.type, package: winners[0], mime: null, rung: "semantic", floor: false });
      continue;
    }

    // At least one reachable winner resolves NO semantic renderer — for a row
    // presenting as that identity the forms decide.
    const declaredBy = entry.declaredBy[0] ?? bare[0];
    if (entry.formMimes.length === 0) {
      rows.push({ type: entry.type, package: declaredBy, mime: null, rung: "fallback", winner: bare[0], floor: true });
      continue;
    }
    for (const mime of entry.formMimes) {
      const via = providers.get(mime);
      if (via) {
        rows.push({ type: entry.type, package: declaredBy, mime, rung: "representation", via, floor: false });
        continue;
      }
      // NO HOST FORM RUNG UNDER THE PROVIDER. The rung counted the host's own
      // text and markdown viewers as coverage; those viewers retired, so a
      // declared form no installed pack provides for is what a reader would
      // actually meet — the floor.
      rows.push({ type: entry.type, package: declaredBy, mime, rung: "fallback", winner: bare[0], floor: true });
    }
  }

  const floorTypes = [];
  const seen = new Set();
  for (const r of rows) {
    if (!r.floor || seen.has(r.type)) continue;
    seen.add(r.type);
    floorTypes.push({ type: r.type, package: r.package, mime: r.mime });
  }
  floorTypes.sort((a, b) => (a.type < b.type ? -1 : 1));
  return { rows, floorTypes, typeCount: new Set(rows.map((r) => r.type)).size };
}

/**
 * The artifact packs the pinned companion set says MUST be on disk. A non-empty
 * scan is not enough: a tree missing one companion repo would simply not see
 * that pack's types, and a floor type it introduces would be reported by
 * neither `added` nor `stale`. The expected set is the union of the two
 * committed clone-back locks. The kind is never read from the ending of a name
 * (cinatra#5466): an entry that declares a kind (`kind`) is expected only when
 * it declares `artifact`; an entry that declares none is expected too, because
 * an absent pack has no manifest to read its kind from. Such an entry is
 * checked for presence on disk (`discoverPackNames`), whatever its kind: this is
 * the stated limit of the check, and it fails closed.
 */
export function expectedArtifactPackNames(repoRoot) {
  const names = new Set();
  let sawLock = false;
  for (const rel of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) {
    const full = join(repoRoot, rel);
    if (!existsSync(full)) continue;
    sawLock = true;
    let lock;
    try {
      lock = JSON.parse(readFileSync(full, "utf8"));
    } catch {
      throw new InfraError(`unreadable clone-back lock: ${rel}`);
    }
    for (const entry of lock?.packages ?? []) {
      const name = entry?.packageName;
      if (typeof name !== "string") continue;
      if (entry.kind === undefined || entry.kind === "artifact") names.add(name);
    }
  }
  if (!sawLock) throw new InfraError("no clone-back lock found — cannot verify the fleet is fully materialized");
  return names;
}

/** The packs the locks name but the tree does not carry ON DISK. A materialized
 * pack that declares no `objectTypes` mints no type and is correctly absent from
 * the scanned set — it is NOT missing. */
export function missingArtifactPacks(expected, presentNames) {
  return [...expected].filter((n) => !presentNames.has(n)).sort();
}

// ---------------------------------------------------------------------------
// Baseline.
// ---------------------------------------------------------------------------

export function baselineTypeIds(baseline) {
  return new Set((baseline?.floorTypes ?? []).map((e) => e.type));
}

/** Live vs committed: a NEW floor type fails; a stale entry fails (shrink-only). */
export function diffAgainstBaseline(floorTypes, baseline) {
  const committed = baselineTypeIds(baseline);
  const live = new Set(floorTypes.map((e) => e.type));
  return {
    added: [...live].filter((t) => !committed.has(t)).sort(),
    stale: [...committed].filter((t) => !live.has(t)).sort(),
  };
}

const RENAME_KEYS = Object.freeze(["from", "reason", "to"]);
const nonEmpty = (v) => typeof v === "string" && v.trim().length > 0;

/**
 * The committed baseline's DECLARED one-for-one renames (cinatra#4366), read
 * FAIL-CLOSED. A pack that renames a floor type's id moves ONE entry: the old
 * id leaves and the new id arrives. Without a declaration the new id is growth
 * and the shrink-only guard refuses it; `renames` is the one way to state the
 * move, as `[{ from, to, reason }]`.
 *
 * Read without the base branch, so a malformed list fails on every run: each
 * entry carries exactly `from`, `to` and `reason` (non-empty strings),
 * `from !== to`, no `from` and no `to` repeats (one-for-one, so the count can
 * never grow), every `to` is a committed floor type and no `from` is. A list
 * whose renamed type has since left the floor must lose its entry with it.
 * An absent list is the empty list.
 */
export function readDeclaredRenames(committed) {
  const renames = committed?.renames;
  if (renames === undefined) return [];
  if (!Array.isArray(renames)) throw new InfraError("baseline `renames` must be a list of { from, to, reason }");
  const floor = baselineTypeIds(committed);
  const froms = new Set();
  const tos = new Set();
  for (const r of renames) {
    const keys = r && typeof r === "object" && !Array.isArray(r) ? Object.keys(r).sort() : null;
    if (!keys || keys.join(",") !== RENAME_KEYS.join(",") || !RENAME_KEYS.every((k) => nonEmpty(r[k]))) {
      throw new InfraError(`baseline rename ${JSON.stringify(r)} must carry exactly non-empty from, to and reason`);
    }
    if (r.from === r.to) throw new InfraError(`baseline rename ${r.from} names the same id twice`);
    if (froms.has(r.from) || tos.has(r.to)) {
      throw new InfraError(`baseline rename ${r.from} -> ${r.to} is not one-for-one (an id is renamed twice)`);
    }
    froms.add(r.from);
    tos.add(r.to);
    if (!floor.has(r.to)) throw new InfraError(`baseline rename target ${r.to} is not a committed floor type (stale rename)`);
    if (floor.has(r.from)) throw new InfraError(`baseline rename source ${r.from} is still a committed floor type`);
  }
  return renames;
}

const sameDisposition = (a, b) =>
  a != null && b != null && a.package === b.package && (a.mime ?? null) === (b.mime ?? null);

/**
 * The committed baseline may only SHRINK against the base branch's. The one
 * admitted exception is a DECLARED one-for-one rename (`readDeclaredRenames`):
 * a new id is not growth when its rename's old id stands on the BASE floor,
 * and the new id INHERITS the old entry's floor disposition, its package and
 * form, in the committed entry and (when `live` is given) in the live floor
 * entry too. Anything else new is growth, exactly as before.
 */
export function baselineGrowth(committed, base, live = null) {
  const b = baselineTypeIds(base);
  const baseEntries = new Map((base?.floorTypes ?? []).map((e) => [e.type, e]));
  const committedEntries = new Map((committed?.floorTypes ?? []).map((e) => [e.type, e]));
  const liveEntries = live ? new Map(live.map((e) => [e.type, e])) : null;
  const renameTo = new Map(readDeclaredRenames(committed).map((r) => [r.to, r]));
  const admitted = (t) => {
    const r = renameTo.get(t);
    if (!r || !b.has(r.from)) return false;
    const old = baseEntries.get(r.from);
    if (!sameDisposition(old, committedEntries.get(t))) return false;
    return liveEntries ? sameDisposition(old, liveEntries.get(t)) : true;
  };
  return [...baselineTypeIds(committed)].filter((t) => !b.has(t) && !admitted(t)).sort();
}

/**
 * The base branch's baseline, or `null` when the path genuinely does not exist
 * there (this gate's own first landing). When the base moved after the change
 * branched off and the change left the baseline file as it was, the copy is the
 * merge base's (`floorComparisonBase`). FAIL CLOSED otherwise: an unresolvable
 * ref, an unreadable blob, invalid JSON or JSON that holds no `floorTypes` list
 * is an InfraError, never a silently skipped monotonic guard.
 */
export function readBaseBaseline(repoRoot, baseRef, relPath) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {
    throw new InfraError(`base ref '${baseRef}' does not resolve — cannot check the shrink-only guard`);
  }
  const base = readBaseFloor(repoRoot, floorComparisonBase(repoRoot, baseRef, relPath), relPath, { arrayAt: "floorTypes" });
  if (base.problem !== undefined) throw new InfraError(base.problem);
  return base.value ?? null; // absent on the base branch: first landing.
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

export function main(argv = process.argv.slice(2)) {
  const repoRoot = resolve(argValue(argv, "--repo-root") ?? DEFAULT_REPO_ROOT);
  const extensionsRoot = resolve(argValue(argv, "--extensions-root") ?? join(repoRoot, "extensions"));
  const baselineRel = argValue(argv, "--baseline") ?? "scripts/audit/artifact-review-floor.baseline.json";
  const baselinePath = resolve(repoRoot, baselineRel);
  const asJson = argv.includes("--json");
  // With --json the report IS the JSON document: nothing else reaches stdout.
  const say = asJson ? () => {} : (line) => console.log(line);

  let result;
  let packs;
  let baseline;
  let grew = [];
  try {
    const mimeAllowlist = readMimeAllowlist(
      readSource(repoRoot, CANONICAL_SOURCES.mimeAllowlist),
      readSource(repoRoot, CANONICAL_SOURCES.previewCaps),
    );
    const transportClasses = readTransportClasses(readSource(repoRoot, CANONICAL_SOURCES.previewCaps));
    const dashboardMime = readDashboardMime(readSource(repoRoot, CANONICAL_SOURCES.dashboardMime));
    const generatedEntries = readGeneratedRendererEntries(
      readSource(repoRoot, CANONICAL_SOURCES.generatedRenderers),
    );
    packs = discoverArtifactPacks(extensionsRoot);
    if (packs.length === 0) {
      throw new InfraError(
        `no artifact extension packs under ${extensionsRoot} — the companion extension tree is not materialized. ` +
          `Run the clone-extensions step (node scripts/ci/sync-dev-extensions.mjs --pinned) first; ` +
          `this gate never passes on an empty fleet.`,
      );
    }
    if (!argv.includes("--allow-partial-fleet")) {
      const missing = missingArtifactPacks(
        expectedArtifactPackNames(repoRoot),
        discoverPackNames(extensionsRoot),
      );
      if (missing.length > 0) {
        throw new InfraError(
          `the companion extension tree is PARTIALLY materialized — ${missing.length} pinned pack(s) are absent ` +
            `(${missing.join(", ")}). A partial fleet hides the floor types those packs declare; ` +
            `run the clone-extensions step (node scripts/ci/sync-dev-extensions.mjs --pinned) first.`,
        );
      }
    }
    result = classifyDeclaredTypes({
      packs,
      mimeAllowlist,
      transportClasses,
      generatedEntries,
      dashboardMime,
    });

    if (!existsSync(baselinePath)) throw new InfraError(`baseline missing: ${baselineRel}`);
    try {
      baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    } catch {
      throw new InfraError(`unreadable baseline: ${baselineRel}`);
    }

    // A malformed rename list fails on every run, with or without a base ref.
    readDeclaredRenames(baseline);
    const baseRef = process.env.ARTIFACT_REVIEW_FLOOR_BASE;
    if (baseRef) {
      const base = readBaseBaseline(repoRoot, baseRef, baselineRel);
      if (base) grew = baselineGrowth(baseline, base, result.floorTypes);
    }
  } catch (err) {
    if (err instanceof InfraError) {
      console.error(`[artifact-review-floor] INFRA — ${err.message}`);
      process.exit(2);
    }
    throw err;
  }

  const { added, stale } = diffAgainstBaseline(result.floorTypes, baseline);

  if (asJson) {
    console.log(
      JSON.stringify(
        { count: result.floorTypes.length, typeCount: result.typeCount, packCount: packs.length, floorTypes: result.floorTypes, added, stale, grew },
        null,
        2,
      ),
    );
  }

  // THE COUNT — reported on every run, pass or fail (acceptance item 3).
  say(
    `[artifact-review-floor] ${result.floorTypes.length} of ${result.typeCount} artifact type` +
      `${result.typeCount === 1 ? "" : "s"} would land on the metadata floor under review ` +
      `(${packs.length} packs scanned; defensive states excluded).`,
  );
  for (const e of result.floorTypes) {
    say(`    floor: ${e.type} [${e.package}]${e.mime ? ` form ${e.mime}` : " (no declared form)"}`);
  }

  if (added.length === 0 && stale.length === 0 && grew.length === 0) {
    say(
      `[artifact-review-floor] OK — no new fallbacks (${result.floorTypes.length} baselined; the baseline may only shrink).`,
    );
    process.exit(0);
  }

  if (added.length) {
    console.error(
      `[artifact-review-floor] FAIL — ${added.length} artifact type${added.length === 1 ? "" : "s"} would NEWLY land on the metadata floor:`,
    );
    for (const t of added) {
      const e = result.floorTypes.find((f) => f.type === t);
      console.error(`  + ${t} [${e.package}]${e.mime ? ` form ${e.mime}` : " (no declared form)"}`);
    }
    console.error(
      `\n  Fix: give the type a renderer its own package owns (\`cinatra.artifact.ui.renderers.detail\`),\n` +
        `  or declare a form the card already renders. A review must never be reviewable only as a floor.`,
    );
  }
  if (stale.length) {
    console.error(
      `[artifact-review-floor] FAIL — ${stale.length} baselined type${stale.length === 1 ? "" : "s"} no longer land${stale.length === 1 ? "s" : ""} on the floor (the baseline only shrinks — delete the entr${stale.length === 1 ? "y" : "ies"}):`,
    );
    for (const t of stale) console.error(`  - ${t}`);
  }
  if (grew.length) {
    console.error(
      `[artifact-review-floor] FAIL — committed baseline GREW vs the base branch (regenerate-to-pass bypass):`,
    );
    for (const t of grew) console.error(`  + ${t}`);
    console.error(
      `\n  A pack that only RENAMED a floor type declares it in the baseline's \`renames\` list\n` +
        `  ({ from, to, reason }): the old id must stand on the base floor and leave, and the\n` +
        `  new id must keep its package and form. Any other new floor type stays refused.`,
    );
  }
  process.exit(1);
}

const invokedDirectly = process.argv[1] && process.argv[1].endsWith("artifact-review-floor-gate.mjs");
if (invokedDirectly) main();
