import { extname, posix } from "node:path";
import {
  candidateFile,
  CODE_FILE_RE,
  CTX_NON_PORT_KEYS,
  declaredServerEntry,
  loadTypeScriptParser,
  moduleSpecifiers,
  moduleSpecifiersInFile,
  parseCodeFile,
} from "./conformance-rules.mjs";
import { stripComments } from "./strip-comments.mjs";

// ---------------------------------------------------------------------------
// 1. Imports — only public SDK entrypoints, no core-internal/deep-dist/
//    undeclared-peer imports.
// ---------------------------------------------------------------------------

function subpathFor(specifier, pkgName) {
  if (specifier === pkgName) return ".";
  const prefix = `${pkgName}/`;
  return specifier.startsWith(prefix) ? `./${specifier.slice(prefix.length)}` : null;
}

export function checkImports(readText, pkg, rules, relFiles) {
  const findings = [];
  const ownName = pkg.name;

  for (const rel of relFiles) {
    for (const spec of moduleSpecifiers(rel, readText(rel))) {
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

function resolveCodeFile(tree, rel) {
  let file = candidateFile(tree, rel);
  const ext = extname(rel);
  if (!file && [".js", ".mjs", ".cjs", ".jsx"].includes(ext)) {
    file = candidateFile(tree, rel.slice(0, -ext.length));
  }
  return file && CODE_FILE_RE.test(file) ? file : null;
}

// Follow one level of local re-exports from the host entry.
export function checkCtxPorts(tree, rules, pkg, paths = posix) {
  const findings = [];
  const relEntry = declaredServerEntry(pkg)?.rel;
  const entryFile = relEntry && resolveCodeFile(tree, relEntry);
  if (!entryFile) return findings;

  const filesToScan = new Set([entryFile]);
  const ts = loadTypeScriptParser();
  const entryText = tree.readText(entryFile);
  const entry = parseCodeFile(ts, entryFile, entryText);
  for (const statement of entry.statements) {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly || !statement.moduleSpecifier) continue;
    const clause = statement.exportClause;
    if (clause && ts.isNamedExports(clause) && clause.elements.length && clause.elements.every((item) => item.isTypeOnly)) continue;
    const spec = statement.moduleSpecifier.text;
    if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
    const rel = paths.join(paths.dirname(entryFile), spec);
    const resolved = resolveCodeFile(tree, rel);
    if (resolved) filesToScan.add(resolved);
  }

  const seen = new Set();
  for (const file of filesToScan) {
    const source = file === entryFile ? entryText : tree.readText(file);
    if (file !== entryFile) parseCodeFile(ts, file, source);
    const text = stripComments(source);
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

const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);

// The names the global object goes by, on the server and in a browser.
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);

function fileChecker(ts, file) {
  const owns = (name) => name === file.fileName;
  const host = {
    getSourceFile: (name) => owns(name) ? file : undefined,
    fileExists: owns,
    readFile: (name) => owns(name) ? file.text : undefined,
    getDefaultLibFileName: () => "lib.d.ts",
    getCurrentDirectory: () => "",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile: () => {},
  };
  const options = { noLib: true, noResolve: true, allowJs: true, types: [] };
  return ts.createProgram([file.fileName], options, host).getTypeChecker();
}

function bindsProcessModule(ts, decl) {
  const isProcess = (spec) => spec && ts.isStringLiteralLike(spec) && ["process", "node:process"].includes(spec.text);
  if (ts.isImportClause(decl)) return isProcess(decl.parent.moduleSpecifier);
  if (ts.isNamespaceImport(decl)) return isProcess(decl.parent.parent.moduleSpecifier);
  if (ts.isImportEqualsDeclaration(decl)) {
    return ts.isExternalModuleReference(decl.moduleReference) && isProcess(decl.moduleReference.expression);
  }
  if (!ts.isVariableDeclaration(decl) || !(decl.parent.flags & ts.NodeFlags.Const)) return false;
  const call = decl.initializer;
  return call && ts.isCallExpression(call) && ts.isIdentifier(call.expression) &&
    call.expression.text === "require" && isProcess(call.arguments[0]);
}

function readsProcessEnv(ts, file) {
  let checker;
  function isGlobal(root) {
    checker ??= fileChecker(ts, file);
    const declarations = checker.getSymbolAtLocation(root)?.declarations ?? [];
    return declarations.every((decl) => decl.getSourceFile() !== file ||
      (decl.flags & ts.NodeFlags.Ambient) || (root.text === "process" && bindsProcessModule(ts, decl)));
  }

  // Brackets and type wrappers (`(globalThis as any)`) leave the value as it is.
  const bare = (node) =>
    ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) ? bare(node.expression) : node;

  function receiver(node, name) {
    if (ts.isPropertyAccessExpression(node) && node.name.text === name) return bare(node.expression);
    if (ts.isElementAccessExpression(node)) {
      const key = node.argumentExpression;
      if (ts.isStringLiteralLike(key) && key.text === name) return bare(node.expression);
    }
  }

  function visit(node) {
    // A class evaluates its base expression at runtime.
    if (ts.isInterfaceDeclaration(node) || (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword)) return;
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
    const target = receiver(node, "env");
    if (target) {
      if (ts.isIdentifier(target) && target.text === "process" && isGlobal(target)) return true;
      const root = receiver(target, "process");
      if (root && ts.isIdentifier(root) && GLOBAL_OBJECTS.has(root.text) && isGlobal(root)) return true;
    }
    return ts.forEachChild(node, visit);
  }
  return visit(file);
}

export function checkFsAndEnvBans(pkg, relFiles, readText, NODE_FS_ALLOWLIST, PROCESS_ENV_ALLOWLIST) {
  const findings = [];
  for (const rel of relFiles) {
    const key = `${pkg.name}:${rel}`;
    const ts = loadTypeScriptParser();
    const file = parseCodeFile(ts, rel, readText(rel));
    if (moduleSpecifiersInFile(ts, file).some((spec) => FS_MODULES.has(spec)) && !NODE_FS_ALLOWLIST.has(key)) {
      findings.push({
        rule: "fs-ban.direct-filesystem-access",
        file: rel,
        detail: 'imports "node:fs"/"fs" — extension source must not perform direct filesystem logging/IO; use ctx.logger.capture (or the relevant host port) instead (cinatra#981).',
      });
    }
    if (readsProcessEnv(ts, file) && !PROCESS_ENV_ALLOWLIST.has(key)) {
      findings.push({
        rule: "env-ban.direct-process-env-access",
        file: rel,
        detail: "reads process.env directly — the manifest-declared env-override mapping on the settings/secrets ports is the only channel (cinatra#982).",
      });
    }
  }
  return findings;
}
