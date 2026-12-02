#!/usr/bin/env node
// Application border gate — classes 1, 3 and 4 (cinatra#3821, cinatra#3968).
//
// THE RULE. The application offers the same roads to every extension. What an
// artifact holds is the work of the agent extension whose flow creates it; a
// connector gives an agent its connection and tools; an artifact extension
// declares the type and draws it from its content. The application gains no
// function for one artifact type, one agent or one connector.
//
// WHAT THIS GATE REFUSES, over application code (`src/` and every
// `packages/*/src`; .ts .tsx .mts .cts .js .jsx .mjs .cjs):
//   CLASS 1 (`types`)  — a string literal (or a template literal without
//     substitutions) whose text EQUALS an object type id an extension claims,
//     or has the id shape `<namespace>:<local>` under a namespace a claim
//     declares, in any position. Key `<file> :: type :: <id>`, with its count.
//     COUNT ONCE beside the display boundary gate (G1,
//     artifact-ui-boundary-gate.mjs): G1 reads a type id only in a `.tsx`
//     module and only in a keying position; this gate reads every other
//     position of every module. It imports G1's own classifyIdentity and
//     keyingKindOf and skips exactly a literal G1 classifies as an object type
//     in a keying position, so the partition is G1's definition and cannot
//     drift from it; a literal G1 counts is still refused by G1.
//   CLASS 2 (`names`) was a module whose path carried a word of a hand-kept
//     word list. It was removed (cinatra#5060): an extension may have any
//     name, so a list of words cannot be the border. The domain modules that
//     list found are tracked by their clean-up issues (cinatra#4513 to
//     cinatra#4530), not by a check.
//   CLASS 3 (`ceilings`) — every module on the class 1 floor
//     carries a CEILING: its count of top-level value declarations (the names
//     of top-level functions, classes and variables, exported or not). A count
//     above the ceiling is refused; a count below it is a stale entry. A fix
//     inside an existing declaration adds no name, so a listed module stays
//     maintainable while its surface cannot widen.
//   CLASS 4 (`setup`, cinatra#3968) — application code that draws a
//     connector's setup page. A connector draws its own setup page; the
//     application supplies only Sharing. The SDK modules a connector draws that
//     page with (CONNECTOR_SETUP_PAGE_MODULES) are read by import: a JSX element
//     whose tag is bound by a static import from one of them (named, aliased or
//     through a namespace import) is a finding when the application gives it
//     setup content through a prop the SDK renders (SETUP_CONTENT_PROPS, read
//     from the SDK source): the page shell's `children` (as an attribute or as
//     nested children) and `actions`; the columns' `fields` and `aside` (the
//     status column; nested children do not reach a rendered prop there).
//     Header text (`title`, `label`, `description`) and state copy
//     (`loadingLabel`, `errorLabel`) are not read.
//     THE CONTENT PRINCIPLE: a value is application content only when the gate
//     can show it (drawsSetupContent): intrinsic markup, an element of an
//     application component, a non-blank string or a number, a call of
//     application code, or an array, conditional, logical expression or
//     same-module constant holding one. Everything else is no finding:
//     `null`, `undefined`, booleans of any form, blank strings, parameters and
//     props, imported values, elements of components loaded at run time.
//     THE COMPONENT PRINCIPLE: a component is the application's only when it
//     resolves (through same-module constants, object-literal registries and
//     member access) to an import from application code (the `@/` alias, a
//     relative path, a workspace package), a declaration in the module or a
//     function written in place, or to a call of application code, or to a
//     library call given such a component or a loader that imports an
//     application module by a literal specifier (`lazy(() => import("@/…"))`).
//     A component the gate cannot resolve so (a parameter, an awaited value, a
//     member of a value that is no import, a library call given a loader of any
//     other form) is the connector's own, loaded at run time; no loader shapes
//     are listed. Both principles err towards not failing fine work.
//     Key `<file> :: setup :: <SDK export name>`, with its count. A setup entry
//     is never admitted by the vocabulary-born admission below.
//     Stated limits (each a value the gate cannot show, or a disguise): content
//     handed in through a parameter or prop (a host wrapper's call site is not
//     followed), an imported content value, a registry nested deeper than one
//     level or keyed at run time, a library call given an application function
//     with a lower-case name, a dynamic import or require of the SDK modules,
//     the SDK's own relative imports, spread attributes, a same-file alias of
//     an SDK component (`const Page = ConnectorSetupPage`), an escaped
//     character in the SDK module specifier, and a setup page drawn without the
//     SDK modules; names are resolved by text within the module (shadowing is
//     not followed). Next stage: `createElement(<SDK component>, …)` calls,
//     and the call sites of host wrappers.
//
// THE VOCABULARY is derived, never typed: lib/claimed-type-vocabulary.mjs reads
// the claims of the extension packages the two locks name from the
// materialized tree, and throws (exit 2) on an absent or under-populated tree.
//
// EXEMPT, each with its reason (also in scripts/audit/extension-coupling-gates.md):
//   - the generator-emitted files (PERMANENT_EXEMPT_FILES): generator output
//     from the manifests, byte-pinned by `generate-extension-manifest.mjs
//     --check`; an explicit list, so a hand-added file under src/lib/generated/
//     is still counted;
//   - tests, specs, `__tests__`, `__fixtures__`, `__mocks__` (the test
//     doubles), `test/` and `tests/`, stories and `.d.ts` declarations: the
//     surfaces that police the boundary or declare types only;
//   - documents (`.md`);
//   - class 1 only: the owner-ruled DATA_CONTRACT_ID_ALLOWLIST ids, reported
//     apart exactly as the instance-coupling ban reports them (the one place
//     owner rulings on such ids live — no second exception list).
//
// THE FLOOR (application-border-gate.baseline.json) only shrinks, with the
// mechanics of the sibling gates: a new key or a grown count fails; a key whose
// count fell is STALE and fails until `--write-baseline` ratchets it down;
// `--write-baseline` refuses to write a grown floor; APPLICATION_BORDER_BASE
// fails closed on a flag-like or unresolvable reference and refuses a committed
// floor that grew against the base (no constraint when the base holds no
// floor; a section the base floor does not hold yet is being introduced and
// is not constrained). ONE growth is admitted, by `--write-baseline` and by the base guard:
// a new class 1 key (and the class 3 ceiling its module then needs)
// whose file is BYTE-IDENTICAL at the base reference — the code did not
// change, only the vocabulary did (an extension newly claiming an id the
// application already spells). Every entry names its `owner`, the extension that will own the
// code; `--write-baseline` writes a new entry with owner UNASSIGNED and the
// check fails on any UNASSIGNED or empty owner.
//
// Usage:
//   node scripts/audit/application-border-gate.mjs                  # check (default)
//   node scripts/audit/application-border-gate.mjs --write-baseline # ratchet the floor down
//   APPLICATION_BORDER_BASE=<ref> node ...   # also fail if the committed floor GREW vs <ref>
// Exit 0 = clean, 1 = findings, 2 = scanner error.

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import tsDefault from "typescript";
import {
  PERMANENT_EXEMPT_FILES,
  DATA_CONTRACT_ID_ALLOWLIST,
} from "./lib/extension-reference-classification.mjs";
import {
  classifyIdentity,
  keyingKindOf,
  IDENTITY_CLASS,
  OBJECT_TYPE_ID_RE,
} from "./lib/artifact-presentation-identity.mjs";
import {
  ClaimedTypeVocabularyError,
  loadClaimedTypeVocabulary,
  namespaceOf,
} from "./lib/claimed-type-vocabulary.mjs";
const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");
const BASELINE_REL = "scripts/audit/application-border-gate.baseline.json";
const BASELINE_PATH = join(REPO_ROOT, BASELINE_REL);
const TAG = "[application-border-gate]";

export const SECTIONS = Object.freeze(["types", "ceilings", "setup"]);
export const UNASSIGNED_OWNER = "UNASSIGNED";
/** The sections the vocabulary-born admission can apply to. */
const VOCABULARY_SECTIONS = new Set(["types", "ceilings"]);
/** The SDK modules a connector draws its own setup page with (class 4). */
export const CONNECTOR_SETUP_PAGE_MODULES = Object.freeze([
  "@cinatra-ai/sdk-ui/connector-setup-page",
  "@cinatra-ai/sdk-ui/connector-setup-columns",
]);
/**
 * The props through which each class 4 SDK component renders caller content,
 * read from the SDK source: the page shell renders `children` in its content
 * region and `actions` in its header; the columns render `fields` and `aside`
 * (the status column). `childSyntax` says whether nested JSX children reach a
 * rendered prop (the columns omit `children` from their props). The page
 * shell's `title`, `label` and `description` are header text typed as
 * strings, and the columns' `loadingLabel` and `errorLabel` are state copy;
 * they are not read. An export of the SDK modules not listed here is read
 * through every listed prop and its nested children.
 */
const SETUP_CONTENT_PROPS = new Map([
  ["ConnectorSetupPage", { props: ["children", "actions"], childSyntax: true }],
  ["ConnectorSetupColumns", { props: ["fields", "aside"], childSyntax: false }],
]);
const ANY_SETUP_EXPORT = {
  props: [...new Set([...SETUP_CONTENT_PROPS.values()].flatMap((entry) => entry.props))],
  childSyntax: true,
};

const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_PATH_RE =
  /(?:\.(?:test|spec)\.[mc]?[tj]sx?$|(?:^|\/)(?:__tests__|__fixtures__|__mocks__|tests?)\/)/;
const STORY_RE = /\.stories\.[mc]?[tj]sx?$/;
const DECLARATION_RE = /\.d\.[mc]?ts$/;

/** Is `rel` exempt (generated, test, fixture, double, story, declaration, document)? */
export function isExemptFile(rel) {
  return (
    PERMANENT_EXEMPT_FILES.has(rel) ||
    TEST_PATH_RE.test(rel) ||
    STORY_RE.test(rel) ||
    DECLARATION_RE.test(rel) ||
    rel.endsWith(".md")
  );
}

/** Is `rel` application code in scope: `src/**` or `packages/<name>/src/**`, a code file? */
export function isInScope(rel) {
  if (!CODE_FILE_RE.test(rel)) return false;
  return rel.startsWith("src/") || /^packages\/[^/]+\/src\//.test(rel);
}

function scriptKindOf(rel) {
  if (/\.tsx$/.test(rel)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(rel)) return ts.ScriptKind.JSX;
  if (/\.[mc]?js$/.test(rel)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parse(rel, text) {
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, /*setParentNodes*/ true, scriptKindOf(rel));
}

function bindingNames(name, out) {
  if (ts.isIdentifier(name)) out.add(name.text);
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) if (!ts.isOmittedExpression(el)) bindingNames(el.name, out);
  }
}

/** Class 3 measure: the number of distinct top-level value names (functions, classes, variables). */
export function countTopLevelValueNames(text, rel) {
  const sf = parse(rel, text);
  const names = new Set();
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) names.add(st.name.text);
    else if (ts.isVariableStatement(st)) {
      for (const decl of st.declarationList.declarations) bindingNames(decl.name, names);
    }
  }
  return names.size;
}

/** Is `rel` byte-identical in the worktree and at `ref`? */
export function fileUnchangedAtRef(repoRoot, ref, rel) {
  let atRef;
  try {
    atRef = execFileSync("git", ["show", `${ref}:${rel}`], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return false;
  }
  const path = join(repoRoot, rel);
  if (!existsSync(path)) return false;
  return Buffer.compare(atRef, readFileSync(path)) === 0;
}

/** Is `value` a class 1 id: a claimed id, or the id shape under a claimed namespace? */
export function isVocabularyId(value, vocabulary) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (vocabulary.ids.has(value)) return true;
  return OBJECT_TYPE_ID_RE.test(value) && vocabulary.namespaces.has(namespaceOf(value));
}

/** Class 1 literals in one module, as Map<id, count>; allowlisted ids go to `allowlistHits`. */
export function typeIdLiterals(rel, text, vocabulary, { allowlist = DATA_CONTRACT_ID_ALLOWLIST, allowlistHits } = {}) {
  const found = new Map();
  if (!text.includes(":")) return found;
  const sf = parse(rel, text);
  const visit = (node) => {
    if (ts.isStringLiteralLike(node)) {
      const value = node.text;
      if (isVocabularyId(value, vocabulary)) {
        const leftToG1 =
          classifyIdentity(value, rel) === IDENTITY_CLASS.OBJECT_TYPE && keyingKindOf(node, ts) !== null;
        if (!leftToG1) {
          if (allowlist.has(value)) {
            if (allowlistHits) allowlistHits.set(value, (allowlistHits.get(value) ?? 0) + 1);
          } else {
            found.set(value, (found.get(value) ?? 0) + 1);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function unwrapExpression(node) {
  while (
    node &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isTypeAssertionExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}

/** Every binding a module declares by name: imports, function and class declarations, variables. */
function moduleBindings(sf) {
  const bindings = new Map();
  const add = (name, entry) => {
    if (!bindings.has(name)) bindings.set(name, []);
    bindings.get(name).push(entry);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.importClause && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (clause.name) add(clause.name.text, { kind: "import", specifier, exported: "default", typeOnly: clause.isTypeOnly });
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        add(named.name.text, { kind: "namespace", specifier, typeOnly: clause.isTypeOnly });
      } else if (named) {
        for (const el of named.elements) {
          add(el.name.text, {
            kind: "import",
            specifier,
            exported: (el.propertyName ?? el.name).text,
            typeOnly: clause.isTypeOnly || el.isTypeOnly,
          });
        }
      }
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) {
      add(node.name.text, { kind: "declared", node });
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      add(node.name.text, { kind: "variable", initializer: node.initializer });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return bindings;
}

function isImportBinding(entry) {
  return entry.kind === "import" || entry.kind === "namespace";
}

/** The leftmost identifier of `a.b.c` or `a["b"]`, or null. */
function rootIdentifier(node) {
  let current = unwrapExpression(node);
  while (current && (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))) {
    current = unwrapExpression(current.expression);
  }
  return current && ts.isIdentifier(current) ? current : null;
}

/** The package name of a bare module specifier (`@scope/name/...` or `name/...`). */
function packageNameOf(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * Is a module specifier application code? The `@/` alias, a relative path, or
 * a package of the workspace (`packages/<dir>/package.json` names it).
 * Libraries outside the workspace are not.
 */
export function isApplicationSpecifier(specifier, workspacePackages) {
  if (specifier.startsWith("@/") || specifier.startsWith(".")) return true;
  return workspacePackages.has(packageNameOf(specifier));
}

/** The names the workspace packages declare. */
export function workspacePackageNames(repoRoot) {
  const names = new Set();
  let dirs = [];
  try {
    dirs = readdirSync(join(repoRoot, "packages"));
  } catch {
    return names;
  }
  for (const dir of dirs) {
    const manifest = join(repoRoot, "packages", dir, "package.json");
    if (!existsSync(manifest)) continue;
    try {
      const name = JSON.parse(readFileSync(manifest, "utf8")).name;
      if (typeof name === "string" && name) names.add(name);
    } catch {
      // an unreadable manifest names no package
    }
  }
  return names;
}

function isFunctionLike(node) {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node);
}

/** The property `name` of an object literal, as its value expression, or null. */
function objectLiteralMember(objectLiteral, name) {
  for (const prop of objectLiteral.properties) {
    if (ts.isPropertyAssignment(prop) && prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.name.text === name) {
      return prop.initializer;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === name) return prop.name;
  }
  return null;
}

/**
 * THE COMPONENT PRINCIPLE. A component is the APPLICATION'S when the gate can
 * show that its code is application code: it resolves (through same-module
 * constants, object-literal registries and member access) to a binding
 * imported from application code (isApplicationSpecifier), a function or
 * class declared in the module, or a function or class written in place; or
 * it is the result of a call whose callee resolves so (an application
 * factory), or of a call given such a component (a capitalized name) or a
 * loader function whose body imports an application module by a literal
 * specifier (`lazy(() => import("@/…"))`). Anything else is NOT the
 * application's: a parameter, an awaited value, a member of a value that is no
 * import, a call of a library given a loader of any other form — which is how
 * a connector's own page reaches the route at run time.
 */
function componentIsApplication(node, ctx, seen) {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (isFunctionLike(expr)) return true;
  if (ts.isIdentifier(expr)) {
    const entries = ctx.bindings.get(expr.text);
    if (!entries || seen.has(`c:${expr.text}`)) return false;
    seen.add(`c:${expr.text}`);
    return entries.some((entry) => {
      if (isImportBinding(entry)) return !entry.typeOnly && isApplicationSpecifier(entry.specifier, ctx.workspacePackages);
      if (entry.kind === "declared") return true;
      return entry.initializer ? componentIsApplication(entry.initializer, ctx, seen) : false;
    });
  }
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
    const root = rootIdentifier(expr);
    const isAppImport = (entry) =>
      isImportBinding(entry) && !entry.typeOnly && isApplicationSpecifier(entry.specifier, ctx.workspacePackages);
    if (root && (ctx.bindings.get(root.text) ?? []).some(isAppImport)) return true;
    const key = ts.isPropertyAccessExpression(expr)
      ? expr.name.text
      : ts.isStringLiteralLike(expr.argumentExpression)
        ? expr.argumentExpression.text
        : null;
    if (key === null) return false;
    const base = unwrapExpression(expr.expression);
    const registries = [];
    if (base && ts.isObjectLiteralExpression(base)) registries.push(base);
    if (base && ts.isIdentifier(base)) {
      for (const entry of ctx.bindings.get(base.text) ?? []) {
        const init = entry.kind === "variable" ? unwrapExpression(entry.initializer) : null;
        if (init && ts.isObjectLiteralExpression(init)) registries.push(init);
      }
    }
    return registries.some((registry) => {
      const member = objectLiteralMember(registry, key);
      return member ? componentIsApplication(member, ctx, seen) : false;
    });
  }
  if (ts.isCallExpression(expr)) {
    if (calleeIsApplication(expr.expression, ctx, seen)) return true;
    return expr.arguments.some((arg) => argumentGivesApplicationComponent(arg, ctx, seen));
  }
  return false;
}

/** Does a callee resolve to application code (an application factory or helper)? */
function calleeIsApplication(callee, ctx, seen) {
  const expr = unwrapExpression(callee);
  if (!expr) return false;
  if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
    return componentIsApplication(expr, ctx, seen);
  }
  return false;
}

function lastName(node) {
  const expr = unwrapExpression(node);
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return "";
}

function argumentGivesApplicationComponent(arg, ctx, seen) {
  const expr = unwrapExpression(arg);
  if (!expr) return false;
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return importsApplicationModule(expr.body, ctx);
  const name = lastName(expr);
  const first = name.charAt(0);
  if (!first || first !== first.toUpperCase() || first === first.toLowerCase()) return false;
  return componentIsApplication(expr, ctx, seen);
}

/** Does a function body import an application module by a literal specifier? */
function importsApplicationModule(body, ctx) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = node.arguments[0] ? unwrapExpression(node.arguments[0]) : null;
      if (spec && ts.isStringLiteralLike(spec) && isApplicationSpecifier(spec.text, ctx.workspacePackages)) found = true;
    }
    ts.forEachChild(node, visit);
  };
  if (body) visit(body);
  return found;
}

/** Is a JSX tag drawn by the application? An intrinsic element is markup the module writes itself. */
function tagIsApplication(tag, ctx, seen) {
  if (ts.isIdentifier(tag)) {
    const first = tag.text.charAt(0);
    if (first !== first.toUpperCase() || tag.text.includes("-")) return true;
  }
  return componentIsApplication(tag, ctx, seen);
}

/**
 * THE CONTENT PRINCIPLE. A value is APPLICATION CONTENT only when the gate can
 * show it: a JSX element whose tag is an intrinsic element or an application
 * component (the component principle above), an element or fragment holding such content as a child, a
 * non-blank string or a number, a call whose callee resolves to application
 * code (the module computes the content with its own code), or an array,
 * conditional or logical expression, or a same-module constant, that holds
 * such a value. Everything else is NOT a finding: `null`, `undefined`,
 * booleans of any form (`!ready`), blank strings, parameters and props,
 * imported values, and elements of components loaded at run time. This errs
 * towards not failing fine work.
 */
export function drawsSetupContent(node, ctx, seen = new Set()) {
  if (!node) return false;
  if (ts.isJsxText(node)) return !node.containsOnlyTriviaWhiteSpaces;
  if (ts.isJsxExpression(node)) return node.expression ? drawsSetupContent(node.expression, ctx, seen) : false;
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text.trim() !== "";
  if (ts.isTemplateExpression(expr)) return true;
  if (ts.isNumericLiteral(expr)) return true;
  if (ts.isJsxElement(expr)) {
    return tagIsApplication(expr.openingElement.tagName, ctx, seen) || expr.children.some((c) => drawsSetupContent(c, ctx, seen));
  }
  if (ts.isJsxSelfClosingElement(expr)) return tagIsApplication(expr.tagName, ctx, seen);
  if (ts.isJsxFragment(expr)) return expr.children.some((c) => drawsSetupContent(c, ctx, seen));
  if (ts.isConditionalExpression(expr)) {
    return drawsSetupContent(expr.whenTrue, ctx, seen) || drawsSetupContent(expr.whenFalse, ctx, seen);
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return drawsSetupContent(expr.right, ctx, seen);
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      return drawsSetupContent(expr.left, ctx, seen) || drawsSetupContent(expr.right, ctx, seen);
    }
    return false;
  }
  if (ts.isArrayLiteralExpression(expr)) return expr.elements.some((el) => drawsSetupContent(el, ctx, seen));
  if (ts.isCallExpression(expr)) return calleeIsApplication(expr.expression, ctx, new Set());
  if (ts.isIdentifier(expr)) {
    const entries = ctx.bindings.get(expr.text);
    if (!entries || seen.has(`v:${expr.text}`)) return false;
    seen.add(`v:${expr.text}`);
    return entries.some((entry) => entry.kind === "variable" && Boolean(entry.initializer) && drawsSetupContent(entry.initializer, ctx, seen));
  }
  return false;
}

/** The SDK export a JSX tag names when it is bound by a static import from a class 4 module, or null. */
function setupModuleExportOf(tag, bindings) {
  if (ts.isIdentifier(tag)) {
    const entry = (bindings.get(tag.text) ?? []).find(
      (e) => e.kind === "import" && !e.typeOnly && CONNECTOR_SETUP_PAGE_MODULES.includes(e.specifier),
    );
    return entry ? entry.exported : null;
  }
  if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression)) {
    const ns = (bindings.get(tag.expression.text) ?? []).find(
      (e) => e.kind === "namespace" && !e.typeOnly && CONNECTOR_SETUP_PAGE_MODULES.includes(e.specifier),
    );
    return ns ? tag.name.text : null;
  }
  return null;
}

/** Class 4 elements in one module that the application gives setup content, as Map<SDK export, count>. */
export function setupPageMounts(rel, text, { workspacePackages = new Set() } = {}) {
  const found = new Map();
  if (!CONNECTOR_SETUP_PAGE_MODULES.some((specifier) => text.includes(specifier))) return found;
  const sf = parse(rel, text);
  const bindings = moduleBindings(sf);
  const ctx = { bindings, workspacePackages };
  const visit = (node) => {
    let opening = null;
    let children = [];
    if (ts.isJsxElement(node)) {
      opening = node.openingElement;
      children = node.children;
    } else if (ts.isJsxSelfClosingElement(node)) {
      opening = node;
    }
    if (opening) {
      const exported = setupModuleExportOf(opening.tagName, bindings);
      if (exported) {
        const reads = SETUP_CONTENT_PROPS.get(exported) ?? ANY_SETUP_EXPORT;
        const fromAttribute = opening.attributes.properties.some(
          (p) =>
            ts.isJsxAttribute(p) &&
            ts.isIdentifier(p.name) &&
            reads.props.includes(p.name.text) &&
            Boolean(p.initializer) &&
            drawsSetupContent(p.initializer, ctx),
        );
        const fromChildren = reads.childSyntax && children.some((child) => drawsSetupContent(child, ctx));
        if (fromAttribute || fromChildren) {
          found.set(exported, (found.get(exported) ?? 0) + 1);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function walk(dir, acc) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry === "node_modules" || entry === ".next" || entry === "dist") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

/** Candidate files under the scan roots: git's view when `repoRoot` is a checkout, else the file system. */
export function listScanFiles(repoRoot = REPO_ROOT) {
  if (existsSync(join(repoRoot, ".git"))) {
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src/", "packages/"],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    return out.split("\0").filter(Boolean);
  }
  const files = [];
  for (const top of ["src", "packages"]) {
    for (const abs of walk(join(repoRoot, top), [])) files.push(relative(repoRoot, abs).split("\\").join("/"));
  }
  return files;
}

/**
 * Scan the application for classes 1, 3 and 4. Returns
 * { types: {key: count}, ceilings: {file: count}, setup: {key: count}, vocabulary }.
 * Options (injectable for tests): `files` (repo-relative), `vocabulary`
 * (default: derived from `repoRoot`'s materialized tree — throws
 * ClaimedTypeVocabularyError when absent), `allowlist`, `allowlistHits`.
 */
export function scanApplicationBorder(repoRoot = REPO_ROOT, options = {}) {
  const vocabulary = options.vocabulary ?? loadClaimedTypeVocabulary(repoRoot);
  const files = options.files ?? listScanFiles(repoRoot);
  const allowlist = options.allowlist ?? DATA_CONTRACT_ID_ALLOWLIST;
  const allowlistHits = options.allowlistHits;
  const types = {};
  const ceilings = {};
  const setup = {};
  const workspacePackages = options.workspacePackages ?? workspacePackageNames(repoRoot);
  for (const rel of [...files].sort()) {
    if (!isInScope(rel) || isExemptFile(rel)) continue;
    // Scan the worktree truth: a file deleted but still in the index is gone.
    if (!existsSync(join(repoRoot, rel))) continue;
    let onFloor = false;
    const text = readFileSync(join(repoRoot, rel), "utf8");
    for (const [id, n] of typeIdLiterals(rel, text, vocabulary, { allowlist, allowlistHits })) {
      types[`${rel} :: type :: ${id}`] = n;
      onFloor = true;
    }
    if (onFloor) ceilings[rel] = countTopLevelValueNames(text, rel);
    for (const [name, n] of setupPageMounts(rel, text, { workspacePackages })) setup[`${rel} :: setup :: ${name}`] = n;
  }
  return { types, ceilings, setup, vocabulary };
}

/** Keys whose CURRENT count exceeds the baseline count, or are entirely new. */
export function diffGrown(baseline, current) {
  const grown = [];
  for (const [k, c] of Object.entries(current)) {
    const base = baseline[k] ?? 0;
    if (c > base) grown.push(`${k} (${base} -> ${c})`);
  }
  return grown.sort();
}

/** Baseline keys whose CURRENT count fell below the baseline count (stale floor). */
export function diffShrunk(baseline, current) {
  const shrunk = [];
  for (const [k, c] of Object.entries(baseline)) {
    const cur = current[k] ?? 0;
    if (cur < c) shrunk.push(`${k} (${c} -> ${cur})`);
  }
  return shrunk.sort();
}

/** A section of a floor document as {key: count}. */
export function sectionCounts(doc, section) {
  return Object.fromEntries(Object.entries(doc?.[section] ?? {}).map(([k, v]) => [k, Number(v?.count ?? 0)]));
}

/** Does a floor document hold `section` (as an object)? */
export function holdsSection(doc, section) {
  const value = doc?.[section];
  return typeof value === "object" && value !== null;
}

/** The file a floor key names. */
export function fileOfKey(key) {
  return key.split(" :: ")[0];
}

/**
 * Every entry whose count is not a non-negative integer. A count such as
 * "invalid" reads as NaN, and NaN compares false both ways, so it would hide
 * growth and staleness alike; such a floor fails instead.
 */
export function countProblems(doc) {
  const problems = [];
  for (const section of SECTIONS) {
    for (const [key, entry] of Object.entries(doc?.[section] ?? {})) {
      const c = entry?.count;
      if (!Number.isInteger(c) || c < 0) problems.push(`${section}: ${key} has an invalid count (${JSON.stringify(c ?? null)})`);
    }
  }
  return problems.sort();
}

/**
 * The vocabulary-born admission (classes 1 and 3 only): a NEW `types` key (absent from
 * `previousDoc`), or the NEW ceiling its module then needs, whose file is
 * byte-identical at the base. A key already on the previous floor is never
 * admitted to grow.
 */
function admittedGrowth(section, key, previousDoc, isUnchangedAtBase) {
  if (!VOCABULARY_SECTIONS.has(section)) return false;
  if (Object.prototype.hasOwnProperty.call(previousDoc?.[section] ?? {}, key)) return false;
  return isUnchangedAtBase(fileOfKey(key));
}

/** Every entry whose owner is empty or UNASSIGNED. */
export function ownerProblems(doc) {
  const problems = [];
  for (const section of SECTIONS) {
    for (const [key, entry] of Object.entries(doc?.[section] ?? {})) {
      const owner = typeof entry?.owner === "string" ? entry.owner.trim() : "";
      if (!owner || owner === UNASSIGNED_OWNER) problems.push(`${section}: ${key} has no owner (${JSON.stringify(entry?.owner ?? null)})`);
    }
  }
  return problems.sort();
}

/**
 * Growth of `committed` against `base`, section by section, minus the one
 * admitted growth: a NEW `types` key, or the new ceiling its module then needs,
 * whose file is byte-identical at the base (`isUnchangedAtBase(file)`) — the
 * vocabulary moved, the code did not. An invalid count on either side fails.
 */
export function baseGrowth(baseDoc, committedDoc, { isUnchangedAtBase }) {
  const grown = [
    ...countProblems(baseDoc).map((p) => `base floor: ${p}`),
    ...countProblems(committedDoc).map((p) => `committed floor: ${p}`),
  ];
  for (const section of SECTIONS) {
    // A section the base floor does not hold yet is introduced by this change: no constraint.
    if (!holdsSection(baseDoc, section)) continue;
    for (const entry of diffGrown(sectionCounts(baseDoc, section), sectionCounts(committedDoc, section))) {
      const key = entry.replace(/ \(\d+ -> \d+\)$/, "");
      if (!admittedGrowth(section, key, baseDoc, isUnchangedAtBase)) grown.push(`${section}: ${entry}`);
    }
  }
  return grown.sort();
}

/** Why a base reference cannot be used (flag-like, unresolvable), or null. */
export function baseRefProblem(ref, repoRoot, variable) {
  if (ref.startsWith("-")) return `${variable}="${ref}" is flag-like.`;
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return null;
  } catch {
    return `${variable}="${ref}" did not resolve (shallow checkout / misconfig?). Failing closed — fetch the base ref (fetch-depth: 0).`;
  }
}

/**
 * The floor document `--write-baseline` writes. Refuses (throws) a floor that
 * grew against `committedDoc`, except the vocabulary-born admission. Existing
 * owners are kept; a new entry is written with owner UNASSIGNED.
 */
export function writeBaselineDoc(committedDoc, live, { isUnchangedAtBase }) {
  if (committedDoc) {
    const invalid = countProblems(committedDoc);
    if (invalid.length) {
      throw new Error(`refusing to write over a floor with invalid counts:\n${invalid.map((p) => `  ! ${p}`).join("\n")}`);
    }
    const grown = [];
    for (const section of SECTIONS) {
      if (!holdsSection(committedDoc, section)) continue;
      for (const entry of diffGrown(sectionCounts(committedDoc, section), live[section] ?? {})) {
        const key = entry.replace(/ \(\d+ -> \d+\)$/, "");
        if (admittedGrowth(section, key, committedDoc, isUnchangedAtBase)) continue;
        grown.push(`${section}: ${entry}`);
      }
    }
    if (grown.length) {
      const err = new Error(
        `refusing to write a GROWN floor (shrink-only; move the code into the extension that owns it instead; a new ` +
          `class 1 key born of a vocabulary change is admitted only with APPLICATION_BORDER_BASE set to the base branch):\n` +
          grown.map((g) => `  + ${g}`).join("\n"),
      );
      err.grown = grown;
      throw err;
    }
  }
  const doc = {
    note:
      "Application border floor (cinatra#3821): application code (src/ and packages/*/src) written for one artifact type, " +
      "agent or connector. types = a claimed object type id spelled in application code (class 1); " +
      "ceilings = the top-level value declarations of each listed module (class 3); " +
      "setup = an SDK setup-page element the application gives setup content (class 4, cinatra#3968). Each entry " +
      "names its owner, the extension that will own the code. SHRINK-ONLY: regenerate with " +
      "`node scripts/audit/application-border-gate.mjs --write-baseline` (it refuses growth). See " +
      "scripts/audit/extension-coupling-gates.md.",
  };
  for (const section of SECTIONS) {
    const out = {};
    const counts = live[section] ?? {};
    for (const key of Object.keys(counts).sort()) {
      const owner = committedDoc?.[section]?.[key]?.owner;
      out[key] = { count: counts[key], owner: typeof owner === "string" && owner ? owner : UNASSIGNED_OWNER };
    }
    doc[section] = out;
  }
  return doc;
}

function summarize(live, allowlistHits) {
  const files = (o) => new Set(Object.keys(o).map(fileOfKey)).size;
  const allowlisted = [...allowlistHits.values()].reduce((a, b) => a + b, 0);
  return (
    `class 1: ${Object.keys(live.types).length} type-id entr(ies) in ${files(live.types)} file(s) ` +
    `[data-contract allowlisted (reported apart, not counted): ${allowlisted}]; ` +
    `class 3: ${Object.keys(live.ceilings).length} ceiling(s); ` +
    `class 4: ${Object.keys(live.setup).length} setup-page entr(ies); ` +
    `vocabulary: ${live.vocabulary.ids.size} claimed id(s) under ${live.vocabulary.namespaces.size} namespace(s) ` +
    `from ${live.vocabulary.extensionCount} extension package(s)`
  );
}

function main() {
  const args = process.argv.slice(2);
  const baseRef = process.env.APPLICATION_BORDER_BASE;
  if (baseRef) {
    const problem = baseRefProblem(baseRef, REPO_ROOT, "APPLICATION_BORDER_BASE");
    if (problem) {
      console.error(`${TAG} FAIL — ${problem}`);
      process.exit(1);
    }
  }
  const allowlistHits = new Map();
  let live;
  try {
    live = scanApplicationBorder(REPO_ROOT, { allowlistHits });
  } catch (err) {
    const why = err instanceof ClaimedTypeVocabularyError ? err.message : err?.stack ?? String(err);
    console.error(`${TAG} scanner error: ${why}`);
    process.exit(2);
  }
  const committed = existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, "utf8")) : null;
  // Byte identity is read at the base reference only: without APPLICATION_BORDER_BASE
  // nothing is admitted (a file committed with a new literal is identical at HEAD).
  const isUnchangedAtBase = baseRef ? (rel) => fileUnchangedAtRef(REPO_ROOT, baseRef, rel) : () => false;

  if (args.includes("--write-baseline")) {
    let doc;
    try {
      doc = writeBaselineDoc(committed, live, { isUnchangedAtBase });
    } catch (err) {
      console.error(`${TAG} FAIL — ${err.message}`);
      process.exit(1);
    }
    writeFileSync(BASELINE_PATH, JSON.stringify(doc, null, 2) + "\n");
    const unassigned = ownerProblems(doc).length;
    console.log(`${TAG} floor written — ${summarize(live, allowlistHits)}; ${unassigned} entr(ies) without an owner.`);
    return;
  }

  if (!committed) {
    console.error(`${TAG} FAIL — no floor at ${BASELINE_REL}. Run with --write-baseline first.`);
    process.exit(1);
  }
  const invalidCounts = countProblems(committed);
  if (invalidCounts.length) {
    console.error(`${TAG} FAIL — ${invalidCounts.length} floor entr(ies) carry an invalid count (a non-negative integer is required):`);
    invalidCounts.forEach((e) => console.error(`  ! ${e}`));
    process.exit(1);
  }

  if (baseRef) {
    let baseText = null;
    try {
      baseText = execFileSync("git", ["show", `${baseRef}:${BASELINE_REL}`], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch {
      baseText = null; // the reference resolves but holds no floor: the introducing change, no constraint
    }
    if (baseText) {
      const grew = baseGrowth(JSON.parse(baseText), committed, { isUnchangedAtBase });
      if (grew.length) {
        console.error(`${TAG} FAIL — the committed floor GREW vs ${baseRef} (shrink-only; no regenerate can raise it):`);
        grew.forEach((g) => console.error(`  + ${g}`));
        process.exit(1);
      }
    }
  }

  let failed = false;
  for (const section of SECTIONS) {
    const grown = diffGrown(sectionCounts(committed, section), live[section]);
    if (grown.length) {
      failed = true;
      console.error(`${TAG} FAIL — ${grown.length} NEW ${section} finding(s) in application code:`);
      grown.forEach((e) => console.error(`  + ${e}`));
    }
  }
  if (failed) {
    console.error(
      "\nThe application offers the same roads to every extension and gains no function for one artifact type, one\n" +
        "agent or one connector (cinatra#3821). Write the code in the extension that owns it: the agent extension\n" +
        "creates an artifact and its content, a connector gives tools, an artifact extension declares and draws its\n" +
        "type; a connector draws its own setup page and the application supplies only Sharing (cinatra#3968).\n" +
        "The committed floor cannot grow. See scripts/audit/extension-coupling-gates.md.",
    );
    process.exit(1);
  }
  for (const section of SECTIONS) {
    const stale = diffShrunk(sectionCounts(committed, section), live[section]);
    if (stale.length) {
      failed = true;
      console.error(
        `${TAG} FAIL — ${stale.length} STALE ${section} floor entr(ies) (the floor shrank — ratchet it down so the ` +
          `headroom cannot be re-spent): node scripts/audit/application-border-gate.mjs --write-baseline`,
      );
      stale.forEach((e) => console.error(`  - ${e}`));
    }
  }
  const owners = ownerProblems(committed);
  if (owners.length) {
    failed = true;
    console.error(`${TAG} FAIL — ${owners.length} floor entr(ies) name no owner (the extension that will own the code):`);
    owners.forEach((e) => console.error(`  - ${e}`));
  }
  if (failed) process.exit(1);

  console.log(`${TAG} OK — ${summarize(live, allowlistHits)}; 0 new, 0 stale (shrink-only floor — cinatra#3821; see scripts/audit/extension-coupling-gates.md).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
