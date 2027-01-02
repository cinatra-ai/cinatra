// The rules over the text of a package's source files: what it imports, which host ports its
// start file uses, and that it reads neither the file system nor process.env (cinatra#7012).
// They refuse in the gate of the repositories only; an installation does not run them (cinatra#7013).
//
// `readCode(rel)` gives the text of a file without its comments. `tree` is the package as in
// ./package-files.mjs; only its `isFile` is asked for. The caller says which files are read.
//
// The rules are patterns over a text. What they read, and which ordinary forms they do not read,
// stands in scripts/audit/extension-coupling-gates.md, "The rules over the source text of a package".

import { posix } from "node:path";
import { CODE_FILE_RE, CTX_NON_PORT_KEYS, NODE_IMPORT_CONDITIONS, NODE_REQUIRE_CONDITIONS, SOURCE_RULES, candidateFile, declaredServerEntry, ownNamePath } from "./conformance-rules.mjs";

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
// The two with bindings are read from the quote back to the keyword (`namedAfterFrom`): as one pattern
// each, they go over the same blanks and names many times.
// Without a blank the quote can also end a text whose last word is `import` or `from`, such as
// "./bulk-import". Only what looks like a module name counts then.
const SIDE_EFFECT_IMPORT_RE = /\bimport(?:\s+["']([^"']+)|["']((?:\.{0,2}\/|[\w@#$~])[^"'\s]*))["']/g;
const MODULE_NAME_RE = /^(?:\.{0,2}\/|[\w@#$~])\S*$/;
const REQUIRE_RE = /\brequire\(\s*["']([^"']+)["']\s*\)/g;
const DYNAMIC_IMPORT_RE = /\bimport\(\s*["']([^"']+)["']\s*\)/g;

const BINDING_RE = /[\w*\s{},]/;

/**
 * The names after `from` in `<keyword> <bindings> from "x"`. `hasBindings(text)` judges what stands
 * between the keyword and `from`: signs of bindings only. What one match
 * took is no start of another.
 */
function* namedAfterFrom(text, keywordRe, hasBindings) {
  const quote = /["']/g;
  const quoted = /[^"']+["']/y;
  let taken = 0;
  for (let m = quote.exec(text); m; m = quote.exec(text)) {
    let start = m.index;
    while (start > taken && BINDING_RE.test(text[start - 1])) start--;
    const run = text.slice(start, m.index);
    const before = run.trimEnd();
    if (!before.endsWith("from")) continue;
    const head = before.slice(0, -"from".length);
    const keyword = keywordRe.exec(head);
    if (!keyword || !hasBindings(head.slice(keyword.index + keyword[0].length))) continue;
    quoted.lastIndex = m.index + 1;
    const name = quoted.exec(text);
    const bothBlanks = before !== run && /\s/.test(head[keyword.index + keyword[0].length]);
    if (!name || (!bothBlanks && !MODULE_NAME_RE.test(name[0]))) continue;
    yield name[0].slice(0, -1);
    taken = quote.lastIndex = quoted.lastIndex;
  }
}

function extractImportSpecifiers(fileText) {
  const names = (re) => Array.from(fileText.matchAll(re), (m) => m[1] ?? m[2]);
  return [
    // `import a from`, `import{a}from`: a name is apart from both words.
    ...namedAfterFrom(fileText, /\bimport(?=[\s{*])/, (bindings) => (bindings.length > 2 || bindings === "{}") && /\W/.test(bindings.at(-1))),
    ...names(SIDE_EFFECT_IMPORT_RE),
    ...namedAfterFrom(fileText, /\bexport(?=[\s{*])/, () => true),
    ...names(REQUIRE_RE),
    ...names(DYNAMIC_IMPORT_RE),
  ];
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
    const text = readCode(rel);
    for (const spec of extractImportSpecifiers(text)) {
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
      if (spec === ownName || spec.startsWith(`${ownName}/`)) continue; // own package, through its own exports
      if (/(^|\/)dist\//.test(spec)) {
        findings.push({
          rule: SOURCE_RULES.deepDist,
          file: rel,
          detail: `imports a deep "dist/" path ("${spec}") — only a package's declared subpath exports are a stable contract.`,
        });
        continue;
      }
      if (spec.startsWith("@cinatra-ai/")) {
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
 * The names of the package's own files in `export * from "./x"` and `export {a} from "./x"`: a relative
 * one, or the own name `ownName` and a path below it. Many such starts can have the same `}` after them,
 * and the text after that is read once.
 */
function localReExports(text, ownName) {
  const start = /\bexport\s*[*{]/g;
  const named = /\s*from\s*["']([^"']+)["']/y;
  const local = (name) => /^\.\.?\/./.test(name) || name === ownName || name.startsWith(`${ownName}/`);
  const names = [];
  let close = -1;
  let refused = -1;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    let end = start.lastIndex - 1;
    if (text[end] === "{") {
      if (close < end) close = text.indexOf("}", end);
      if (close === -1) close = text.length;
      if (close === text.length || close === refused) continue;
      end = close;
    }
    named.lastIndex = end + 1;
    const found = named.exec(text);
    if (found && local(found[1])) {
      names.push(found[1]);
      start.lastIndex = named.lastIndex;
    } else if (end === close) refused = close;
  }
  return names;
}

/**
 * ctx-port discipline: register(ctx)/bootstrap(ctx)/destroy(ctx) may only
 * use documented `ExtensionHostContext` ports. SCOPE, deliberately narrow: a
 * static regex scan of ONLY the resolved `cinatra.serverEntry` module (the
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
 * (`export {bootstrap} from "./bootstrap"` / `export * from "./lifecycle"`)
 * — the `register`/`bootstrap`/`destroy` ABI hooks are commonly split across
 * sibling files and re-exported from the declared serverEntry, and missing
 * that entirely would be a material blind spot on exactly the lifecycle
 * hooks this check exists for.
 */
export function contextPortFindings(tree, pkg, readCode, rules) {
  const findings = [];
  const entryFile = resolveServerEntryFile(tree, pkg);
  if (!entryFile) return findings;

  const filesToScan = [entryFile];
  const entryText = readCode(entryFile);
  const files = { has: (rel) => tree.isFile(rel) };
  const conditions = /\.cts$/i.test(entryFile) ? NODE_REQUIRE_CONDITIONS : NODE_IMPORT_CONDITIONS;
  for (const written of localReExports(entryText, pkg.name)) {
    const folder = posix.dirname(entryFile);
    const own = ownNamePath(pkg, files, entryFile, written, conditions);
    // A written name that no file stands for is looked up without its query or fragment, as the
    // release build does. They are cut from the written name, never from the folder.
    const names = own === undefined ? [posix.join(folder, written), posix.join(folder, written.split(/[?#]/)[0])] : own === null ? [] : [own];
    const resolved = namedFile(tree, ...names);
    if (resolved && !filesToScan.includes(resolved)) filesToScan.push(resolved);
  }

  const seen = new Set();
  for (const file of filesToScan) {
    const text = file === entryFile ? entryText : readCode(file);
    for (const m of text.matchAll(CTX_ACCESS_RE)) {
      const name = m[1];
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

// `importFindings` skips `node:` specifiers; this rule reads those of the file
// system: after `from`, in `require(…)` and in `import(…)`.
const FS_IMPORT_RE = /(?:from\s*|require\(\s*|import\(\s*)["'](node:)?fs(\/promises)?["']/;

/**
 * RULE: a source file reads no file system and no process.env. `allowed` names the files the caller
 * lets through, each as `<package name>:<path>`: one list for the file system, one for process.env.
 */
export function fsAndEnvFindings(pkg, relFiles, readCode, allowed) {
  const findings = [];
  for (const rel of relFiles) {
    const key = `${pkg.name}:${rel}`;
    const text = readCode(rel);
    if (FS_IMPORT_RE.test(text) && !allowed.fs.has(key)) {
      findings.push({
        rule: SOURCE_RULES.fileSystem,
        file: rel,
        detail: 'imports "node:fs"/"fs" — extension source must not perform direct filesystem logging/IO; use ctx.logger.capture (or the relevant host port) instead (cinatra#981).',
      });
    }
    if (/\bprocess\.env\b/.test(text) && !allowed.env.has(key)) {
      findings.push({
        rule: SOURCE_RULES.processEnv,
        file: rel,
        detail: "reads process.env directly — the manifest-declared env-override mapping on the settings/secrets ports is the only channel (cinatra#982).",
      });
    }
  }
  return findings;
}
