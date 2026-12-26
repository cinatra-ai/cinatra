#!/usr/bin/env node
// Generates the build/import configuration that used to be hand-maintained in
// two large, drift-prone blocks:
//
//   1. tsconfig.json  `compilerOptions.paths`         (the @cinatra-ai/* alias map)
//   2. next.config.ts `serverExternalPackages` + `transpilePackages`
//
// from ONE checked-in source of truth: config/build-config.manifest.json.
//
// WHY a manifest (not on-disk auto-derivation): the public repo does NOT carry
// the extensions/ tree (connector packages are mirrored back only in specific CI
// jobs), so the ~100 @cinatra-ai/*-connector aliases cannot be read off
// package.json at generation time. A subset (~131) is derivable from in-tree
// package `exports`, but the relationship is bidirectionally incomplete
// (tsconfig-only aliases like agents/mcp-client; export-only subpaths like
// design/*.css). The manifest is therefore the single, environment-independent,
// byte-exact source — adding/removing a package is ONE manifest edit + regen,
// not scattered tsconfig + next.config hand-edits.
//
// One input is generated, not hand-kept (cinatra#5318): the committed
// src/lib/generated/artifact-renderer-aliases.json, which
// scripts/extensions/generate-extension-manifest.mjs writes from the extension
// manifests: one alias per artifact renderer specifier it imports
// (tsconfigPaths) and, since cinatra#5367, one per other extension specifier
// its generated maps import (extensionImportPaths). Its entries
// are merged into the manifest's tsconfigPaths without moving or changing a
// line the manifest already holds (see withGeneratedTsconfigPaths). It is a
// committed file, so this generator still reads no extension tree.
//
// A second generated input works the same way (cinatra#5318): the committed
// src/lib/generated/server-external-packages.json, the server-only
// dependencies the installed connectors declare in
// `cinatra.serverExternalPackages`. Its packages are appended to the
// manifest's nextServerExternalPackages (see
// withGeneratedServerExternalPackages), so the manifest names no package a
// connector owns; a hand line that names a declared package is refused.
//
// The generator OWNS the formatting of the two regions it writes (it normalizes
// the previously hand-aligned whitespace), exactly like
// generate-extension-manifest.mjs / build-design-registry.mjs own their outputs.
// `--check` is FAIL-CLOSED: it re-renders and byte-compares the on-disk regions,
// exiting 1 on any drift (a hand-edit, a stale regeneration, or a manifest
// change that was not re-rendered).
//
// Usage:
//   node scripts/config/generate-build-config.mjs           # write tsconfig.json + next.config.ts regions
//   node scripts/config/generate-build-config.mjs --check    # byte-exact drift check (no writes; exit 1 on drift)

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MANIFEST_PATH = join(REPO_ROOT, "config", "build-config.manifest.json");
const TSCONFIG_PATH = join(REPO_ROOT, "tsconfig.json");
const NEXT_CONFIG_PATH = join(REPO_ROOT, "next.config.ts");
const GENERATED_PATHS_PATH = join(REPO_ROOT, "src", "lib", "generated", "artifact-renderer-aliases.json");
const GENERATED_SERVER_EXTERNALS_PATH = join(REPO_ROOT, "src", "lib", "generated", "server-external-packages.json");

// ---------------------------------------------------------------------------
// Manifest loading + validation
// ---------------------------------------------------------------------------

/**
 * Validate the manifest shape. Throws a precise error on the first problem so a
 * malformed manifest fails loudly rather than emitting garbage config.
 * Pure (input-only); exported for unit testing.
 */
export function validateManifest(manifest) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("manifest must be a JSON object");
  }
  const { tsconfigPaths } = manifest;
  if (!Array.isArray(tsconfigPaths)) {
    throw new Error("manifest.tsconfigPaths must be an array");
  }
  const seen = new Set();
  for (const [i, entry] of tsconfigPaths.entries()) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`manifest.tsconfigPaths[${i}] must be an object`);
    }
    if (typeof entry.alias !== "string" || entry.alias.length === 0) {
      throw new Error(`manifest.tsconfigPaths[${i}].alias must be a non-empty string`);
    }
    if (typeof entry.target !== "string" || entry.target.length === 0) {
      throw new Error(`manifest.tsconfigPaths[${i}].target must be a non-empty string (alias ${entry.alias})`);
    }
    if (seen.has(entry.alias)) {
      throw new Error(`manifest.tsconfigPaths has duplicate alias: ${entry.alias}`);
    }
    seen.add(entry.alias);
  }
  for (const key of ["nextServerExternalPackages", "nextTranspilePackages"]) {
    const arr = manifest[key];
    if (!Array.isArray(arr)) {
      throw new Error(`manifest.${key} must be an array`);
    }
    const seenPkgs = new Set();
    for (const [i, item] of arr.entries()) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`manifest.${key}[${i}] must be an object`);
      }
      const hasComment = typeof item.comment === "string";
      const hasPackage = typeof item.package === "string";
      if (hasComment === hasPackage) {
        throw new Error(`manifest.${key}[${i}] must have exactly one of "comment" or "package"`);
      }
      if (hasPackage) {
        if (item.package.length === 0) {
          throw new Error(`manifest.${key}[${i}].package must be a non-empty string`);
        }
        // A duplicate package in serverExternalPackages / transpilePackages is a
        // real (silent) config bug, not just redundancy — reject it at the source.
        if (seenPkgs.has(item.package)) {
          throw new Error(`manifest.${key} has duplicate package: ${item.package}`);
        }
        seenPkgs.add(item.package);
      }
    }
  }
  return manifest;
}

/** The package an alias belongs to: `@scope/name` for a scoped alias, else its first segment. */
function aliasPackage(alias) {
  return /^@[^/]+\/[^/]+|^[^/]+/.exec(alias)?.[0] ?? alias;
}

/**
 * Merge the generated tsconfig paths into the manifest's own and validate the
 * result. No manifest entry moves or changes, and the last manifest entry keeps
 * its place (it renders without a trailing comma, so an alias written after it
 * would change its line): the diff of the rendered tsconfig.json against the
 * file before the generator emitted an alias is only added lines. An alias the
 * file already lists then keeps its place there (keepGeneratedPlaces).
 *
 * A generated entry the manifest already holds with the same target is kept
 * once, at the manifest's position; the same alias with another target is
 * refused. Every other generated entry (taken in alias order) is written
 * directly before the first manifest alias that sorts after it among the
 * manifest aliases of a package the generator also writes, else directly after
 * the last such manifest alias, else directly before the last manifest entry.
 * The file's two lists (tsconfigPaths, and the optional extensionImportPaths)
 * are merged as one; an alias in both is refused as a duplicate.
 * Pure; exported for unit testing.
 */
export function withGeneratedTsconfigPaths(manifest, generated) {
  if (generated === null || typeof generated !== "object" || !Array.isArray(generated.tsconfigPaths)) {
    throw new Error("the generated tsconfig paths file must be an object with a tsconfigPaths array");
  }
  if (generated.extensionImportPaths !== undefined && !Array.isArray(generated.extensionImportPaths)) {
    throw new Error("the generated tsconfig paths file: extensionImportPaths must be an array");
  }
  const generatedEntries = [
    ...generated.tsconfigPaths,
    ...(generated.extensionImportPaths ?? []).map(extensionImportPathEntry),
  ];
  const hand = manifest.tsconfigPaths;
  const handTargets = new Map(hand.map((e) => [e.alias, e.target]));
  const added = [];
  for (const entry of generatedEntries) {
    const handTarget = handTargets.get(entry?.alias);
    if (handTarget === undefined) {
      added.push(entry);
    } else if (handTarget !== entry.target) {
      throw new Error(
        `generated alias ${entry.alias} -> ${entry.target} differs from the hand-written target ${handTarget}`,
      );
    }
  }
  const generatedPackages = new Set(generatedEntries.map((e) => aliasPackage(e.alias)));
  const anchors = hand.flatMap((e, i) => (generatedPackages.has(aliasPackage(e.alias)) ? [i] : []));
  const before = new Map(); // manifest index -> generated entries written directly before it
  const slotOf = (alias) => {
    const next = anchors.find((i) => hand[i].alias > alias);
    if (next !== undefined) return next;
    if (anchors.length > 0) return anchors[anchors.length - 1] + 1;
    return Math.max(hand.length - 1, 0);
  };
  for (const entry of [...added].sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0))) {
    const slot = slotOf(entry.alias);
    before.set(slot, [...(before.get(slot) ?? []), entry]);
  }
  const merged = [];
  for (let i = 0; i <= hand.length; i++) {
    merged.push(...(before.get(i) ?? []));
    if (i < hand.length) merged.push(hand[i]);
  }
  return validateManifest({
    ...manifest,
    tsconfigPaths: merged,
    generatedAliases: added.map((e) => e.alias),
  });
}

/** An extensionImportPaths line (alias, file inside the package) as a tsconfig path entry. */
function extensionImportPathEntry(entry) {
  const [, scope, name] = /^@([^/]+)\/([^/]+)/.exec(entry?.alias) ?? [];
  if (scope === undefined || typeof entry.file !== "string" || entry.file.length === 0) {
    throw new Error(
      `the generated tsconfig paths file: an extensionImportPaths entry needs a scoped alias and a file (${JSON.stringify(entry)})`,
    );
  }
  return { alias: entry.alias, target: `./extensions/${scope}/${name}/${entry.file}` };
}

/**
 * The merged paths in the order tsconfig.json is written: a generated alias the
 * file already lists keeps its place there (behind the same hand-kept alias), so
 * regeneration moves no line; a new one goes where the merge put it. Hand-kept
 * aliases always follow the manifest's order. `currentAliases` are the aliases
 * of the file as it stands. Pure; exported for unit testing.
 */
export function keepGeneratedPlaces(manifest, currentAliases) {
  const generated = new Set(manifest.generatedAliases ?? []);
  const entries = new Map(manifest.tsconfigPaths.map((e) => [e.alias, e]));
  const kept = new Map(); // hand-kept alias (null = top of the file) -> generated entries behind it
  const placed = new Set();
  let behind = null;
  for (const alias of currentAliases) {
    if (!entries.has(alias)) continue;
    if (!generated.has(alias)) {
      behind = alias;
    } else if (!placed.has(alias)) {
      kept.set(behind, [...(kept.get(behind) ?? []), entries.get(alias)]);
      placed.add(alias);
    }
  }
  const out = [...(kept.get(null) ?? [])];
  for (const entry of manifest.tsconfigPaths) {
    if (placed.has(entry.alias)) continue;
    out.push(entry);
    if (!generated.has(entry.alias)) out.push(...(kept.get(entry.alias) ?? []));
  }
  return out;
}

/** The aliases the paths object of a tsconfig.json text lists, in file order. */
function listedAliases(content) {
  const lines = content.split("\n");
  const open = lines.findIndex((l) => l.trim() === `"paths": {`);
  const aliases = [];
  for (let i = open + 1; open !== -1 && i < lines.length && lines[i].trim() !== "}"; i++) {
    const m = /^\s*("(?:[^"\\]|\\.)*")\s*:/.exec(lines[i]);
    if (m) aliases.push(JSON.parse(m[1]));
  }
  return aliases;
}

/**
 * Append the generated server externals (the packages the installed connectors
 * declare) to the manifest's nextServerExternalPackages and validate the
 * result. No manifest entry moves or changes; the generated packages follow
 * them under one comment, in the order of the generated file. A package the
 * manifest also names by hand is refused: the connector that depends on it
 * owns that line. Pure; exported for unit testing.
 */
export function withGeneratedServerExternalPackages(manifest, generated) {
  if (
    generated === null ||
    typeof generated !== "object" ||
    !Array.isArray(generated.nextServerExternalPackages)
  ) {
    throw new Error("the generated server externals file must be an object with a nextServerExternalPackages array");
  }
  const handPackages = new Set(manifest.nextServerExternalPackages.filter((i) => i.package).map((i) => i.package));
  const added = [];
  for (const [i, entry] of generated.nextServerExternalPackages.entries()) {
    if (entry === null || typeof entry !== "object" || typeof entry.package !== "string" || entry.package.length === 0) {
      throw new Error(`the generated server externals file: entry ${i} must carry a non-empty package name`);
    }
    if (handPackages.has(entry.package)) {
      throw new Error(
        `config/build-config.manifest.json names ${entry.package} in nextServerExternalPackages, ` +
          `which an installed connector declares in cinatra.serverExternalPackages: remove the hand line`,
      );
    }
    added.push({ package: entry.package });
  }
  if (added.length === 0) return validateManifest(manifest);
  return validateManifest({
    ...manifest,
    nextServerExternalPackages: [
      ...manifest.nextServerExternalPackages,
      { comment: "Server-only dependencies the installed connectors declare (cinatra.serverExternalPackages)," },
      { comment: "generated into src/lib/generated/server-external-packages.json: never add one by hand." },
      ...added,
    ],
  });
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`${label} cannot be read as JSON: ${err.message}`);
  }
}

function loadManifest() {
  const manifest = validateManifest(readJson(MANIFEST_PATH, "config/build-config.manifest.json"));
  return withGeneratedServerExternalPackages(
    withGeneratedTsconfigPaths(
      manifest,
      readJson(GENERATED_PATHS_PATH, "src/lib/generated/artifact-renderer-aliases.json"),
    ),
    readJson(GENERATED_SERVER_EXTERNALS_PATH, "src/lib/generated/server-external-packages.json"),
  );
}

// ---------------------------------------------------------------------------
// Renderers (pure; exported for tests)
// ---------------------------------------------------------------------------

/**
 * Render the `compilerOptions.paths` object body (the lines BETWEEN the opening
 * `{` and the closing `}` of the paths object), at the given indent. The body
 * is JSONC-style `key: [value]` entries, one per line. The LAST entry carries NO
 * trailing comma: tsconfig.json is JSONC (line comments) but at least one
 * consumer (scripts/route-graph.mjs) strips only comments and then strict-
 * JSON.parses it, so a trailing comma after the final entry would break it.
 */
export function renderTsconfigPathsBody(tsconfigPaths, indent = "      ") {
  return tsconfigPaths
    .map(
      ({ alias, target }, i) =>
        `${indent}${JSON.stringify(alias)}: [${JSON.stringify(target)}]` +
        (i < tsconfigPaths.length - 1 ? "," : ""),
    )
    .join("\n");
}

/**
 * Render the body of a next.config array (the lines BETWEEN `[` and `]`), at the
 * given indent. Comment items become `// <text>` lines; package items become
 * `"<name>",` lines.
 */
export function renderNextArrayBody(items, indent = "    ") {
  return items
    .map((item) =>
      typeof item.comment === "string"
        ? `${indent}// ${item.comment}`.replace(/ +$/, "")
        : `${indent}${JSON.stringify(item.package)},`,
    )
    .join("\n");
}

// ---------------------------------------------------------------------------
// Region replacement
// ---------------------------------------------------------------------------

/**
 * Replace the body between a `<openMarker>` line and the next line that, when
 * trimmed, equals `<closeTrimmed>`. Returns the new file content. Throws if the
 * region is not found exactly once (defends against the file shape drifting out
 * from under the generator). Pure; exported for tests.
 *
 * @param content    full file text
 * @param openMarker the exact opening line content, trimmed (e.g. `"paths": {`)
 * @param closeTrimmed the trimmed closing line content (e.g. `}` or `],`)
 * @param body       the rendered body (no surrounding newlines)
 */
export function replaceRegion(content, openMarker, closeTrimmed, body) {
  const lines = content.split("\n");
  let openIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === openMarker) {
      if (openIdx !== -1) {
        throw new Error(`region open marker is ambiguous (found more than once): ${openMarker}`);
      }
      openIdx = i;
    }
  }
  if (openIdx === -1) {
    throw new Error(`region open marker not found: ${openMarker}`);
  }
  let closeIdx = -1;
  for (let i = openIdx + 1; i < lines.length; i++) {
    if (lines[i].trim() === closeTrimmed) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    throw new Error(`region close marker not found after open (${openMarker}): ${closeTrimmed}`);
  }
  const before = lines.slice(0, openIdx + 1);
  const after = lines.slice(closeIdx);
  return [...before, body, ...after].join("\n");
}

/** Render the full tsconfig.json content with the paths body replaced. */
export function renderTsconfig(currentContent, manifest) {
  return replaceRegion(
    currentContent,
    `"paths": {`,
    `}`,
    renderTsconfigPathsBody(keepGeneratedPlaces(manifest, listedAliases(currentContent))),
  );
}

/** Render the full next.config.ts content with both array bodies replaced. */
export function renderNextConfig(currentContent, manifest) {
  let out = replaceRegion(
    currentContent,
    `serverExternalPackages: [`,
    `],`,
    renderNextArrayBody(manifest.nextServerExternalPackages),
  );
  out = replaceRegion(
    out,
    `transpilePackages: [`,
    `],`,
    renderNextArrayBody(manifest.nextTranspilePackages),
  );
  return out;
}

// ---------------------------------------------------------------------------
// Drift verdict (pure; exported for tests)
// ---------------------------------------------------------------------------

export function checkExitCode(driftPaths) {
  return driftPaths.length > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main() {
  const check = process.argv.includes("--check");
  const manifest = loadManifest();

  const targets = [
    { path: TSCONFIG_PATH, rel: "tsconfig.json", render: renderTsconfig },
    { path: NEXT_CONFIG_PATH, rel: "next.config.ts", render: renderNextConfig },
  ];

  if (check) {
    const drift = [];
    for (const t of targets) {
      const current = readFileSync(t.path, "utf8");
      const rendered = t.render(current, manifest);
      if (rendered !== current) drift.push(t.rel);
    }
    if (drift.length > 0) {
      console.error(
        "[build-config] DRIFT — generated config differs from checked-in files:",
      );
      for (const d of drift) console.error(`  - ${d}`);
      console.error(
        "config/build-config.manifest.json is the source of truth. Run\n" +
          "  node scripts/config/generate-build-config.mjs\n" +
          "and commit the result (never hand-edit the paths / package-list regions).",
      );
      process.exit(checkExitCode(drift));
    }
    console.log("[build-config] OK — tsconfig.json + next.config.ts match the manifest.");
    return;
  }

  for (const t of targets) {
    const current = readFileSync(t.path, "utf8");
    const rendered = t.render(current, manifest);
    if (rendered !== current) {
      writeFileSync(t.path, rendered);
      console.log(`[build-config] wrote ${t.rel}`);
    } else {
      console.log(`[build-config] ${t.rel} already up to date`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
