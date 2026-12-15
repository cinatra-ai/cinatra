#!/usr/bin/env node
// Application border gate — classes 3 and 4 (cinatra#3821, cinatra#3968; class 1 moved to one place,
// cinatra#4531).
//
// THE RULE. The application offers the same roads to every extension. What an
// artifact holds is the work of the agent extension whose flow creates it; a
// connector gives an agent its connection and tools; an artifact extension
// declares the type and draws it from its content. The application gains no
// function for one artifact type, one agent or one connector.
//
// WHAT THIS GATE REFUSES, over application code (`src/` and every
// `packages/*/src`; .ts .tsx .mts .cts .js .jsx .mjs .cjs):
//   CLASS 1 (`types`) was a stored list of the object type ids an extension
//     claims, spelled in application code. It was removed (cinatra#4531): the
//     same crossings are recorded ONCE, by the rule `pack-type-id-in-core` of
//     the core/extension border gate (scripts/ci/core-extension-border-gate.mjs),
//     which reads the type ids under the lock-derived namespaces and the ids
//     and the namespaces the pinned extensions declare. A type id held in core
//     is reported by that gate only.
//   CLASS 2 (`names`) was a module whose path carried a word of a hand-kept
//     word list. It was removed (cinatra#5060): an extension may have any
//     name, so a list of words cannot be the border. The domain modules that
//     list found are tracked by their clean-up issues (cinatra#4513 to
//     cinatra#4530), not by a check.
//   CLASS 3 (`ceilings`) — every module the core/extension border ledger
//     (scripts/ci/core-extension-border-baseline.json) records under
//     `pack-type-id-in-core` carries a CEILING: its count of top-level value
//     declarations (the names of top-level functions, classes and variables,
//     exported or not). The set of ceilings is DERIVED, not listed: every file
//     that ledger records under that rule which is application code in scope,
//     not exempt and present. The floor must hold exactly the keys of that set,
//     whatever their counts (a module that measures 0 needs its key too): a
//     measured module without a ceiling key (a deleted ceiling, a renamed or
//     new module) is MISSING and refused, as is a count above the ceiling; a
//     count below it is a stale entry, and so is a ceiling key whose module the
//     core ledger no longer records (the module left the border debt) or that
//     is gone. So a ceiling leaves the floor only when its reason is gone. A
//     fix inside an existing declaration adds no name, so a listed module stays
//     maintainable while its surface cannot widen. The gate reads the core
//     ledger, never scans for type ids itself, so it needs no extension tree.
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
//     The value of such a prop is a finding exactly when it, directly or
//     through a same-module constant, a parenthesis, a cast (`as`,
//     `satisfies`, `!`; a `<T>` cast is read through too, but it is TypeScript
//     syntax a file holding JSX cannot use), a conditional, a logical (`&&`,
//     `||`, `??`) or comma expression (its right operand), an array literal
//     and its spread elements, a fragment, an element's children, or a DIRECT
//     CALL of a function of the module (stage 2: a function declaration or a
//     `const` arrow function; what it returns, its expression body or the
//     `return` statements that belong to it, as the compiler's
//     forEachReturnStatement visits them, never a nested function's; the
//     schema-config form's `renderGroup(...)`), CONTAINS A JSX ELEMENT whose tag is (i) a lower-case HTML tag, (ii) a component
//     imported from application code (the `@/` alias, a relative path, a
//     workspace package) or declared in the module, also through a one-level
//     object-literal registry (member access; a member may be a value, a
//     function or a method), or (iii) a component made by a call given a
//     loader with a literal application import path (`lazy(() =>
//     import("@/…"))`; the loader inline or reached through same-module
//     constants or a function declaration); a component reached through a
//     conditional, logical or comma expression is read in the same way.
//     Names are resolved by the TypeScript compiler over the one file
//     (moduleBindings), so every shadowing form of the language binds as
//     JavaScript binds it: a name is followed only when it has exactly one
//     value declaration that is an import, a function or class declaration,
//     or a `const` with an initializer; a `let` or `var` binding, a
//     destructured name, a parameter, a catch variable and a global are values
//     the gate cannot tell, and give no finding, with ONE exception below.
//     Cycle bookkeeping only stops a cycle: a binding read as a bare value is
//     still judged as a JSX tag.
//     A WRAPPER COMPONENT OF THE MODULE (stage 3, cinatra#6004), the one form
//     read: a name in any of the positions above that is bound by a property
//     of the destructured props pattern that is the FIRST parameter of a
//     component (`{ status }`, renamed `{ status: s }`, quoted
//     `{ "status": s }`, or a computed key that is a string literal or a
//     template without substitution, `{ ["status"]: s }`; each bound name is
//     followed, also when the same prop is bound twice; a default on the
//     property does not stop the reading of the uses, and the default itself
//     is next stage; a leading TypeScript `this` parameter is skipped), and
//     that the function never WRITES again (no assignment, compound or
//     logical assignment, `++`, `--`, destructuring assignment or `for…in`/
//     `for…of` head targets it anywhere in the function, nested closures
//     included; told by the compiler's symbol, so a shadowing inner parameter
//     or `catch` variable of the same name is neither a use nor a write), is
//     read at every JSX USE of that component in the module whose tag is an
//     identifier bound to the component (a function declaration, also inside
//     its own body; a `const` whose initializer is the arrow function or
//     function expression, through parentheses and casts; and the inner name
//     of a named function expression, so `const Outer = function Inner() {}`
//     is used through both names): the LAST attribute of that prop name (as
//     JavaScript builds the props; a boolean attribute has no value and a
//     string is no element, so neither is a finding), and for `children`
//     also the nested children, each judged by the content reading above. A
//     numeric key (`{ 0: s }`) names no prop, because a JSX attribute name is
//     never numeric, so it gives no finding; its sibling properties are read.
//     A value there that
//     is itself such a prop of the component around the use is followed the
//     same way (a chain of components in the module; a component that uses
//     itself is read once, the cycle guard ends it). Each such JSX use whose
//     value contains an application element is ONE CROSSING.
//     Stage 4 (cinatra#6004) also reads `p.status` and `p["status"]` of a
//     plain first parameter the function never writes again, and a component
//     reached through a `const` alias or wrapped in a call that is given it
//     (`memo(Shell)`, `forwardRef(...)`).
//     ACROSS MODULES (stage 4): the same forwarded prop is read at every JSX
//     use of the component in another application module that names it by a
//     STATIC import (named, aliased, default or through a namespace import),
//     also through modules that export it again (`export { X } from`,
//     `export * from`, an import exported again) and through a chain of
//     components across modules. A specifier is resolved as the `@/` alias, a
//     path alias of tsconfig.json, a relative path, or a workspace package by
//     its `exports` (else its `main` or a path in it): every target a condition
//     or an array of `exports` can give at run time, at any depth, also by a
//     `*` pattern, and never a type declaration (`types`). The value is judged
//     in the module of the use.
//     WITHOUT THE SDK'S PAGE COMPONENTS (stage 4), two readings, neither over
//     the SDK package itself: (a) a JSX element, not bound to an SDK setup
//     module, that carries one of the setup page's surface ids
//     (SETUP_SURFACE_IDS) as `data-conformance-id`: a string, through a
//     conditional, a logical expression or a same-module constant; (b) a
//     module that draws from a connector's declared settings schema: a
//     function that holds an application element and either takes the schema
//     (its first parameter, or the `const` that holds it, is typed with a
//     field export of SETTINGS_SCHEMA_MODULE, directly or through a type of
//     the module) or calls `parseSchemaConfig` and reads `surface`, in its body
//     or in a constant of the module it uses (the call also in a function of
//     the module it uses). The exports of that module are told through a
//     named, namespace, dynamic (`await import("…")`) or type import, an alias,
//     a member, a destructured name and modules that export them again. A page
//     that does neither must name the one connector it is for, which the
//     core/extension border gate refuses.
//     Every JavaScript file is read with JSX, as Next's build reads it.
//     Nothing else is a finding.
//     Key `<file> :: setup :: <name>`, with its count. For an SDK export: one
//     for each element given application content in place, plus one for each
//     JSX use in THIS file of a wrapper component that gives it application
//     content (a second ordinary use raises the count; the file of the use
//     holds the crossing, not the file of the SDK element). For a surface id:
//     one for each element. For SETTINGS_SCHEMA_KEY: 1 for the module, so a
//     new field in a recorded module is no growth.
//     Sharing has no exemption by name: it passes beside the SDK element or in
//     a tab panel of its own, and its surface ids are not read. Sharing (or
//     the breadcrumb publisher) given INTO the page shell through an
//     application component is part of an application-drawn setup page and is
//     reported with it.
//     NEXT STAGE (not read): every DEFAULT (a property's default
//     `{ status = … }` and a whole-parameter default); a DIRECT CALL of the
//     component and an object-literal argument and its members; a positional
//     parameter; a binding the function assigns again; props destructured in
//     the function's body; a value written as `undefined`;
//     any other value that is not a JSX element (strings, numbers, calls of
//     imported functions such as a factory, imported values, string
//     concatenation); an awaited call; `createElement` calls; a component
//     loaded by a dynamic import (`lazy`, `next/dynamic`); a schema reached
//     through another module's result (`chooseConnectorUiRender`).
//     STATED LIMITS: of the wrapper component, a name bound inside a nested
//     pattern (`{ a: { status } }`), a rest element (`{ ...rest }`), a
//     computed key that is not a string literal or a template without
//     substitution (`{ [k]: s }`), a class component, `export * as ns`, a
//     namespaced tag, and spread attributes at its use are not read. A
//     binding the function writes again is not read in either direction: a
//     wrapper that sets it to `null` gives no finding, and one that sets it to
//     application content is not found (next stage). A function declaration
//     the module assigns again (`Shell = Other`) is not followed.
//     Of a call, only a direct call of a function declaration
//     or a `const` arrow function of the module is read: a `const` function
//     expression, a function reached through an alias or held in a property
//     or a parameter, and an array method (`.map`, `.flatMap`, `[].concat`)
//     are not; a call that leads back into a function already on the call
//     path (recursion) gives no finding from that edge (a call inside a
//     returned value is not read: the reading is one level deep); an alias of an SDK
//     component (`const Page = ConnectorSetupPage`), spread attributes, a dynamic import or require of
//     the SDK modules, a `let` or
//     `var` binding (not followed, see above), a registry reached through an
//     alias (a registry base must be a `const` initialized directly to an
//     object literal), and an SDK module path spelled with an escaped character
//     (the module text is searched for the plain path before it is parsed).
//
// EXEMPT, each with its reason (also in scripts/audit/extension-coupling-gates.md):
//   - the generator-emitted files (PERMANENT_EXEMPT_FILES): generator output
//     from the manifests, byte-pinned by `generate-extension-manifest.mjs
//     --check`; an explicit list, so a hand-added file under src/lib/generated/
//     is still counted;
//   - tests, specs, `__tests__`, `__fixtures__`, `__mocks__` (the test
//     doubles), `test/` and `tests/`, stories and `.d.ts` declarations: the
//     surfaces that police the boundary or declare types only;
//   - documents (`.md`).
//
// THE FLOOR (application-border-gate.baseline.json) only shrinks, with the
// mechanics of the sibling gates: a new key, a grown count or a missing ceiling
// key fails; a key whose count fell, or a ceiling whose module left the core
// ledger, is STALE and fails until `--write-baseline` ratchets it down;
// `--write-baseline` refuses to write a grown floor and never writes a new key
// (also at count 0); APPLICATION_BORDER_BASE fails closed on a flag-like or
// unresolvable reference and refuses a committed floor that grew against the
// base (a new key, also at count 0, or a raised count; no constraint when the
// base holds no floor; a section the base floor does not hold yet is being
// introduced and is not constrained). ONE growth is admitted, by the base guard
// and by `--write-baseline` with APPLICATION_BORDER_BASE set: a NEW `setup` key
// whose file is byte-identical at the base AND whose scanning context is
// unchanged (the workspace packages the classification reads, each
// `packages/<dir>/package.json` path with its name, are the same at the base),
// and, for a key found across modules, each of its uses is reached by a road
// whose every file is unchanged too (the wrappers' modules, the modules on that
// road that export one again, and of a package manifest and tsconfig.json what
// says where a specifier leads; a module that exports the same wrapper beside
// the road does not count), because then only a wider reading of the gate can make it appear, while a
// change that ADDS a setup crossing changes the file or the packages, so its
// key is not admitted (a raised count, a changed file and a file absent at the
// base stay refused). The other inputs of the classification are the gate's
// own scripts (the `@/` alias, the SDK module list, the props), whose change
// is the wider reading itself. A floor that carries a section other
// than `ceilings` and `setup` fails (a `types` section is class 1, recorded by
// the core ledger). Every entry names its `owner`, the extension that will own
// the code; `--write-baseline` writes a new entry with owner UNASSIGNED and the
// check fails on any UNASSIGNED or empty owner.
//
// Usage:
//   node scripts/audit/application-border-gate.mjs                  # check (default)
//   node scripts/audit/application-border-gate.mjs --write-baseline # ratchet the floor down
//   APPLICATION_BORDER_BASE=<ref> node ...   # also fail if the committed floor GREW vs <ref>
// Exit 0 = clean, 1 = findings, 2 = scanner error (a file or the core ledger cannot be read).

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, posix, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import tsDefault from "typescript";
import { PERMANENT_EXEMPT_FILES } from "./lib/extension-reference-classification.mjs";
import { OBJECT_TYPE_ID_RE } from "./lib/artifact-presentation-identity.mjs";
import { namespaceOf } from "./lib/claimed-type-vocabulary.mjs";
import { FLOOR_FILE as CORE_LEDGER_REL, readBaseline as readCoreLedger } from "../ci/core-extension-border-gate.mjs";
import { appDirWalk, appEntryReading } from "./lib/app-entry-file.mjs";
const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");
const BASELINE_REL = "scripts/audit/application-border-gate.baseline.json";
const BASELINE_PATH = join(REPO_ROOT, BASELINE_REL);
const TAG = "[application-border-gate]";

export const SECTIONS = Object.freeze(["ceilings", "setup"]);
/** The rule of the core/extension border gate that records a type id held in core. */
export const TYPE_ID_RULE = "pack-type-id-in-core";
export const UNASSIGNED_OWNER = "UNASSIGNED";
/** The sections the reading-born admission applies to (a new key of an unchanged file). */
const ADMITTED_SECTIONS = new Set(["setup"]);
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

/** The SDK package that owns those modules: what it draws, it draws for the connectors. */
const SDK_PACKAGE_DIR = "packages/sdk-ui/";
/**
 * The design's surface ids of a connector's setup page (the pinned manifest
 * app-connectors.json): the setup body of one and of many connections, its
 * connections tab and its custom tabs. The Sharing ids are not here: the
 * application supplies Sharing.
 */
export const SETUP_SURFACE_IDS = Object.freeze(["connector-setup", "connector-multi-setup", "connector-connections", "connector-config-tab"]);
const SURFACE_ID_ATTRIBUTE = "data-conformance-id";
/** The module that declares and parses a connector's settings schema, and its exports that describe fields. */
export const SETTINGS_SCHEMA_MODULE = "src/lib/extension-schema-config.ts";
export const SCHEMA_FIELD_TYPE_RE = /^(?:SchemaConfigSurface|TabDef|\w+Field)$/;
/** The name a drawing from that schema is recorded under. */
export const SETTINGS_SCHEMA_KEY = "declared settings schema";

const CODE_FILE_RE =/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_PATH_RE =
  /(?:\.(?:test|spec)\.[mc]?[tj]sx?$|(?:^|\/)(?:__tests__|__fixtures__|__mocks__|tests?)\/)/;
const STORY_RE = /\.stories\.[mc]?[tj]sx?$/;
const DECLARATION_RE = /\.d\.[mc]?ts$/;

/** Is `rel` exempt (generated, test, fixture, double, story, declaration, document)? */
export function isExemptFile(rel) {
  if (PERMANENT_EXEMPT_FILES.has(rel)) return true;
  const entry = appEntryReading(rel);
  if (entry) return entry === "left-out";
  return (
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

// Every JavaScript file is read with JSX, as the product's build reads it: Next's SWC options
// turn the `jsx` syntax on for every file that is not TypeScript (next/dist/build/swc/options.js,
// `jsx: !isTSFile`), so a `page.js` may hold JSX (cinatra#3968).
function scriptKindOf(rel) {
  if (/\.tsx$/.test(rel)) return ts.ScriptKind.TSX;
  if (/\.(?:jsx|[mc]?js)$/.test(rel)) return ts.ScriptKind.JSX;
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

/** Is `value` a claimed id, or the id shape under a claimed namespace? (Read by
 *  connector-artifact-road-gate.mjs for its `typeHint` form; this gate no longer reads type ids.) */
export function isVocabularyId(value, vocabulary) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (vocabulary.ids.has(value)) return true;
  return OBJECT_TYPE_ID_RE.test(value) && vocabulary.namespaces.has(namespaceOf(value));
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

/** Does a declaration carry no value (a type name or an overload signature without a body)? */
function isTypeOnlyDeclaration(decl) {
  return (
    ts.isTypeAliasDeclaration(decl) ||
    ts.isInterfaceDeclaration(decl) ||
    ts.isTypeParameterDeclaration(decl) ||
    (ts.isFunctionDeclaration(decl) && !decl.body)
  );
}

/** The binding entry one value declaration gives, or null when the gate does not follow it. */
function entryOfDeclaration(decl) {
  if (ts.isImportSpecifier(decl)) {
    const clause = decl.parent.parent;
    const specifier = clause.parent.moduleSpecifier;
    if (!ts.isStringLiteral(specifier)) return null;
    return {
      kind: "import",
      specifier: specifier.text,
      exported: (decl.propertyName ?? decl.name).text,
      typeOnly: clause.isTypeOnly || decl.isTypeOnly,
    };
  }
  if (ts.isImportClause(decl) && ts.isStringLiteral(decl.parent.moduleSpecifier)) {
    return { kind: "import", specifier: decl.parent.moduleSpecifier.text, exported: "default", typeOnly: decl.isTypeOnly };
  }
  if (ts.isNamespaceImport(decl) && ts.isStringLiteral(decl.parent.parent.moduleSpecifier)) {
    return { kind: "namespace", specifier: decl.parent.parent.moduleSpecifier.text, typeOnly: decl.parent.isTypeOnly };
  }
  if (ts.isFunctionDeclaration(decl) || ts.isClassDeclaration(decl)) return { kind: "declared", node: decl };
  // The inner name of a named function expression is bound to that same function.
  if (ts.isFunctionExpression(decl) && decl.name) return { kind: "declared", node: decl };
  if (
    ts.isVariableDeclaration(decl) &&
    ts.isIdentifier(decl.name) &&
    decl.initializer &&
    ts.isVariableDeclarationList(decl.parent) &&
    decl.parent.flags & ts.NodeFlags.Const
  ) {
    return { kind: "variable", initializer: decl.initializer };
  }
  return null;
}

/**
 * The bindings of one module, resolved by the TypeScript compiler, not by a
 * scope walk of the gate's own: a program of this one file (no other file, no
 * library, no type check) gives each identifier the symbol JavaScript's
 * scoping binds it to, so a static block, a named function or class
 * expression, a catch clause, a loop head, a parameter and its default, a
 * hoisted declaration and a local that shadows an import resolve as the
 * language resolves them. `get(identifier)` returns the one entry the gate
 * follows, or none: a name is followed only when its symbol has exactly one
 * value declaration and that declaration is an import, a function or class
 * declaration, or a `const` with an initializer. Anything else (a `let`, a
 * `var`, a parameter, a destructured name, a catch variable, a merged or
 * overloaded name, a global) gives no finding (cinatra#3968).
 */
function moduleBindings(sf) {
  const fileName = sf.fileName;
  const host = {
    getSourceFile: (name) => (name === fileName ? sf : undefined),
    fileExists: (name) => name === fileName,
    readFile: (name) => (name === fileName ? sf.text : undefined),
    getDefaultLibFileName: () => "no-library",
    writeFile: () => {},
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    getDirectories: () => [],
    directoryExists: () => false,
  };
  const options = { noResolve: true, noLib: true, allowJs: true, jsx: ts.JsxEmit.Preserve, types: [], noEmit: true };
  const checker = ts.createProgram({ rootNames: [fileName], options, host }).getTypeChecker();
  // One entry object per declaration, so the cycle guard sees the same binding again.
  const entries = new Map();
  const symbolOf = (identifier) => {
    const parent = identifier.parent;
    if (parent && ts.isShorthandPropertyAssignment(parent) && parent.name === identifier) return checker.getShorthandAssignmentValueSymbol(parent);
    // `export { Shell as Page }` names the local binding, not the export.
    if (parent && ts.isExportSpecifier(parent)) return checker.getExportSpecifierLocalTargetSymbol(parent);
    return checker.getSymbolAtLocation(identifier);
  };
  const valueDeclarationsOf = (identifier) =>
    (symbolOf(identifier)?.declarations ?? []).filter((d) => !isTypeOnlyDeclaration(d));
  // Is the binding `name` (an identifier that declares it) written anywhere in
  // `scope` (nested closures included)? The writes are read by the compiler's
  // symbols, so a shadowing inner declaration of the same name is not one.
  const written = new Map();
  const isWrittenIn = (name, scope) => {
    const symbol = checker.getSymbolAtLocation(name);
    if (!symbol) return true;
    const key = `${symbol.escapedName}|${name.pos}|${scope.pos}`;
    if (!written.has(key)) {
      let found = false;
      for (const target of writeTargetsOf(scope)) if (symbolOf(target) === symbol) found = true;
      written.set(key, found);
    }
    return written.get(key);
  };
  return {
    get(identifier) {
      const decls = valueDeclarationsOf(identifier);
      if (decls.length !== 1) return [];
      if (!entries.has(decls[0])) entries.set(decls[0], entryOfDeclaration(decls[0]));
      const entry = entries.get(decls[0]);
      return entry ? [entry] : [];
    },
    /**
     * The prop a name forwards (stage 3, cinatra#6004), or null: the name is
     * bound by a property of the destructured pattern that is the FIRST
     * parameter of a function (a leading TypeScript `this` parameter is
     * skipped), `{ status }` or renamed `{ status: s }`, not a rest element and
     * not inside a nested pattern. Returns { fn, propName }. Its default is not
     * read (next stage).
     */
    forwardedPropOf(identifier) {
      const decls = valueDeclarationsOf(identifier);
      if (decls.length !== 1) return null;
      const decl = decls[0];
      if (!ts.isBindingElement(decl) || decl.dotDotDotToken || !ts.isObjectBindingPattern(decl.parent)) return null;
      const parameter = decl.parent.parent;
      if (!ts.isParameter(parameter)) return null;
      const fn = parameter.parent;
      if (!fn || !(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return null;
      if (firstOwnParameter(fn) !== parameter) return null;
      // The prop's static name: `status`, `"status"`, or a computed key that is a
      // string literal or a template without substitution. A computed key of
      // any other value and a numeric key name no JSX prop (an attribute name
      // is never numeric), so this binding gives nothing; its siblings are read.
      const raw = decl.propertyName ?? decl.name;
      const computed = Boolean(raw) && ts.isComputedPropertyName(raw);
      const key = computed ? unwrapExpression(raw.expression) : raw;
      if (!key || !(ts.isStringLiteralLike(key) || (!computed && ts.isIdentifier(key)))) return null;
      // A binding the function writes again does not hold the use's value: it
      // is not read (stated limit; next stage). Nor is a function declaration
      // the module assigns again: its name may no longer be this component.
      if (!ts.isIdentifier(decl.name) || isWrittenIn(decl.name, fn)) return null;
      if (ts.isFunctionDeclaration(fn) && fn.name && isWrittenIn(fn.name, fn.getSourceFile())) return null;
      return { fn, propName: key.text, decl };
    },
    /**
     * The prop `p.status` or `p["status"]` forwards (cinatra#6004), or null: `p`
     * is the plain first parameter of a function that never writes it again.
     */
    forwardedMemberOf(access) {
      const base = unwrapExpression(access.expression);
      const key = ts.isPropertyAccessExpression(access) ? access.name : unwrapExpression(access.argumentExpression);
      const isStaticName = ts.isPropertyAccessExpression(access) ? ts.isIdentifier(key) : Boolean(key) && ts.isStringLiteralLike(key);
      if (!base || !ts.isIdentifier(base) || !isStaticName) return null;
      const decls = valueDeclarationsOf(base);
      const parameter = decls.length === 1 ? decls[0] : null;
      if (!parameter || !ts.isParameter(parameter) || parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) return null;
      const fn = parameter.parent;
      if (!(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return null;
      if (firstOwnParameter(fn) !== parameter || isWrittenIn(parameter.name, fn)) return null;
      if (ts.isFunctionDeclaration(fn) && fn.name && isWrittenIn(fn.name, fn.getSourceFile())) return null;
      return { fn, propName: key.text, decl: parameter };
    },
    /** What a name destructured by a `const` is taken from (`const { a: b } = x` gives b: { name: "a", initializer: x }), or null. */
    destructuredFrom(identifier) {
      const decls = valueDeclarationsOf(identifier);
      const decl = decls.length === 1 && ts.isBindingElement(decls[0]) && !decls[0].dotDotDotToken ? decls[0] : null;
      const source = decl && ts.isObjectBindingPattern(decl.parent) ? decl.parent.parent : null;
      if (!source || !ts.isVariableDeclaration(source) || !source.initializer || !(source.parent.flags & ts.NodeFlags.Const)) return null;
      const key = decl.propertyName ?? decl.name;
      return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? { name: key.text, initializer: source.initializer } : null;
    },
    /** The type alias and interface declarations of the module a type name is bound to. */
    typeDeclarationsOf(identifier) {
      return (symbolOf(identifier)?.declarations ?? []).filter((d) => ts.isTypeAliasDeclaration(d) || ts.isInterfaceDeclaration(d));
    },
  };
}

/**
 * The identifiers a scope writes: the target of an assignment (`=`, a
 * compound or logical assignment), of `++` and `--`, of a destructuring
 * assignment (object and array patterns, their defaults and rest elements),
 * and of a `for…in` or `for…of` head that is not a declaration; read through
 * parentheses and casts.
 */
function writeTargetsOf(scope) {
  const targets = [];
  const addTarget = (node) => {
    const expr = unwrapExpression(node);
    if (!expr) return;
    if (ts.isIdentifier(expr)) targets.push(expr);
    else if (ts.isObjectLiteralExpression(expr)) {
      for (const prop of expr.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) targets.push(prop.name);
        else if (ts.isPropertyAssignment(prop)) addTarget(prop.initializer);
        else if (ts.isSpreadAssignment(prop)) addTarget(prop.expression);
      }
    } else if (ts.isArrayLiteralExpression(expr)) {
      for (const element of expr.elements) addTarget(ts.isSpreadElement(element) ? element.expression : element);
    } else if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      addTarget(expr.left);
    }
  };
  const visit = (node) => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      addTarget(node.left);
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      addTarget(node.operand);
    } else if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
      addTarget(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return targets;
}

/** The first parameter that takes an argument: a leading TypeScript `this` parameter is erased. */
function firstOwnParameter(fn) {
  const [first, second] = fn.parameters;
  return first && ts.isIdentifier(first.name) && first.name.text === "this" ? second : first;
}

/**
 * Follow `entry` once on the current path: the set holds only the bindings the
 * reading is inside, so it guards against a cycle and nothing else. A binding
 * read before as a bare value is still judged when it appears as a JSX tag
 * (cinatra#3968).
 */
function followOnce(path, entry, read) {
  if (path.has(entry)) return false;
  path.add(entry);
  try {
    return read();
  } finally {
    path.delete(entry);
  }
}

/** Is `expr` a logical `&&`, `||` or `??` expression? */
function isLogical(expr) {
  if (!ts.isBinaryExpression(expr)) return false;
  const op = expr.operatorToken.kind;
  return (
    op === ts.SyntaxKind.AmpersandAmpersandToken ||
    op === ts.SyntaxKind.BarBarToken ||
    op === ts.SyntaxKind.QuestionQuestionToken
  );
}

/** Is `expr` a comma expression? Its value is its right operand. */
function isComma(expr) {
  return ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.CommaToken;
}

function isImportBinding(entry) {
  return entry.kind === "import" || entry.kind === "namespace";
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

/**
 * The workspace packages the classification reads, as Map<manifest path, name>:
 * every `packages/<dir>/package.json` that declares a non-empty string name.
 * `listDirs()` gives the entries of `packages/`, `readManifest(path)` a
 * manifest's text or null, so the working tree and a base reference are read
 * by the same rule.
 */
function readWorkspacePackages(listDirs, readManifest) {
  const packages = new Map();
  for (const dir of listDirs()) {
    const path = `packages/${dir}/package.json`;
    const text = readManifest(path);
    if (text === null) continue;
    try {
      const name = JSON.parse(text).name;
      if (typeof name === "string" && name) packages.set(path, name);
    } catch {
      // an unreadable manifest names no package
    }
  }
  return packages;
}

/** The workspace packages of the working tree (Map<manifest path, name>). */
export function workspacePackageManifests(repoRoot) {
  return readWorkspacePackages(
    () => {
      try {
        return readdirSync(join(repoRoot, "packages"));
      } catch {
        return [];
      }
    },
    (path) => (existsSync(join(repoRoot, path)) ? readFileSync(join(repoRoot, path), "utf8") : null),
  );
}

/** The workspace packages at the reference `ref` (Map<manifest path, name>), read with git. */
export function workspacePackageManifestsAtRef(repoRoot, ref) {
  const git = (args) =>
    execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  return readWorkspacePackages(
    () => {
      try {
        return git(["ls-tree", "--name-only", `${ref}:packages`]).split("\n").filter(Boolean);
      } catch {
        return [];
      }
    },
    (path) => {
      try {
        return git(["show", `${ref}:${path}`]);
      } catch {
        return null;
      }
    },
  );
}

/** The names the workspace packages declare. */
export function workspacePackageNames(repoRoot) {
  return new Set(workspacePackageManifests(repoRoot).values());
}

/** Are the workspace packages (each manifest path with its name) the same at `ref` as in the working tree? */
export function workspacePackagesUnchangedAtRef(repoRoot, ref) {
  const now = workspacePackageManifests(repoRoot);
  const atRef = workspacePackageManifestsAtRef(repoRoot, ref);
  if (now.size !== atRef.size) return false;
  for (const [path, name] of now) if (atRef.get(path) !== name) return false;
  return true;
}

/** The refusal note when the scanning context changed against the base. */
export const PACKAGES_CHANGED_NOTE =
  "the workspace packages changed against the base: a new setup key cannot be told from a new crossing; " +
  "land the wider reading and the package change apart";

/**
 * The admission against the base reference `ref`: a key's file must be
 * byte-identical at `ref` AND the workspace packages the classification reads
 * must be the same there; if they are not, nothing is admitted
 * (`packagesChanged`). A key found across modules (`roads`, from the scan)
 * also needs, for each of its uses, one road with every file unchanged: a
 * wrapper that newly places its prop into a setup element is a new crossing,
 * although the file of the use did not change. Of a package's manifest and of
 * tsconfig.json only what says where a specifier leads counts (`main` and
 * `exports`; the path aliases). Without a reference nothing is admitted.
 */
export function baseAdmission(repoRoot, ref, roads = {}) {
  if (!ref) return { packagesChanged: false, isUnchangedAtBase: () => false };
  if (!workspacePackagesUnchangedAtRef(repoRoot, ref)) return { packagesChanged: true, isUnchangedAtBase: () => false };
  const isUnchanged = (file) => {
    if (fileUnchangedAtRef(repoRoot, ref, file)) return true;
    if (file !== TSCONFIG_REL && posix.basename(file) !== "package.json") return false;
    try {
      const atBase = execFileSync("git", ["show", `${ref}:${file}`], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
      return JSON.stringify(resolutionDataOf(file, atBase)) === JSON.stringify(resolutionDataOf(file, readFileSync(join(repoRoot, file), "utf8")));
    } catch {
      return false; // absent or unreadable on one side
    }
  };
  return {
    packagesChanged: false,
    isUnchangedAtBase: (rel, key) => isUnchanged(rel) && (roads[key] ?? []).every((ways) => ways.some((way) => way.every(isUnchanged))),
  };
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
    if (ts.isMethodDeclaration(prop) && prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.name.text === name) {
      return prop;
    }
  }
  return null;
}

/**
 * Is a component an APPLICATION component (class 4, reading (ii) and (iii))?
 * It is when it resolves, through same-module constants and a one-level
 * object-literal registry (member access), to: a binding imported from
 * application code (isApplicationSpecifier); a function or class declared in
 * the module or written in place; or the result of a call given a loader
 * function whose body imports an application module by a literal specifier
 * (`lazy(() => import("@/…"))`). Nothing else is.
 */
function componentIsApplication(node, ctx, seen) {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (isFunctionLike(expr) || ts.isMethodDeclaration(expr)) return true;
  if (ts.isConditionalExpression(expr)) {
    return componentIsApplication(expr.whenTrue, ctx, seen) || componentIsApplication(expr.whenFalse, ctx, seen);
  }
  if (isLogical(expr)) return componentIsApplication(expr.left, ctx, seen) || componentIsApplication(expr.right, ctx, seen);
  if (isComma(expr)) return componentIsApplication(expr.right, ctx, seen);
  if (ts.isIdentifier(expr)) {
    const entries = ctx.bindings.get(expr);
    if (!entries) return false;
    return entries.some((entry) => {
      if (isImportBinding(entry)) return !entry.typeOnly && isApplicationSpecifier(entry.specifier, ctx.workspacePackages);
      if (entry.kind === "declared") return true;
      return entry.initializer ? followOnce(seen, entry, () => componentIsApplication(entry.initializer, ctx, seen)) : false;
    });
  }
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
    const base = unwrapExpression(expr.expression);
    const key = ts.isPropertyAccessExpression(expr)
      ? expr.name.text
      : ts.isStringLiteralLike(expr.argumentExpression)
        ? expr.argumentExpression.text
        : null;
    if (!base || !ts.isIdentifier(base)) return false;
    return (ctx.bindings.get(base) ?? []).some((entry) => {
      if (isImportBinding(entry)) return !entry.typeOnly && isApplicationSpecifier(entry.specifier, ctx.workspacePackages);
      const init = entry.kind === "variable" ? unwrapExpression(entry.initializer) : null;
      if (key === null || !init || !ts.isObjectLiteralExpression(init)) return false;
      const member = objectLiteralMember(init, key);
      return member ? followOnce(seen, member, () => componentIsApplication(member, ctx, seen)) : false;
    });
  }
  if (ts.isCallExpression(expr)) {
    return expr.arguments.some((arg) => isApplicationLoader(arg, ctx, new Set()));
  }
  return false;
}

/**
 * Is a call argument a loader that imports an application module by a literal
 * specifier? An inline function, or one reached through same-module
 * constants or a function declaration.
 */
function isApplicationLoader(node, ctx, seen) {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return importsApplicationModule(expr.body, ctx);
  if (!ts.isIdentifier(expr)) return false;
  return (ctx.bindings.get(expr) ?? []).some((entry) => {
    if (entry.kind === "declared") return ts.isFunctionDeclaration(entry.node) && importsApplicationModule(entry.node.body, ctx);
    return (
      entry.kind === "variable" &&
      Boolean(entry.initializer) &&
      followOnce(seen, entry, () => isApplicationLoader(entry.initializer, ctx, seen))
    );
  });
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

/**
 * The compiler's own visit of the `return` statements that belong to one
 * function body: it descends only into statements that can hold such a
 * `return` (blocks, `if`, loops, `switch`, `try`, labels) and never into an
 * expression or a declaration, so the returns of a nested function, method,
 * accessor, constructor or class are never reached. It is not in the
 * compiler's public typings, so its absence fails the scan closed.
 */
function forEachOwnReturn(body, visit) {
  if (typeof ts.forEachReturnStatement !== "function") {
    throw new Error("the TypeScript compiler no longer offers forEachReturnStatement; the setup call reading cannot read a function's returns");
  }
  ts.forEachReturnStatement(body, (statement) => {
    visit(statement);
    return undefined;
  });
}

/**
 * The function a direct call names in the module, or null: a function
 * declaration with a body, or a `const` initialized to an arrow function.
 */
function moduleFunctionOfCall(call, ctx) {
  const callee = unwrapExpression(call.expression);
  if (!callee || !ts.isIdentifier(callee)) return null;
  for (const entry of ctx.bindings.get(callee) ?? []) {
    if (entry.kind === "declared" && ts.isFunctionDeclaration(entry.node) && entry.node.body) return entry.node;
    const init = entry.kind === "variable" ? unwrapExpression(entry.initializer) : null;
    if (init && ts.isArrowFunction(init)) return init;
  }
  return null;
}

/** The values a function returns: an arrow function's expression body, or the values of its own `return` statements. */
function ownReturnedValues(fn) {
  if (!ts.isBlock(fn.body)) return [fn.body];
  const values = [];
  forEachOwnReturn(fn.body, (statement) => {
    if (statement.expression) values.push(statement.expression);
  });
  return values;
}

/**
 * Does a direct call of a function of the module give content that contains
 * an application element (stage 2, the call reading)? What the function
 * returns is read by the content reading, ONE level deep: a call inside the
 * returned value is not read again, so a call never leads back into a
 * function being read (no recursion). The one-level state is the call
 * reading's own and never decides whether a binding is judged as a JSX tag.
 */
function callContainsApplicationElement(call, ctx, seen) {
  if (ctx.readingCall) return false;
  const fn = moduleFunctionOfCall(call, ctx);
  if (!fn) return false;
  ctx.readingCall = fn;
  try {
    return anyContains(ownReturnedValues(fn), ctx, seen);
  } finally {
    ctx.readingCall = null;
  }
}

/**
 * Does any of `values` contain an application element? Every value is read
 * (no short cut), so the forwarded reading records each JSX use it reaches.
 */
function anyContains(values, ctx, seen) {
  let found = false;
  for (const value of values) if (containsApplicationElement(value, ctx, seen)) found = true;
  return found;
}

/** The JSX elements (opening and self-closing) of one module: the places a component of it is used. */
function jsxUsesOfModule(sf) {
  const uses = [];
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) uses.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return uses;
}

/**
 * Does an expression (a JSX tag, an exported value) name the component
 * `target`? It is the function itself; an identifier bound to it, to a
 * `const` that holds it or names it; a member of a namespace import of its
 * module; or a call given it (`memo(Shell)`, `forwardRef(...)`), each through
 * parentheses and casts. `target.is(node)` tells the function, and
 * `target.binds(entry, member)` the import entry that names it in another module.
 */
function namesComponent(node, target, ctx, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (target.is(expr)) return true;
  if (ts.isIdentifier(expr)) {
    return (ctx.bindings.get(expr) ?? []).some((entry) => {
      if (entry.kind === "declared") return target.is(entry.node);
      if (entry.kind === "variable") return followOnce(seen, entry, () => namesComponent(entry.initializer, target, ctx, seen));
      return entry.kind === "import" && target.binds(entry, null);
    });
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    return (ctx.bindings.get(expr.expression) ?? []).some((entry) => entry.kind === "namespace" && target.binds(entry, expr.name.text));
  }
  if (ts.isCallExpression(expr)) return expr.arguments.some((argument) => namesComponent(argument, target, ctx, seen));
  return false;
}

/** The component `fn` as a target in its own module. */
const ownComponent = (fn) => ({ is: (node) => node === fn, binds: () => false });

/**
 * The values a JSX use gives the prop `propName`: the LAST attribute of that
 * name, as JavaScript builds the props (a boolean attribute has no value and a
 * string is no element), and for `children` also the nested children.
 */
function propValuesAtUse(use, propName) {
  const named = use.attributes.properties.filter(
    (attribute) => ts.isJsxAttribute(attribute) && ts.isIdentifier(attribute.name) && attribute.name.text === propName,
  );
  const last = named[named.length - 1];
  const values = last?.initializer ? [last.initializer] : [];
  if (propName === "children" && ts.isJsxOpeningElement(use)) values.push(...use.parent.children);
  return values;
}

/**
 * The forwarded reading (cinatra#6004): a content value that names a prop of a
 * component of the module (`forward`, from forwardedPropOf or
 * forwardedMemberOf) is read at every JSX use of that component in the
 * module: the attribute of that prop name, and for `children` also the nested
 * children, each judged by the content reading (so a value that is itself a
 * forwarded prop of the component around the use is followed the same way: a
 * chain of components). Each JSX use whose value contains an application
 * element is recorded in `ctx.sites`, one crossing each. The forwarded prop
 * itself is recorded in `ctx.forwards`, so that its uses in OTHER modules are
 * read too (crossModuleCrossings). A direct call of the component, its
 * defaults and every other way a parameter gets a value are not read (next
 * stage); so when the call reading is reading this very function, the prop
 * gives nothing. The value of the prop is never direct content: this returns
 * false.
 */
function readForwardedProp(forward, ctx, seen) {
  if (!ctx.sites || !forward || ctx.readingCall === forward.fn) return false;
  followOnce(seen, `${forward.decl.pos}:${forward.propName}`, () => {
    ctx.forwards.push(forward);
    ctx.jsxUses ??= jsxUsesOfModule(forward.fn.getSourceFile());
    for (const use of ctx.jsxUses) {
      if (!namesComponent(use.tagName, ownComponent(forward.fn), ctx)) continue;
      if (anyContains(propValuesAtUse(use, forward.propName), ctx, seen)) ctx.sites.add(use);
    }
    return false;
  });
  return false;
}

/** Is a JSX tag (i) a lower-case HTML tag or an application component (ii, iii)? */
function tagIsApplication(tag, ctx, seen) {
  if (ts.isIdentifier(tag)) {
    const first = tag.text.charAt(0);
    if (first !== first.toUpperCase() || tag.text.includes("-")) return true;
  }
  return componentIsApplication(tag, ctx, seen);
}

/**
 * Does a content value CONTAIN a JSX element the application draws? The value
 * is read directly or through a same-module constant, a parenthesis, a cast
 * (`as`, `satisfies`, `!`, `<T>`), a conditional, a logical (`&&`, `||`, `??`)
 * or comma expression, an array literal and its spread elements, a fragment or
 * an element's children; a JSX element counts when its tag is (i) a lower-case
 * HTML tag, (ii) a component imported from application code or declared in
 * the module (also through a one-level registry), or (iii) a component made by
 * a call given a loader with a literal application import. Any other value is
 * not read here (next stage).
 */
export function containsApplicationElement(node, ctx, seen = new Set()) {
  if (!node) return false;
  if (ts.isJsxExpression(node)) return node.expression ? containsApplicationElement(node.expression, ctx, seen) : false;
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (ts.isJsxElement(expr)) {
    const tag = tagIsApplication(expr.openingElement.tagName, ctx, seen);
    return anyContains(expr.children, ctx, seen) || tag;
  }
  if (ts.isJsxSelfClosingElement(expr)) return tagIsApplication(expr.tagName, ctx, seen);
  if (ts.isJsxFragment(expr)) return anyContains(expr.children, ctx, seen);
  if (ts.isConditionalExpression(expr)) return anyContains([expr.whenTrue, expr.whenFalse], ctx, seen);
  if (isLogical(expr)) return anyContains([expr.left, expr.right], ctx, seen);
  if (isComma(expr)) return containsApplicationElement(expr.right, ctx, seen);
  if (ts.isArrayLiteralExpression(expr)) return anyContains(expr.elements, ctx, seen);
  if (ts.isSpreadElement(expr)) return containsApplicationElement(expr.expression, ctx, seen);
  if (ts.isCallExpression(expr)) return callContainsApplicationElement(expr, ctx, seen);
  if (ts.isIdentifier(expr)) {
    const entries = ctx.bindings.get(expr) ?? [];
    if (entries.length === 0) return ctx.sites ? readForwardedProp(ctx.bindings.forwardedPropOf(expr), ctx, seen) : false;
    return entries.some(
      (entry) =>
        entry.kind === "variable" &&
        Boolean(entry.initializer) &&
        followOnce(seen, entry, () => containsApplicationElement(entry.initializer, ctx, seen)),
    );
  }
  if (ctx.sites && (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr))) {
    return readForwardedProp(ctx.bindings.forwardedMemberOf(expr), ctx, seen);
  }
  return false;
}

/** The SDK export a JSX tag names when it is bound by a static import from a class 4 module, or null. */
function setupModuleExportOf(tag, bindings) {
  if (ts.isIdentifier(tag)) {
    const entry = (bindings.get(tag) ?? []).find(
      (e) => e.kind === "import" && !e.typeOnly && CONNECTOR_SETUP_PAGE_MODULES.includes(e.specifier),
    );
    return entry ? entry.exported : null;
  }
  if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression)) {
    const ns = (bindings.get(tag.expression) ?? []).find(
      (e) => e.kind === "namespace" && !e.typeOnly && CONNECTOR_SETUP_PAGE_MODULES.includes(e.specifier),
    );
    return ns ? tag.name.text : null;
  }
  return null;
}

/** One module read by the compiler: its syntax tree, its bindings and the state of the content reading. */
function readModule(rel, text, workspacePackages) {
  const sf = parse(rel, text);
  const ctx = { bindings: moduleBindings(sf), workspacePackages, readingCall: null, sites: null, forwards: [], jsxUses: null };
  return { rel, sf, ctx };
}

/** Read `values` at the place `use`: the JSX uses that give application content, and the props they forward. */
function readPlace(values, use, ctx) {
  ctx.sites = new Set();
  ctx.forwards = [];
  const direct = anyContains(values, ctx, new Set());
  if (direct && use) ctx.sites.add(use);
  const { sites, forwards } = ctx;
  ctx.sites = null;
  ctx.forwards = [];
  return { direct, sites, forwards };
}

/**
 * Class 4 elements in one module that the application gives setup content, as
 * Map<SDK export, count>. `onForward(export, forward)` is told each prop of a
 * component of the module that reaches such an element.
 */
function mountsOfModule({ sf, ctx }, onForward = () => {}) {
  const found = new Map();
  const { bindings } = ctx;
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
        const values = opening.attributes.properties
          .filter((p) => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && reads.props.includes(p.name.text) && p.initializer)
          .map((p) => p.initializer);
        if (reads.childSyntax) values.push(...children);
        // One crossing for content the element is given in place, and one for
        // each JSX use of a component of the module that gives content through
        // a forwarded prop (stage 3).
        const { direct, sites, forwards } = readPlace(values, null, ctx);
        const crossings = (direct ? 1 : 0) + sites.size;
        for (const forward of forwards) onForward(exported, forward);
        if (crossings > 0) {
          found.set(exported, (found.get(exported) ?? 0) + crossings);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * The elements of one module that carry one of the setup page's surface ids
 * (SETUP_SURFACE_IDS) and are not the SDK's own, as Map<surface id, count>: a
 * setup page, or a part of it, the application draws without the SDK's page
 * components (cinatra#6004). The id is read as a string, through parentheses,
 * casts, a conditional, a logical expression and a same-module constant.
 */
function surfaceIdMounts({ sf, ctx }) {
  const found = new Map();
  const idsOf = (node, seen) => {
    const expr = node && ts.isJsxExpression(node) ? unwrapExpression(node.expression) : unwrapExpression(node);
    if (!expr) return [];
    if (ts.isStringLiteralLike(expr)) return [expr.text];
    if (ts.isConditionalExpression(expr)) return [...idsOf(expr.whenTrue, seen), ...idsOf(expr.whenFalse, seen)];
    if (isLogical(expr)) return [...idsOf(expr.left, seen), ...idsOf(expr.right, seen)];
    if (!ts.isIdentifier(expr)) return [];
    const ids = [];
    for (const entry of ctx.bindings.get(expr)) {
      if (entry.kind === "variable") followOnce(seen, entry, () => ids.push(...idsOf(entry.initializer, seen)));
    }
    return ids;
  };
  for (const use of jsxUsesOfModule(sf)) {
    if (setupModuleExportOf(use.tagName, ctx.bindings)) continue;
    for (const id of new Set(propValuesAtUse(use, SURFACE_ID_ATTRIBUTE).flatMap((value) => idsOf(value, new Set())))) {
      if (SETUP_SURFACE_IDS.includes(id)) found.set(id, (found.get(id) ?? 0) + 1);
    }
  }
  return found;
}

/**
 * Does a component of the module draw from a connector's declared settings
 * schema (cinatra#6004)? A function whose body holds an application element
 * and that (a) takes the schema: its first parameter, or the `const` that
 * holds it, is typed with a field export of SETTINGS_SCHEMA_MODULE, directly
 * or through a type of the module; or (b) parses it: it calls
 * `parseSchemaConfig` and reads the `surface` of the result, in its body or in
 * a constant of the module it uses (the call also in a function of the module
 * it uses). An export of the schema module is told through a named, namespace
 * or dynamic import, an alias, a member, a destructured name, and modules that
 * export it again. Returns the files the reading went through, or null.
 */
function drawsFromSettingsSchema({ rel, sf, ctx }, { resolve, moduleOf }) {
  const { bindings } = ctx;
  let taken = new Set();
  // The export of the schema module that `name` of `specifier` is, seen from `from`: { name, files }, or null.
  const schemaExportOf = (from, specifier, name, seen = new Set()) => {
    for (const { file, via } of resolve(from, specifier)) {
      const step = via ? [via, file] : [file];
      if (file === SETTINGS_SCHEMA_MODULE) return { name, files: step };
      if (seen.has(`${file}\0${name}`)) continue;
      seen.add(`${file}\0${name}`);
      const again = moduleOf(file);
      for (const st of again.sf.statements) {
        if (!ts.isExportDeclaration(st)) continue;
        const through = st.moduleSpecifier?.text;
        const sources = [];
        if (!st.exportClause) {
          if (through && name !== "default") sources.push([through, name]);
        } else if (ts.isNamedExports(st.exportClause)) {
          for (const spec of st.exportClause.elements) {
            if (spec.name.text !== name) continue;
            const local = spec.propertyName ?? spec.name;
            if (through) sources.push([through, local.text]);
            else for (const entry of again.ctx.bindings.get(local)) if (entry.kind === "import") sources.push([entry.specifier, entry.exported]);
          }
        }
        for (const [next, exported] of sources) {
          const origin = schemaExportOf(file, next, exported, seen);
          if (origin) return { name: origin.name, files: [...step, ...origin.files] };
        }
      }
    }
    return null;
  };
  const isSchemaExport = (specifier, name, test) => {
    const origin = name === null ? null : schemaExportOf(rel, specifier, name);
    if (!origin || !test(origin.name)) return false;
    for (const file of origin.files) if (file !== SETTINGS_SCHEMA_MODULE) taken.add(file);
    return true;
  };
  const isFieldType = (name) => SCHEMA_FIELD_TYPE_RE.test(name);
  const isParser = (name) => name === "parseSchemaConfig";
  const typeNamesSchema = (typeNode, seen) => {
    let names = false;
    const visit = (node) => {
      if (names) return;
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        const name = node.qualifier && ts.isIdentifier(node.qualifier) ? node.qualifier.text : null;
        names = isSchemaExport(node.argument.literal.text, name, isFieldType);
      } else if (ts.isIdentifier(node)) {
        const member = ts.isQualifiedName(node.parent) && node.parent.left === node ? node.parent.right.text : null;
        names = bindings.get(node).some(
          (entry) => isImportBinding(entry) && isSchemaExport(entry.specifier, entry.kind === "import" ? entry.exported : member, isFieldType),
        );
        for (const decl of names ? [] : bindings.typeDeclarationsOf(node)) {
          if (!seen.has(decl)) {
            seen.add(decl);
            names ||= typeNamesSchema(decl, seen);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(typeNode);
    return names;
  };
  // Does `root` hold a node that passes `test`? With `follow`, also the constants of the module it
  // names, and with `functions` the functions it names (a JSX tag names a component, which is read itself).
  const holds = (root, test, { follow = false, functions = false } = {}) => {
    const seen = new Set();
    let held = false;
    const visit = (node) => {
      if (held) return;
      held = test(node);
      if (held) return;
      const isTag = node.parent && (ts.isJsxOpeningLikeElement(node.parent) || ts.isJsxClosingElement(node.parent)) && node.parent.tagName === node;
      if (follow && ts.isIdentifier(node) && !isTag) {
        const source = bindings.destructuredFrom(node)?.initializer;
        const next = source ? [source] : [];
        for (const entry of bindings.get(node)) {
          if (entry.kind === "variable" && (functions || !isFunctionLike(unwrapExpression(entry.initializer)))) next.push(entry.initializer);
          else if (functions && entry.kind === "declared" && ts.isFunctionDeclaration(entry.node) && entry.node.body) next.push(entry.node.body);
        }
        for (const target of next) {
          if (seen.has(target)) continue;
          seen.add(target);
          visit(target);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(root);
    return held;
  };
  const isApplicationElement = (node) =>
    (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && tagIsApplication(node.tagName, ctx, new Set());
  // The specifier of `await import("…")`, or null.
  const dynamicSpecifier = (node) => {
    const awaited = unwrapExpression(node);
    const call = awaited && ts.isAwaitExpression(awaited) ? unwrapExpression(awaited.expression) : null;
    const spec = call && ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword ? unwrapExpression(call.arguments[0]) : null;
    return spec && ts.isStringLiteralLike(spec) ? spec.text : null;
  };
  // Is `name` of the module object `node` (a namespace import, `await import(…)`, a constant that holds one) the parser?
  const memberIsParser = (node, name, seen) => {
    const specifier = dynamicSpecifier(node);
    if (specifier !== null) return isSchemaExport(specifier, name, isParser);
    const expr = unwrapExpression(node);
    return Boolean(expr) && ts.isIdentifier(expr) && bindings.get(expr).some(
      (entry) =>
        (entry.kind === "namespace" && !entry.typeOnly && isSchemaExport(entry.specifier, name, isParser)) ||
        (entry.kind === "variable" && followOnce(seen, entry, () => memberIsParser(entry.initializer, name, seen))),
    );
  };
  const isParserValue = (node, seen = new Set()) => {
    const expr = unwrapExpression(node);
    if (!expr) return false;
    if (ts.isPropertyAccessExpression(expr)) return memberIsParser(expr.expression, expr.name.text, seen);
    if (ts.isElementAccessExpression(expr)) {
      const key = unwrapExpression(expr.argumentExpression);
      return Boolean(key) && ts.isStringLiteralLike(key) && memberIsParser(expr.expression, key.text, seen);
    }
    if (!ts.isIdentifier(expr)) return false;
    const from = bindings.destructuredFrom(expr);
    if (from) return memberIsParser(from.initializer, from.name, seen);
    return bindings.get(expr).some(
      (entry) =>
        (entry.kind === "import" && !entry.typeOnly && isSchemaExport(entry.specifier, entry.exported, isParser)) ||
        (entry.kind === "variable" && followOnce(seen, entry, () => isParserValue(entry.initializer, seen))),
    );
  };
  const isParse = (node) => ts.isCallExpression(node) && isParserValue(node.expression);
  const readsSurface = (node) =>
    (ts.isPropertyAccessExpression(node) && node.name.text === "surface") ||
    (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "surface") ||
    (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText(sf) === "surface") ||
    (ts.isIdentifier(node) && bindings.destructuredFrom(node)?.name === "surface");
  const parsesSchema = (fn) => holds(fn.body, isParse, { follow: true, functions: true }) && holds(fn.body, readsSurface, { follow: true });
  const takesSchema = (fn) => {
    const type = firstOwnParameter(fn)?.type ?? (ts.isVariableDeclaration(fn.parent) ? fn.parent.type : null);
    return Boolean(type) && typeNamesSchema(type, new Set());
  };
  let draws = false;
  const visit = (node) => {
    if (draws) return;
    if ((ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.body) {
      taken = new Set();
      draws = holds(node.body, isApplicationElement) && (takesSchema(node) || parsesSchema(node));
      if (draws) return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return draws ? [...taken].sort() : null;
}

const MODULE_SUFFIXES = ["", ...[".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"].flatMap((ext) => [ext, `/index${ext}`])];

/**
 * The targets a package's `exports` gives `subpath` (`.` or `./name`) at run
 * time: every branch of its conditions and arrays, at any depth, but the type
 * declarations (`types`, `types@…`). Which branch is taken depends on who asks
 * (a server or a client module), so each is a possible target. A `*` pattern
 * with the longest prefix is used when no key is exact; `null` gives nothing.
 */
export function exportTargets(exports, subpath) {
  const isMap = exports !== null && typeof exports === "object" && !Array.isArray(exports) && Object.keys(exports).some((key) => key.startsWith("."));
  const map = isMap ? exports : { ".": exports };
  const leaves = (value) => {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(leaves);
    if (value === null || typeof value !== "object") return [];
    return Object.entries(value).flatMap(([condition, next]) => (/^types(?:@|$)/.test(condition) ? [] : leaves(next)));
  };
  if (Object.hasOwn(map, subpath)) return leaves(map[subpath]);
  const pattern = matchPattern(Object.keys(map), subpath);
  return pattern ? leaves(map[pattern.key]).map((target) => target.replaceAll("*", pattern.rest)) : [];
}

/** The `*` pattern of `keys` that matches `name` with the longest prefix, and what its `*` stands for; or null. */
function matchPattern(keys, name) {
  let best = null;
  for (const key of keys) {
    const [prefix, suffix, more] = key.split("*");
    if (suffix === undefined || more !== undefined) continue;
    if (name.length < prefix.length + suffix.length || !name.startsWith(prefix) || !name.endsWith(suffix)) continue;
    if (!best || prefix.length > best.prefix.length) best = { key, prefix, rest: name.slice(prefix.length, name.length - suffix.length) };
  }
  return best;
}

/** The path aliases of a tsconfig.json text (`compilerOptions.paths`, from `baseUrl`), as {alias: [path]}. */
function pathAliases(text) {
  const options = ts.parseConfigFileTextToJson(TSCONFIG_REL, text).config?.compilerOptions ?? {};
  const out = {};
  for (const [alias, targets] of Object.entries(options.paths ?? {})) {
    if (Array.isArray(targets)) out[alias] = targets.filter((t) => typeof t === "string").map((t) => posix.join(options.baseUrl ?? ".", t));
  }
  return out;
}

/** What the resolution of a specifier reads of a file that is no module: a package's entry points, the path aliases. */
function resolutionDataOf(rel, text) {
  if (rel === TSCONFIG_REL) return pathAliases(text);
  const { main = null, exports = null } = JSON.parse(text);
  return { main, exports };
}

const TSCONFIG_REL = "tsconfig.json";

/**
 * A resolver of application specifiers over the listed files: the `@/` alias,
 * the path aliases of tsconfig.json, a relative path and a workspace package
 * (its `exports`, else its `main` or a path in it), as `(from, specifier) =>
 * [{ file, via }]`. `via` is the file that says where the specifier leads (a
 * package's manifest, tsconfig.json), or null.
 */
function applicationResolver(repoRoot, files, readText) {
  const manifests = new Map([...workspacePackageManifests(repoRoot)].map(([path, name]) => [name, path]));
  const aliases = existsSync(join(repoRoot, TSCONFIG_REL)) ? pathAliases(readText(TSCONFIG_REL)) : {};
  const fileAt = (path) => {
    const clean = posix.normalize(path);
    const typed = clean.replace(/\.([mc]?)js(x?)$/, ".$1ts$2");
    return [clean, typed, typed.replace(/\.ts$/, ".tsx")].flatMap((p) => MODULE_SUFFIXES.map((suffix) => p + suffix)).find((p) => files.has(p)) ?? null;
  };
  const found = (paths, via) => [...new Set(paths.map(fileAt).filter(Boolean))].map((file) => ({ file, via }));
  const parsed = new Map();
  const resolvePackage = (specifier) => {
    const name = packageNameOf(specifier);
    const path = manifests.get(name);
    if (!path) return [];
    if (!parsed.has(path)) parsed.set(path, JSON.parse(readText(path)));
    const { main, exports } = parsed.get(path);
    const subpath = `.${specifier.slice(name.length)}`;
    const inPackage = (targets) => found(targets.map((target) => posix.join(posix.dirname(path), target)), path);
    if (exports !== undefined && exports !== null) return inPackage(exportTargets(exports, subpath));
    return subpath === "." ? inPackage(typeof main === "string" ? [main] : ["src/index", "index"]).slice(0, 1) : inPackage([subpath]);
  };
  return (from, specifier) => {
    if (specifier.startsWith("@/")) return found([`src/${specifier.slice(2)}`], null);
    if (specifier.startsWith(".")) return found([posix.join(posix.dirname(from), specifier)], null);
    const alias = Object.hasOwn(aliases, specifier) ? { key: specifier, rest: "" } : matchPattern(Object.keys(aliases), specifier);
    const aliased = alias ? found(aliases[alias.key].map((target) => target.replaceAll("*", alias.rest)), TSCONFIG_REL).slice(0, 1) : [];
    return aliased.length ? aliased : resolvePackage(specifier);
  };
}

/** Is a statement exported, and as what? */
const exportedAs = (statement, name) => {
  const flags = ts.getCombinedModifierFlags(statement);
  return flags & ts.ModifierFlags.Export ? [flags & ts.ModifierFlags.Default ? "default" : name] : [];
};

/**
 * The names under which a module exports the component `target`. `source` is
 * the one export of another module `target` stands for ({ name, leads },
 * `leads(specifier)` telling whether a specifier leads to it), or null when
 * the module declares the component itself.
 */
function exportNamesOf({ sf, ctx }, target, source) {
  const out = [];
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && target.is(st)) out.push(...exportedAs(st, st.name?.text));
    else if (ts.isVariableStatement(st)) {
      for (const decl of st.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && namesComponent(decl.initializer, target, ctx)) out.push(...exportedAs(st, decl.name.text));
      }
    } else if (ts.isExportAssignment(st) && !st.isExportEquals) {
      if (namesComponent(st.expression, target, ctx)) out.push("default");
    } else if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
      if (st.moduleSpecifier && !source?.leads(st.moduleSpecifier.text)) continue;
      if (!st.exportClause) {
        // `export * from` passes every name but the default.
        if (source.name !== "default") out.push(source.name);
      } else if (ts.isNamedExports(st.exportClause)) {
        for (const spec of st.exportClause.elements) {
          const local = spec.propertyName ?? spec.name;
          const named = st.moduleSpecifier ? local.text === source.name : namesComponent(local, target, ctx);
          if (named && !spec.isTypeOnly) out.push(spec.name.text);
        }
      }
    }
  }
  return out;
}

/**
 * The crossings a forwarded prop gives in OTHER modules (cinatra#6004). Each
 * item of `pending` is a prop of a component that reaches an SDK setup
 * element: `{ module, forward, exported }`. The component's exports are
 * followed through re-exporting modules; at each JSX use of it in a module
 * that imports it statically, the prop's value is judged by the content
 * reading of that module, and a value that is again a forwarded prop is
 * followed on. Returns Map<key, Map<place, roads>>: the key names the file of
 * the USE, with one place for each JSX use. A ROAD is the set of files one way
 * from the SDK element to that use goes through: the wrappers, the modules that
 * export one again and the files that say where a specifier leads, and no other
 * module that happens to export the same wrapper. A use reached by more than one
 * way holds each (a way that only adds files to another is left out).
 */
function crossModuleCrossings(pending, { moduleOf, importersOf, resolve, textOf }) {
  const crossings = new Map();
  const reached = new Map();
  // Keep `road` at `at` unless a kept road is part of it; a kept road it is part of goes.
  const keepRoad = (roads, at, road) => {
    const kept = roads.get(at) ?? [];
    if (kept.some((other) => [...other].every((file) => road.has(file)))) return false;
    roads.set(at, [...kept.filter((other) => ![...road].every((file) => other.has(file))), road]);
    return true;
  };
  while (pending.length) {
    const { module, forward, exported, road = new Set([module.rel]) } = pending.pop();
    const id = [module.rel, forward.fn.pos, forward.propName, exported].join("\0");
    if (!keepRoad(reached, id, road)) continue;
    const names = new Map();
    const open = exportNamesOf(module, ownComponent(forward.fn), null).map((name) => [module.rel, name, road]);
    while (open.length) {
      const [file, name, way] = open.pop();
      if (!keepRoad(names, `${file}\0${name}`, way)) continue;
      for (const [rel, vias] of importersOf(file)) {
        if (name !== "default" && !textOf(rel).includes(name) && !/export\s*\*/.test(textOf(rel))) continue;
        const user = moduleOf(rel);
        user.ctx.jsxUses ??= jsxUsesOfModule(user.sf);
        for (const via of vias) {
          const leads = (specifier) => resolve(rel, specifier).some((to) => to.file === file && to.via === via);
          const target = { is: () => false, binds: (entry, member) => !entry.typeOnly && (member ?? entry.exported) === name && leads(entry.specifier) };
          const onward = new Set([...way, ...(via ? [via] : []), rel]);
          for (const again of exportNamesOf(user, target, { name, leads })) open.push([rel, again, onward]);
          for (const use of user.ctx.jsxUses) {
            if (!namesComponent(use.tagName, target, user.ctx)) continue;
            const { sites, forwards } = readPlace(propValuesAtUse(use, forward.propName), use, user.ctx);
            for (const site of sites) {
              const key = `${rel} :: setup :: ${exported}`;
              if (!crossings.has(key)) crossings.set(key, new Map());
              keepRoad(crossings.get(key), site.pos, onward);
            }
            for (const next of forwards) pending.push({ module: user, forward: next, exported, road: onward });
          }
        }
      }
    }
  }
  return crossings;
}

/**
 * Class 4 over the files `rels` (application code, not exempt): { setup, roads }.
 * `setup` is {key: count}; `roads` gives, for a key found across modules, one
 * list for each JSX use: the roads that lead to it, each a list of files.
 */
function scanSetup(repoRoot, rels, workspacePackages) {
  const texts = new Map();
  const textOf = (rel) => {
    if (!texts.has(rel)) texts.set(rel, readFileSync(join(repoRoot, rel), "utf8"));
    return texts.get(rel);
  };
  const modules = new Map();
  const moduleOf = (rel) => {
    if (!modules.has(rel)) modules.set(rel, readModule(rel, textOf(rel), workspacePackages));
    return modules.get(rel);
  };
  const resolve = applicationResolver(repoRoot, new Set(rels), textOf);
  let importers = null;
  const importersOf = (file) => {
    if (!importers) {
      importers = new Map();
      for (const rel of rels) {
        for (const [, specifier] of textOf(rel).matchAll(/\b(?:from|import)\s*\(?\s*["'`]([^"'`\n]+)["'`]/g)) {
          for (const { file: target, via } of resolve(rel, specifier)) {
            if (target === rel) continue;
            if (!importers.has(target)) importers.set(target, new Map());
            const users = importers.get(target);
            users.set(rel, (users.get(rel) ?? new Set()).add(via));
          }
        }
      }
    }
    return importers.get(file) ?? new Map();
  };
  // The modules that import the settings schema module, also through modules that export it again.
  const schemaUsers = new Set();
  const schemaOpen = [SETTINGS_SCHEMA_MODULE];
  while (schemaOpen.length) {
    for (const rel of importersOf(schemaOpen.pop()).keys()) {
      if (schemaUsers.has(rel)) continue;
      schemaUsers.add(rel);
      if (/\bexport\s*(?:type\s*)?[*{]/.test(textOf(rel))) schemaOpen.push(rel);
    }
  }
  const setup = {};
  const roads = {};
  const pending = [];
  const add = (key, n) => {
    setup[key] = (setup[key] ?? 0) + n;
  };
  for (const rel of rels) {
    const text = textOf(rel);
    if (CONNECTOR_SETUP_PAGE_MODULES.some((specifier) => text.includes(specifier))) {
      const own = moduleOf(rel);
      const mounts = mountsOfModule(own, (exported, forward) => pending.push({ module: own, forward, exported }));
      for (const [name, n] of mounts) add(`${rel} :: setup :: ${name}`, n);
    }
    // The SDK draws its own elements for the connectors.
    if (rel.startsWith(SDK_PACKAGE_DIR)) continue;
    if (text.includes(SURFACE_ID_ATTRIBUTE) && SETUP_SURFACE_IDS.some((id) => text.includes(id))) {
      for (const [id, n] of surfaceIdMounts(moduleOf(rel))) add(`${rel} :: setup :: ${id}`, n);
    }
    const schemaRoad = schemaUsers.has(rel) ? drawsFromSettingsSchema(moduleOf(rel), { resolve, moduleOf }) : null;
    if (schemaRoad) {
      const key = `${rel} :: setup :: ${SETTINGS_SCHEMA_KEY}`;
      add(key, 1);
      if (schemaRoad.length) roads[key] = [[schemaRoad]];
    }
  }
  for (const [key, uses] of crossModuleCrossings(pending, { moduleOf, importersOf, resolve, textOf })) {
    add(key, uses.size);
    roads[key] = [...uses.values()].map((ways) => ways.map((way) => [...way].sort()));
  }
  return { setup, roads };
}

// `rel` is the repo-relative path of `dir`; the shared folder rule decides under src/app (cinatra#5363).
function walk(dir, acc, rel, entriesOnly = false) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const pruned = entry === "node_modules" || entry === ".next" || entry === "dist";
    const full = join(dir, entry);
    const relPath = `${rel}/${entry}`;
    const st = statSync(full);
    if (st.isDirectory()) {
      const how = appDirWalk(relPath, pruned);
      if (how !== "skip") walk(full, acc, relPath, entriesOnly || how === "entries-only");
    } else if (!pruned && (!entriesOnly || appEntryReading(relPath) === "read")) {
      acc.push(full);
    }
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
    for (const abs of walk(join(repoRoot, top), [], top)) files.push(relative(repoRoot, abs).split("\\").join("/"));
  }
  return files;
}

/** The files the core/extension border ledger records under TYPE_ID_RULE (its key is `<file>::<id>`).
 *  Throws when the ledger is absent: the ceilings cannot be judged without it. */
export function recordedTypeIdFiles(repoRoot = REPO_ROOT) {
  const files = new Set();
  for (const entry of readCoreLedger(join(repoRoot, CORE_LEDGER_REL)).entries) {
    if (entry?.rule === TYPE_ID_RULE) files.add(String(entry.key).split("::")[0]);
  }
  return files;
}

/**
 * Scan the application for classes 3 and 4. Returns
 * { ceilings: {file: count}, setup: {key: count}, roads: {key: files}, recordedFiles }. THE SET OF
 * CEILINGS is derived, never listed: every file the core ledger records under
 * TYPE_ID_RULE (recordedTypeIdFiles) that is application code in scope
 * (isInScope), not exempt (isExemptFile) and present on disk. The floor does not
 * choose the set: a recorded module with no ceiling in the floor is measured all
 * the same, so the check reads its ceiling as MISSING and fails (ceilingFindings);
 * a ceiling whose module is no longer recorded, or is gone, is left out and is stale.
 * Options (injectable for tests): `files` (repo-relative, class 4), `recordedFiles`
 * (default: recordedTypeIdFiles), `workspacePackages`.
 */
export function scanApplicationBorder(repoRoot = REPO_ROOT, options = {}) {
  const recordedFiles = options.recordedFiles ?? recordedTypeIdFiles(repoRoot);
  const files = options.files ?? listScanFiles(repoRoot);
  const ceilings = {};
  for (const rel of [...recordedFiles].sort()) {
    if (!isInScope(rel) || isExemptFile(rel)) continue;
    if (!existsSync(join(repoRoot, rel))) continue;
    ceilings[rel] = countTopLevelValueNames(readFileSync(join(repoRoot, rel), "utf8"), rel);
  }
  const workspacePackages = options.workspacePackages ?? workspacePackageNames(repoRoot);
  // Scan the worktree truth: a file deleted but still in the index is gone.
  const rels = [...new Set(files)].filter((rel) => isInScope(rel) && !isExemptFile(rel) && existsSync(join(repoRoot, rel))).sort();
  const { setup, roads } = scanSetup(repoRoot, rels, workspacePackages);
  return { ceilings, setup, roads, recordedFiles };
}

/**
 * The findings of the plain run over the ceilings. The floor must hold exactly the
 * KEYS of the derived set (scanApplicationBorder), whatever their counts, so a
 * module that measures 0 needs its key too:
 *   `missing` — a measured module with no ceiling key (a deleted ceiling whose
 *               module the core ledger still records, a renamed or a new module);
 *   `grown`   — a key in both whose count is above its ceiling;
 *   `stale`   — a key in both whose count is below its ceiling, or a ceiling key
 *               whose module is not measured (no longer recorded, gone, renamed away).
 * Every one fails the run.
 */
export function ceilingFindings(committedDoc, live) {
  const floor = sectionCounts(committedDoc, "ceilings");
  const measured = live.ceilings;
  const missing = [];
  const grown = [];
  const stale = [];
  for (const [k, c] of Object.entries(measured)) {
    if (!Object.hasOwn(floor, k)) missing.push(`${k} (no ceiling; the module measures ${c})`);
    else if (c > floor[k]) grown.push(`${k} (${floor[k]} -> ${c})`);
  }
  for (const [k, c] of Object.entries(floor)) {
    if (!Object.hasOwn(measured, k)) stale.push(`${k} (${c} -> not measured: no longer recorded under ${TYPE_ID_RULE}, or gone)`);
    else if (measured[k] < c) stale.push(`${k} (${c} -> ${measured[k]})`);
  }
  return { missing: missing.sort(), grown: grown.sort(), stale: stale.sort() };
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

/** Every section of a floor document other than `note` and SECTIONS: a `types` section is class 1,
 *  which the core/extension border ledger records (cinatra#4531), so a floor that carries one fails. */
export function sectionProblems(doc) {
  return Object.keys(doc ?? {})
    .filter((k) => k !== "note" && !SECTIONS.includes(k))
    .map((k) => `the floor carries the section "${k}", which this gate does not read (type ids are recorded by ${TYPE_ID_RULE})`)
    .sort();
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
 * Growth of `committed` against `base`, section by section: a new key (also at
 * count 0) or a raised count. A section the base floor does not hold yet is
 * introduced by this change and is not constrained. An invalid count on either
 * side fails.
 */
/**
 * The reading-born admission (`setup` only): a NEW key (absent from
 * `previousDoc`) whose file is byte-identical at the base. The code did not
 * change, only the gate's reading did; a key already on the previous floor is
 * never admitted to grow.
 */
function admittedGrowth(section, key, previousDoc, isUnchangedAtBase) {
  if (!ADMITTED_SECTIONS.has(section)) return false;
  if (Object.hasOwn(previousDoc?.[section] ?? {}, key)) return false;
  return isUnchangedAtBase(fileOfKey(key), key);
}

/** The key of a `diffGrown` entry (`<key> (<from> -> <to>)`). */
function keyOfGrownEntry(entry) {
  return entry.slice(0, entry.lastIndexOf(" ("));
}

export function baseGrowth(baseDoc, committedDoc, { isUnchangedAtBase = () => false } = {}) {
  const grown = [
    ...countProblems(baseDoc).map((p) => `base floor: ${p}`),
    ...countProblems(committedDoc).map((p) => `committed floor: ${p}`),
  ];
  for (const section of SECTIONS) {
    if (!holdsSection(baseDoc, section)) continue;
    const base = sectionCounts(baseDoc, section);
    const committed = sectionCounts(committedDoc, section);
    for (const entry of diffGrown(base, committed)) {
      if (!admittedGrowth(section, keyOfGrownEntry(entry), baseDoc, isUnchangedAtBase)) grown.push(`${section}: ${entry}`);
    }
    // A new key is growth even at count 0 (diffGrown sees no rise from an absent 0).
    for (const [k, c] of Object.entries(committed)) {
      if (c === 0 && !Object.hasOwn(base, k)) grown.push(`${section}: ${k} (new key at count 0)`);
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
 * grew against `committedDoc` (a new key, also at count 0, or a raised count),
 * except the reading-born admission (a new `setup` key whose file is unchanged
 * at the base); a section `committedDoc` does not hold yet is introduced. Existing owners are
 * kept; a new entry is written with owner UNASSIGNED.
 */
export function writeBaselineDoc(committedDoc, live, { isUnchangedAtBase = () => false } = {}) {
  if (committedDoc) {
    const invalid = countProblems(committedDoc);
    if (invalid.length) {
      throw new Error(`refusing to write over a floor with invalid counts:\n${invalid.map((p) => `  ! ${p}`).join("\n")}`);
    }
    const grown = [];
    for (const section of SECTIONS) {
      if (!holdsSection(committedDoc, section)) continue;
      const counts = live[section] ?? {};
      for (const entry of diffGrown(sectionCounts(committedDoc, section), counts)) {
        if (!admittedGrowth(section, keyOfGrownEntry(entry), committedDoc, isUnchangedAtBase)) grown.push(`${section}: ${entry}`);
      }
      // A new key is never written, also at count 0.
      for (const [k, c] of Object.entries(counts)) {
        if (c === 0 && !Object.hasOwn(committedDoc[section], k)) grown.push(`${section}: ${k} (new key at count 0)`);
      }
    }
    if (grown.length) {
      const err = new Error(
        `refusing to write a GROWN floor (shrink-only; move the code into the extension that owns it instead; a new ` +
          `setup key of a file unchanged since the base is admitted only with APPLICATION_BORDER_BASE set to the base branch):\n` +
          grown.map((g) => `  + ${g}`).join("\n"),
      );
      err.grown = grown;
      throw err;
    }
  }
  const doc = {
    note:
      "Application border floor (cinatra#3821): application code (src/ and packages/*/src) written for one artifact type, " +
      "agent or connector. ceilings = the top-level value declarations of each module that the core/extension " +
      "border ledger records under pack-type-id-in-core (class 3; the type ids themselves are recorded there once, " +
      "cinatra#4531); " +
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

function summarize(live) {
  return (
    `class 3: ${Object.keys(live.ceilings).length} ceiling(s) over the modules of ${live.recordedFiles.size} file(s) ` +
    `the core/extension border ledger records under ${TYPE_ID_RULE} (class 1 is recorded there, cinatra#4531); ` +
    `class 4: ${Object.keys(live.setup).length} setup-page entr(ies)`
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
  let live;
  try {
    live = scanApplicationBorder(REPO_ROOT);
  } catch (err) {
    console.error(`${TAG} scanner error: ${err?.message ?? String(err)}`);
    process.exit(2);
  }
  const committed = existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, "utf8")) : null;
  // Byte identity is read at the base reference only: without APPLICATION_BORDER_BASE
  // nothing is admitted (a file committed with a new crossing is identical at HEAD);
  // nor when the workspace packages the classification reads changed against the base.
  const { packagesChanged, isUnchangedAtBase } = baseAdmission(REPO_ROOT, baseRef, live.roads);

  if (args.includes("--write-baseline")) {
    let doc;
    try {
      doc = writeBaselineDoc(committed, live, { isUnchangedAtBase });
    } catch (err) {
      console.error(`${TAG} FAIL — ${err.message}`);
      if (packagesChanged && err.grown) console.error(`  (${PACKAGES_CHANGED_NOTE})`);
      process.exit(1);
    }
    writeFileSync(BASELINE_PATH, JSON.stringify(doc, null, 2) + "\n");
    const unassigned = ownerProblems(doc).length;
    console.log(`${TAG} floor written — ${summarize(live)}; ${unassigned} entr(ies) without an owner.`);
    return;
  }

  if (!committed) {
    console.error(`${TAG} FAIL — no floor at ${BASELINE_REL}. Run with --write-baseline first.`);
    process.exit(1);
  }
  const sections = sectionProblems(committed);
  if (sections.length) {
    console.error(`${TAG} FAIL — ${sections.length} unknown floor section(s):`);
    sections.forEach((e) => console.error(`  ! ${e}`));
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
        if (packagesChanged) console.error(`  (${PACKAGES_CHANGED_NOTE})`);
        process.exit(1);
      }
    }
  }

  let failed = false;
  const ceilings = ceilingFindings(committed, live);
  if (ceilings.missing.length) {
    failed = true;
    console.error(
      `${TAG} FAIL — ${ceilings.missing.length} MISSING ceiling(s): a module the core ledger records under ${TYPE_ID_RULE} ` +
        "has no ceiling key in the floor (a ceiling leaves the floor only when its module leaves that ledger or is gone):",
    );
    ceilings.missing.forEach((e) => console.error(`  + ${e}`));
  }
  for (const section of SECTIONS) {
    const grown = section === "ceilings" ? ceilings.grown : diffGrown(sectionCounts(committed, section), live[section]);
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
    const stale = section === "ceilings" ? ceilings.stale : diffShrunk(sectionCounts(committed, section), live[section]);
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

  console.log(`${TAG} OK — ${summarize(live)}; 0 missing, 0 new, 0 stale (shrink-only floor — cinatra#3821; see scripts/audit/extension-coupling-gates.md).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
