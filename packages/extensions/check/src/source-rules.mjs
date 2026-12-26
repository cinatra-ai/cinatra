import { posix } from "node:path";
import { bundledImport } from "./bundled-import.mjs";
import {
  candidateFile,
  CODE_FILE_RE,
  CTX_NON_PORT_KEYS,
  declaredServerEntry,
  isFileAt,
  loadTypeScriptParser,
  moduleSpecifiers,
  parseCodeFile,
} from "./conformance-rules.mjs";
import { stripComments } from "./strip-comments.mjs";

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

// Every start in the same binding run has the same possible ending. Only
// the earliest can win. "type" and "from" are themselves binding characters.
export function* bindingMatches(text, keyword) {
  const starts = keyword === "import" ? /\bimport\s/g : /\bexport\s/g;
  const quoted = /["']([^"']+)["']/y;
  let start;
  while ((start = starts.exec(text))) {
    const first = starts.lastIndex;
    let end = first;
    let last = first;
    while (end < text.length && /[\w*\s{},]/.test(text[end])) {
      if (!/\s/.test(text[end])) last = end + 1;
      end++;
    }
    starts.lastIndex = end;
    const from = last - 4;
    if (last === end || from < first || !text.startsWith("from", from)) continue;
    // Import needs one binding character and a separate space before
    // "from". Both can be whitespace. Export needs neither.
    if (keyword === "import" && (from < first + 2 || !/\s/.test(text[from - 1]))) continue;
    quoted.lastIndex = end;
    const match = quoted.exec(text);
    if (!match) continue;
    starts.lastIndex = quoted.lastIndex;
    yield { index: start.index, specifier: match[1] };
  }
}

const IMPORT_PATTERNS = [
  (text) => bindingMatches(text, "import"),
  /\bimport\s+["']([^"']+)["']/g,
  (text) => bindingMatches(text, "export"),
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
];

function extractImportSpecifiers(fileText) {
  const specs = [];
  for (const re of IMPORT_PATTERNS) {
    if (typeof re === "function") {
      for (const { specifier } of re(fileText)) specs.push(specifier);
    } else {
      for (const m of fileText.matchAll(re)) specs.push(m[1]);
    }
  }
  return specs;
}

function subpathFor(specifier, pkgName) {
  if (specifier === pkgName) return ".";
  const prefix = `${pkgName}/`;
  return specifier.startsWith(prefix) ? `./${specifier.slice(prefix.length)}` : null;
}

export function checkImports(readText, pkg, rules, relFiles) {
  const findings = [];
  const ownName = pkg.name;

  for (const rel of relFiles) {
    const source = readText(rel);
    // What the text patterns find, then what only the syntax tree finds. Neither replaces the other.
    const written = extractImportSpecifiers(stripComments(source));
    const specifiers = [...written, ...moduleSpecifiers(rel, source).filter((spec) => !written.includes(spec))];
    for (const spec of specifiers) {
      if (spec.startsWith(".") || spec.startsWith("/")) continue; // relative/own-tree
      if (spec.startsWith("node:")) continue; // node builtins handled by the fs-ban rule
      if (spec === "@/" || spec.startsWith("@/")) {
        findings.push({
          rule: "imports.core-internal",
          file: rel,
          detail: `imports core-internal path "${spec}" — extensions may only reach the host through register(ctx) ports.`,
        });
        continue;
      }
      if (/(^|\/)dist\//.test(spec)) {
        findings.push({
          rule: "imports.deep-dist",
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
              rule: "imports.undeclared-sdk-subpath",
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
              rule: "imports.undeclared-sdk-subpath",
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
          rule: "imports.non-sdk-first-party",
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

/**
 * Resolve `cinatra.serverEntry` (an exports-map key, e.g. "./register") to
 * the on-disk file it points at, the same resolution
 * `runtime-loader.resolveDeclaredServerEntry` performs host-side. Returns
 * null when it can't be resolved (reported as a separate, distinct finding
 * by the caller — a dangling serverEntry is itself a real problem, but not
 * this check's job to report twice).
 */
function resolveServerEntryFile(tree, pkg) {
  const entry = pkg?.cinatra?.serverEntry;
  if (typeof entry !== "string") return null;
  const target = pkg.exports?.[entry];
  if (typeof target === "string") {
    const rel = target.replace(/^\.\//, "");
    return isFileAt(tree, rel) ? rel : candidateFile(tree, rel.replace(/\.[^./]+$/, ""));
  }
  // `target` can also be a CONDITIONAL exports subtree ({types, default, ...})
  // rather than a bare string — resolveDeclaredServerEntry's host-side
  // authority handles the full conditions algorithm; this is a lighter mirror
  // that just takes the conditional entry's "default" (or first string value)
  // as the best-effort target.
  if (target && typeof target === "object") {
    const candidate = target.default ?? Object.values(target).find((v) => typeof v === "string");
    if (typeof candidate === "string") {
      const rel = candidate.replace(/^\.\//, "");
      if (isFileAt(tree, rel)) return rel;
    }
  }
  // Literal-fallback: `serverEntry` not found in (or package has no)
  // `exports` — treat it as a direct relative path (with a source extension
  // guessed), the same fallback the host's `resolveDeclaredServerEntry`
  // applies when an extension omits an exports map entirely.
  const literal = entry.replace(/^\.\//, "");
  return candidateFile(tree, literal);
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
export function* localReexports(text) {
  const starts = /\bexport\s+([*{])/g;
  const suffix = /\s+from\s+["'](\.\.?(?:\/[^"']+|[?#][^"']*))["']/y;
  let failedThrough = -1;
  let start;
  while ((start = starts.exec(text))) {
    let end = starts.lastIndex;
    if (start[1] === "{") {
      // Nested openings share the first closing brace and its suffix.
      // After a miss still try star exports inside the failed group.
      if (end <= failedThrough) continue;
      const close = text.indexOf("}", end);
      failedThrough = close < 0 ? text.length : close;
      if (close < 0) continue;
      end = close + 1;
    }
    suffix.lastIndex = end;
    const match = suffix.exec(text);
    if (!match) continue;
    starts.lastIndex = suffix.lastIndex;
    yield { index: start.index, specifier: match[1] };
  }
}

const codeFile = (file) => (file && CODE_FILE_RE.test(file) ? file : null);

/** The relative value re-exports of a parsed file, in every spelling. */
function valueReexports(ts, file) {
  return file.statements
    .filter((statement) => {
      if (!ts.isExportDeclaration(statement) || statement.isTypeOnly || !statement.moduleSpecifier) return false;
      const clause = statement.exportClause;
      return !(clause && ts.isNamedExports(clause) && clause.elements.length && clause.elements.every((item) => item.isTypeOnly));
    })
    .map((statement) => statement.moduleSpecifier.text)
    .filter((specifier) => /^\.\.?(?:[/?#]|$)/.test(specifier));
}

// Two readings of the entry, added together: the one the text shows and the one
// the loader takes (`import`, `default`, `require`). The re-exports are those of
// the text and those of the syntax tree; each names the file the bundler takes.
export function checkCtxPorts(tree, rules, pkg) {
  const findings = [];
  const loaded = declaredServerEntry(pkg)?.rel;
  const entries = [resolveServerEntryFile(tree, pkg), loaded ? codeFile(bundledImport(tree, "package.json", `./${loaded}`)) : null];
  const entryFiles = new Set(entries.filter(Boolean));

  const filesToScan = new Set(entryFiles);
  for (const entryFile of entryFiles) {
    const source = tree.readText(entryFile);
    const written = new Set(Array.from(localReexports(stripComments(source)), (found) => found.specifier));
    const specifiers = new Set(written);
    if (CODE_FILE_RE.test(entryFile)) {
      const ts = loadTypeScriptParser();
      for (const specifier of valueReexports(ts, parseCodeFile(ts, entryFile, source))) specifiers.add(specifier);
    }
    for (const specifier of specifiers) {
      if (/[?#]/.test(specifier)) {
        findings.push({
          rule: "ctx-ports.import-with-query",
          file: entryFile,
          detail: `Cannot follow "${specifier}" because it contains a query or hash, so write the import without a query.`,
        });
        continue;
      }
      const bundled = bundledImport(tree, entryFile, specifier);
      let resolved = codeFile(bundled);
      // Where the bundler finds nothing, a re-export the text shows is read as before.
      if (!bundled && written.has(specifier)) {
        resolved = candidateFile(tree, posix.join(posix.dirname(entryFile), specifier).replace(/\.[^./]+$/, ""));
      }
      if (resolved) filesToScan.add(resolved);
    }
  }

  const seen = new Set();
  for (const file of filesToScan) {
    const text = stripComments(tree.readText(file));
    for (const m of text.matchAll(CTX_ACCESS_RE)) {
      const name = m[1];
      if (rules.hostPortNames.has(name) || CTX_NON_PORT_KEYS.has(name)) continue;
      const key = `${file}:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        rule: "ctx-ports.undocumented-access",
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

// Covers static import/require AND dynamic `await import("node:fs")` — the
// generic `checkImports` deliberately skips `node:` specifiers (this rule
// owns them instead), so this must be the ONLY place that catches every
// import FORM, static or dynamic.
const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
const FS_IMPORT_RE = /(?:from\s+|require\(\s*|import\(\s*)["'](node:)?fs(\/promises)?["']/;

export function checkFsAndEnvBans(pkg, relFiles, readText, NODE_FS_ALLOWLIST, PROCESS_ENV_ALLOWLIST) {
  const findings = [];
  for (const rel of relFiles) {
    const key = `${pkg.name}:${rel}`;
    const source = readText(rel);
    const text = stripComments(source);
    // The file is parsed also where the text already shows the import, so a broken file never passes.
    const parsed = moduleSpecifiers(rel, source);
    if ((FS_IMPORT_RE.test(text) || parsed.some((spec) => FS_MODULES.has(spec))) && !NODE_FS_ALLOWLIST.has(key)) {
      findings.push({
        rule: "fs-ban.direct-filesystem-access",
        file: rel,
        detail: 'imports "node:fs"/"fs" — extension source must not perform direct filesystem logging/IO; use ctx.logger.capture (or the relevant host port) instead (cinatra#981).',
      });
    }
    if (/\bprocess\.env\b/.test(text) && !PROCESS_ENV_ALLOWLIST.has(key)) {
      findings.push({
        rule: "env-ban.direct-process-env-access",
        file: rel,
        detail: "reads process.env directly — the manifest-declared env-override mapping on the settings/secrets ports is the only channel (cinatra#982).",
      });
    }
  }
  return findings;
}
