// The rules over the text of a package's source files: what it imports, which host ports its
// start file uses, and that it reads neither the file system nor process.env (cinatra#7012).
// Only the gate of the repositories asks them today; an install does not.
//
// `readCode(rel)` gives the text of a file without its comments. `tree` is the package as in
// ./package-files.mjs; only its `isFile` is asked for. The caller says which files are read.
//
// The rules are patterns over the code of a file, with the uses that its syntax tree shows beside
// them (./source-reading.mjs). What they read, and which ordinary forms they do not read, stands in
// scripts/audit/extension-coupling-gates.md, "The rules over the source text of a package".

import { posix } from "node:path";
import { CODE_FILE_RE, CTX_NON_PORT_KEYS, SOURCE_RULES, candidateFile, declaredServerEntry } from "./conformance-rules.mjs";
import { readSource } from "./source-reading.mjs";

// ---------------------------------------------------------------------------
// 1. Imports — only public SDK entrypoints, no core-internal/deep-dist/
//    undeclared-peer imports.
// ---------------------------------------------------------------------------

// Deliberately NARROW, real-import-syntax-anchored patterns — a loose
// "from" + quoted-string scan false-matched arbitrary prose ("derived from
// 'x'", a redacted "all fields stripped" placeholder, etc.) during this
// checker's own fleet spot-check. Each pattern anchors on the actual
// import/require/export keyword so it cannot cross a statement boundary:
//   - static import with bindings: `import {a, b as c} from "x"` / `import *
//     as ns from "x"` / `import type T from "x"` (bindings restricted to
//     identifier/comma/space/braces/asterisk/"as"/"type" characters only)
//   - bare side-effect import: `import "x"`
//   - re-export: `export {a} from "x"` / `export * from "x"`
//   - `require("x")`
//   - dynamic `import("x")`
const IMPORT_PATTERNS = [
  /\bimport\s+(?:type\s+)?[\w*\s{},]+\s+from\s+["']([^"']+)["']/g,
  /\bimport\s+["']([^"']+)["']/g,
  /\bexport\s+(?:type\s+)?[\w*\s{},]*\s*from\s+["']([^"']+)["']/g,
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
];

function extractImportSpecifiers(fileText) {
  const specs = [];
  for (const re of IMPORT_PATTERNS) {
    for (const m of fileText.matchAll(re)) specs.push(m[1]);
  }
  return specs;
}

/** The module names of a reading: what the patterns find in its text, then what only the tree finds. */
function specifiersOf(reading) {
  const specs = extractImportSpecifiers(reading.text);
  const matched = new Map();
  for (const spec of specs) matched.set(spec, (matched.get(spec) ?? 0) + 1);
  for (const spec of reading.modules) {
    const left = matched.get(spec) ?? 0;
    if (left > 0) matched.set(spec, left - 1);
    else specs.push(spec);
  }
  return specs;
}

function subpathFor(specifier, pkgName) {
  if (specifier === pkgName) return ".";
  const prefix = `${pkgName}/`;
  return specifier.startsWith(prefix) ? `./${specifier.slice(prefix.length)}` : null;
}

/** RULE: a source file imports of the host only what the SDK packages declare and the modules the host serves. */
export function importFindings(pkg, relFiles, readCode, rules) {
  const findings = [];
  const ownName = pkg.name;

  for (const rel of relFiles) {
    for (const spec of specifiersOf(readSource(rel, readCode(rel)))) {
      if (spec.startsWith(".") || spec.startsWith("/")) continue; // relative/own-tree
      if (spec.startsWith("node:")) continue; // node builtins handled by the fs-ban rule
      if (spec === "@/" || spec.startsWith("@/")) {
        findings.push({
          rule: SOURCE_RULES.coreInternal,
          file: rel,
          detail: `imports core-internal path "${spec}" — extensions may only reach the host through register(ctx) ports.`,
        });
        continue;
      }
      if (/(^|\/)dist\//.test(spec)) {
        findings.push({
          rule: SOURCE_RULES.deepDist,
          file: rel,
          detail: `imports a deep "dist/" path ("${spec}") — only a package's declared subpath exports are a stable contract.`,
        });
        continue;
      }
      if (spec.startsWith("@cinatra-ai/")) {
        if (spec === ownName || spec.startsWith(`${ownName}/`)) continue; // own package, fine
        if (spec.startsWith("@cinatra-ai/sdk-extensions")) {
          const sub = subpathFor(spec, "@cinatra-ai/sdk-extensions");
          if (sub === null || !rules.sdkExtensionsExports.includes(sub)) {
            findings.push({
              rule: SOURCE_RULES.undeclaredSdkSubpath,
              file: rel,
              detail: `imports "${spec}" — not one of @cinatra-ai/sdk-extensions's declared exports (${rules.sdkExtensionsExports.join(", ")}).`,
            });
          }
          continue;
        }
        if (spec.startsWith("@cinatra-ai/sdk-ui")) {
          const sub = subpathFor(spec, "@cinatra-ai/sdk-ui");
          if (sub === null || !rules.sdkUiExports.includes(sub)) {
            findings.push({
              rule: SOURCE_RULES.undeclaredSdkSubpath,
              file: rel,
              detail: `imports "${spec}" — not one of @cinatra-ai/sdk-ui's declared exports (${rules.sdkUiExports.join(", ")}).`,
            });
          }
          continue;
        }
        // The host-served primitives module (cinatra#3867): the specifier the
        // SDK declares, EXACTLY — the host serves it (host-shared-primitives-
        // contract.md); a subpath of it is no such module and is refused below.
        if (spec === rules.hostDesignPrimitivesModule) continue;
        // The host-served read-only dashboard composition (cinatra#3092,
        // cinatra#3828): the SDK's specifier EXACTLY, as the inventory admits
        // it; its base package and every other subpath are refused below.
        if (spec === rules.hostDashboardCompositionModule) continue;
        // Any other @cinatra-ai/* package: cross-extension or undeclared
        // first-party coupling — the two public SDK entrypoints are the
        // ONLY first-party code dependency an extension may have.
        findings.push({
          rule: SOURCE_RULES.nonSdkFirstParty,
          file: rel,
          detail: `imports "${spec}" — the only first-party package(s) an extension may depend on are @cinatra-ai/sdk-extensions and @cinatra-ai/sdk-ui (and the host-served modules "${rules.hostDesignPrimitivesModule}" and "${rules.hostDashboardCompositionModule}", exactly).`,
        });
        continue;
      }
      // Any other bare npm specifier (react, zod, next, etc.) is out of
      // #979's scope here — that's ordinary dependency hygiene (caught by
      // npm/pnpm install itself, or knip), not the extension→host BOUNDARY
      // this checker polices. Only @cinatra-ai/* first-party coupling,
      // core-internal `@/`, and deep `dist/` paths are boundary concerns.
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 3. ctx-port discipline — register(ctx) uses documented ports only.
// ---------------------------------------------------------------------------

const CTX_ACCESS_RE = /\bctx\.([A-Za-z_$][\w$]*)/g;

// The endings the release build (esbuild, scripts/extensions/build-server-entry.mjs) puts after a
// name, in its order, and the source endings it reads for a name that ends like a built file.
const BUILD_ENDINGS = [".tsx", ".ts", ".jsx", ".js"];
const SOURCE_ENDINGS = { ".js": [".ts", ".tsx"], ".jsx": [".ts", ".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

/**
 * The file of the package that the path `name` stands for, as the release build finds it: the file
 * itself, the name with an ending, the source of a built name, the index file of a folder. After
 * these the other endings of source code (`candidateFile`). The paths of `names` are looked up in
 * their order, and the first that a file stands for decides. Null when there is none, and for a
 * named file that is no code file (data such as JSON): no port is read of it.
 */
function namedFile(tree, ...names) {
  for (const name of names) {
    const ending = posix.extname(name);
    const candidates = [
      name,
      ...BUILD_ENDINGS.map((e) => `${name}${e}`),
      ...(SOURCE_ENDINGS[ending] ?? []).map((e) => `${name.slice(0, -ending.length)}${e}`),
      ...BUILD_ENDINGS.map((e) => `${name}/index${e}`),
    ];
    const found = candidates.find((c) => tree.isFile(c)) ?? candidateFile(tree, name);
    if (found) return found === name && ending && !CODE_FILE_RE.test(name) ? null : found;
  }
  return null;
}

/**
 * The start file of `cinatra.serverEntry` as the loader takes it (`declaredServerEntry`): the target
 * of its `exports` key, from a map of conditions the value of `import`, else `default`, else
 * `require`; without that key the path itself. Null where the loader takes none, which
 * `manifest.server-entry-unresolved` reports.
 */
function resolveServerEntryFile(tree, pkg) {
  const rel = declaredServerEntry(pkg)?.rel;
  return rel ? namedFile(tree, rel) : null;
}

/**
 * ctx-port discipline: register(ctx)/bootstrap(ctx)/destroy(ctx) may only
 * use documented `ExtensionHostContext` ports. SCOPE, deliberately narrow: a
 * reading of ONLY the resolved `cinatra.serverEntry` module (the
 * one file the SDK ABI guarantees receives `ExtensionHostContext` — see
 * `register.ts`'s `ExtensionServerEntry`). Any other `ctx`-named parameter
 * elsewhere in the package (a webhook handler's `WebhookContext`, a devSetup
 * hook's own ctx shape, an MCP tool handler's ctx) is a DIFFERENT type this
 * check must not confuse with the host port surface — scanning the whole
 * source tree for a bare `ctx.` produced exactly that false-positive class
 * during this checker's own fleet spot-check. This is a heuristic, not a
 * type-aware call-graph analysis: a ctx-taking helper imported into
 * serverEntry and called with a RENAMED ctx parameter is not followed. It
 * DOES follow one level of local relative RE-EXPORT from the entry file
 * (`export {bootstrap} from "./bootstrap"` / `export * from "./lifecycle"`,
 * also as an import that the file then exports)
 * — the `register`/`bootstrap`/`destroy` ABI hooks are commonly split across
 * sibling files and re-exported from the declared serverEntry, and missing
 * that entirely would be a material blind spot on exactly the lifecycle
 * hooks this check exists for.
 */
// Read beside the tree where every text of the start file is read.
const LOCAL_REEXPORT_RE = /\bexport\s+(?:\*|\{[^}]*\})\s+from\s+["'](\.\.?\/[^"']+)["']/g;

export function contextPortFindings(tree, pkg, readCode, rules) {
  const findings = [];
  const entryFile = resolveServerEntryFile(tree, pkg);
  if (!entryFile) return findings;

  const filesToScan = [entryFile];
  const entry = readSource(entryFile, readCode(entryFile));
  const matched = entry.everyText ? [...entry.reexportText.matchAll(LOCAL_REEXPORT_RE)].map((m) => m[1]) : [];
  for (const written of [...entry.reexports, ...matched]) {
    const folder = posix.dirname(entryFile);
    // A written name that no file stands for is looked up without its query or fragment, as the
    // release build does. They are cut from the written name, never from the folder.
    const resolved = namedFile(tree, posix.join(folder, written), posix.join(folder, written.split(/[?#]/)[0]));
    if (resolved && !filesToScan.includes(resolved)) filesToScan.push(resolved);
  }

  const seen = new Set();
  for (const file of filesToScan) {
    const reading = file === entryFile ? entry : readSource(file, readCode(file));
    for (const name of [...[...reading.text.matchAll(CTX_ACCESS_RE)].map((m) => m[1]), ...reading.ports]) {
      if (rules.hostPortNames.has(name) || CTX_NON_PORT_KEYS.has(name)) continue;
      const key = `${file}:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        rule: SOURCE_RULES.undocumentedPort,
        file,
        detail: `ctx.${name} is not one of the documented host ports (${[...rules.hostPortNames].join(", ")}) — register(ctx) may only use documented ports.`,
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// #981/#982 deny-by-default: node:fs and process.env.
// ---------------------------------------------------------------------------

const FS_MODULE_RE = /^(?:node:)?fs(?:\/promises)?$/;

// `importFindings` skips `node:` specifiers; this rule reads those of the file
// system: after `from`, in `require(…)` and in `import(…)`.
const FS_IMPORT_RE = /(?:from\s+|require\(\s*|import\(\s*)["'](node:)?fs(\/promises)?["']/;

/**
 * RULE: a source file reads no file system and no process.env. `allowed` names the files the caller
 * lets through, each as `<package name>:<path>`: one list for the file system, one for process.env.
 */
export function fsAndEnvFindings(pkg, relFiles, readCode, allowed) {
  const findings = [];
  for (const rel of relFiles) {
    const key = `${pkg.name}:${rel}`;
    const reading = readSource(rel, readCode(rel));
    if ((FS_IMPORT_RE.test(reading.text) || reading.modules.some((spec) => FS_MODULE_RE.test(spec))) && !allowed.fs.has(key)) {
      findings.push({
        rule: SOURCE_RULES.fileSystem,
        file: rel,
        detail: 'imports "node:fs"/"fs" — extension source must not perform direct filesystem logging/IO; use ctx.logger.capture (or the relevant host port) instead (cinatra#981).',
      });
    }
    if ((/\bprocess\.env\b/.test(reading.text) || reading.env) && !allowed.env.has(key)) {
      findings.push({
        rule: SOURCE_RULES.processEnv,
        file: rel,
        detail: "reads process.env directly — the manifest-declared env-override mapping on the settings/secrets ports is the only channel (cinatra#982).",
      });
    }
  }
  return findings;
}
