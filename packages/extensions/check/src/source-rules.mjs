// The rules over a package's source files: what they import, which host ports the start file
// uses, and that they read neither the file system nor process.env (cinatra#7012).
// Only the gate of the repositories asks them today; an install does not.
//
// Each rule reads the syntax tree of a file, so a text in quotes and a comment are no code. What they
// read, and what they do not, stands in scripts/audit/extension-coupling-gates.md, "The rules over
// the source text of a package".
// `readText(rel)` gives the text of a file. The start file is always parsed, another file only when
// its text can hold what the rule looks for; one that does not parse is a ScannerError. The caller
// says which files are read.

import { posix } from "node:path";
import { CODE_FILE_RE, CTX_NON_PORT_KEYS, SOURCE_RULES, candidateFile, declaredServerEntry, loadTypeScriptParser, parseCodeFile, walkTree } from "./conformance-rules.mjs";

/** Calls `visit` on every node of the code file `rel`. */
function everyNode(ts, rel, text, visit) {
  walkTree(ts, parseCodeFile(ts, rel, text, rel), visit);
}

/** The value itself, without brackets around it, a type given to it (`as`, `satisfies`, `<…>`) or a `!` behind it. */
function plainValue(ts, node) {
  let value = node;
  while (ts.isParenthesizedExpression(value) || ts.isNonNullExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isTypeAssertionExpression(value)) value = value.expression;
  return value;
}

/**
 * The name a node takes from the value `owner`, or null: `owner.name`, `owner?.name`,
 * `owner!.name`, in code or in a type (`typeof owner.name`). The owner can itself be a
 * member of that name (`this.owner.name`).
 */
function memberOf(ts, node, owner) {
  if (ts.isQualifiedName(node)) return (ts.isIdentifier(node.left) ? node.left : node.left.right).text === owner ? node.right.text : null;
  if (!ts.isPropertyAccessExpression(node)) return null;
  const value = plainValue(ts, node.expression);
  const name = ts.isPropertyAccessExpression(value) ? value.name : value;
  return ts.isIdentifier(name) && name.text === owner ? node.name.text : null;
}

/**
 * The module a node names, or null: an import with or without names, an export from a file,
 * `import x = require("…")`, `import("…")` in code or in a type, and a call of a function whose
 * name ends in `require`. The name is a text in quotes or a template without a value in it, also
 * with a type given to it (`"…" as const`).
 */
function moduleNamedBy(ts, node) {
  let named = null;
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) named = node.moduleSpecifier;
  else if (ts.isExternalModuleReference(node)) named = node.expression;
  else if (ts.isImportTypeNode(node)) named = ts.isLiteralTypeNode(node.argument) ? node.argument.literal : null;
  else if (ts.isCallExpression(node)) {
    const called = plainValue(ts, node.expression);
    const name = ts.isPropertyAccessExpression(called) ? called.name : called;
    if (called.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(name) && name.text.endsWith("require"))) named = node.arguments[0];
  }
  const text = named && plainValue(ts, named);
  return text && ts.isStringLiteralLike(text) ? text.text : null;
}

// ---------------------------------------------------------------------------
// 1. Imports — only public SDK entrypoints, no core-internal/deep-dist/
//    undeclared-peer imports.
// ---------------------------------------------------------------------------

/** What the text of a file has to hold before its imports are read: a part of a name the rule can refuse. */
const REFUSED_NAME_PART = /@\/|dist\/|@cinatra-ai\//;

/** The modules the code file `rel` names, one entry for each place. */
function modulesNamedIn(rel, text) {
  const ts = loadTypeScriptParser();
  const found = [];
  everyNode(ts, rel, text, (node) => {
    const name = moduleNamedBy(ts, node);
    if (name !== null) found.push(name);
  });
  return found;
}

function subpathFor(specifier, pkgName) {
  if (specifier === pkgName) return ".";
  const prefix = `${pkgName}/`;
  return specifier.startsWith(prefix) ? `./${specifier.slice(prefix.length)}` : null;
}

/** RULE: a source file imports of the host only what the SDK packages declare and the modules the host serves. */
export function importFindings(pkg, relFiles, readText, rules) {
  const findings = [];
  const ownName = pkg.name;

  for (const rel of relFiles) {
    const text = readText(rel);
    if (!REFUSED_NAME_PART.test(text)) continue;
    for (const spec of modulesNamedIn(rel, text)) {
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

/** Whether an export declaration gives names of the other file on that are more than types: `export *`, also under one name, or a name without `type`. */
function givesValuesOn(ts, node) {
  if (node.isTypeOnly) return false;
  if (!node.exportClause || !ts.isNamedExports(node.exportClause)) return true;
  return node.exportClause.elements.some((name) => !name.isTypeOnly);
}

/** The folders of a package whose files the rules over the source files do not read: tools and builds write them. */
export const FOLDERS_NOT_ENTERED = Object.freeze(["node_modules", ".git", "dist", "build", ".next", "coverage"]);

/** The code file that the start file `entry` exports from under the relative name `from`, or null; none in a folder of the list above that lies on the way from the start file. */
function fileExportedFrom(tree, entry, from) {
  const folder = posix.dirname(entry);
  const file = codeFileOf(tree, posix.join(folder, from));
  if (file === null) return null;
  const foldersOnTheWay = posix.relative(folder, file).split("/").slice(0, -1);
  return foldersOnTheWay.some((name) => FOLDERS_NOT_ENTERED.includes(name)) ? null : file;
}

/** The code file a path names: the file itself, one with a source ending added, or the source file of a built name (`a.js` for `a.ts`). */
function codeFileOf(tree, rel) {
  const file = candidateFile(tree, rel) ?? candidateFile(tree, rel.replace(/\.[^./]+$/, ""));
  return file !== null && CODE_FILE_RE.test(file) ? file : null;
}

/**
 * The file `cinatra.serverEntry` names, as the loader finds it (`declaredServerEntry`: of the
 * conditions of an `exports` entry `import` is first, then `default`, then `require`), or its source
 * file when the built one is not there. Null when there is none, or when it is no code file;
 * `manifest.server-entry-unresolved` reports an entry that cannot be loaded.
 */
function serverEntryFileOf(tree, pkg) {
  const rel = pkg?.cinatra ? declaredServerEntry(pkg)?.rel : undefined;
  if (!rel) return null;
  return codeFileOf(tree, rel);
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
 * serverEntry and called with ctx is not followed, and a `ctx` of another
 * kind inside the files read (a callback's own parameter) counts as the host's. It
 * DOES follow one level of local relative RE-EXPORT from the entry file
 * (`export {bootstrap} from "./bootstrap"` / `export * from "./lifecycle"`)
 * — the `register`/`bootstrap`/`destroy` ABI hooks are commonly split across
 * sibling files and re-exported from the declared serverEntry, and missing
 * that entirely would be a material blind spot on exactly the lifecycle
 * hooks this check exists for.
 */
export function contextPortFindings(tree, pkg, readText, rules) {
  const findings = [];
  const entryFile = serverEntryFileOf(tree, pkg);
  if (!entryFile) return findings;

  const ts = loadTypeScriptParser();
  const filesToScan = [entryFile];
  const seen = new Set();
  // The list grows only while its first file, the entry, is read.
  for (const file of filesToScan) {
    everyNode(ts, file, readText(file), (node) => {
      if (file === entryFile && ts.isExportDeclaration(node) && givesValuesOn(ts, node)) {
        const from = moduleNamedBy(ts, node);
        const beside = from !== null && /^\.\.?\//.test(from) ? fileExportedFrom(tree, entryFile, from) : null;
        if (beside && !filesToScan.includes(beside)) filesToScan.push(beside);
      }
      const name = memberOf(ts, node, "ctx");
      if (name === null || rules.hostPortNames.has(name) || CTX_NON_PORT_KEYS.has(name)) return;
      const key = `${file}:${name}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({
        rule: SOURCE_RULES.undocumentedPort,
        file,
        detail: `ctx.${name} is not one of the documented host ports (${[...rules.hostPortNames].join(", ")}) — register(ctx) may only use documented ports.`,
      });
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// #981/#982 deny-by-default: node:fs and process.env.
// ---------------------------------------------------------------------------

// `importFindings` skips `node:` modules, so this is the only rule that reads an import of the
// file system, in every form.
const FS_MODULE_RE = /^(?:node:)?fs(?:\/promises)?$/;

/** Whether the code file `rel` takes `env` from `process`. */
function readsProcessEnv(rel, text) {
  const ts = loadTypeScriptParser();
  let reads = false;
  everyNode(ts, rel, text, (node) => {
    if (memberOf(ts, node, "process") === "env") reads = true;
  });
  return reads;
}

/**
 * RULE: a source file reads no file system and no process.env. `allowed` names the files the caller
 * lets through, each as `<package name>:<path>`: one list for the file system, one for process.env.
 */
export function fsAndEnvFindings(pkg, relFiles, readText, allowed) {
  const findings = [];
  for (const rel of relFiles) {
    const key = `${pkg.name}:${rel}`;
    const text = readText(rel);
    if (/\bfs\b/.test(text) && !allowed.fs.has(key) && modulesNamedIn(rel, text).some((name) => FS_MODULE_RE.test(name))) {
      findings.push({
        rule: SOURCE_RULES.fileSystem,
        file: rel,
        detail: 'imports "node:fs"/"fs" — extension source must not perform direct filesystem logging/IO; use ctx.logger.capture (or the relevant host port) instead (cinatra#981).',
      });
    }
    if (/\bprocess\b/.test(text) && !allowed.env.has(key) && readsProcessEnv(rel, text)) {
      findings.push({
        rule: SOURCE_RULES.processEnv,
        file: rel,
        detail: "reads process.env directly — the manifest-declared env-override mapping on the settings/secrets ports is the only channel (cinatra#982).",
      });
    }
  }
  return findings;
}
