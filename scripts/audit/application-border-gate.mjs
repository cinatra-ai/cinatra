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
//     destructured name that is not a parameter, a catch variable and a global
//     are values the gate cannot tell, and give no finding. Cycle bookkeeping
//     only stops a cycle: a binding read as a bare value is still judged as a
//     JSX tag.
//     FORWARDED CONTENT (stage 3, cinatra#6004): a value in any of the positions
//     above that names a PARAMETER of a function of the module (a function
//     declaration, an arrow function or a function expression, wherever it
//     stands) is read where the module gives that parameter its value. The
//     parameter is a whole positional parameter (`body`, also optional
//     `body?`), a property of a destructured first-level pattern (`{ aside }`)
//     or a property read of a plain parameter (`p.body`, `p?.body`,
//     `p["body"]`); a leading TypeScript `this` parameter is erased and takes
//     no position. Every node the stage inspects is read through parentheses
//     and casts (the receiver and the key of `p.body` and `p["body"]`, the
//     callee of a call, a function held by a `const`, an attribute value, an
//     argument, an object member, a default). What the module gives it:
//       - its DEFAULTS, for EVERY function, also one written as the argument of
//         a call such as `memo(...)` or `forwardRef(...)` (a default that gives
//         application content to an SDK setup element is a crossing whoever
//         wraps it), by one rule for every shape: the property's default
//         (`{ aside = <Card /> }`), and the whole-parameter default
//         (`body = …`, `p = …`, `{ aside } = …`) read whole, or for a
//         property read its member;
//       - the uses of the function in the module, read only for a function
//         declaration or a function held directly by a `const` (a use of a
//         wrapped function names the call's result, not the function): at
//         every JSX use (an application wrapper component: its first parameter
//         is the props), the attribute of that prop name, and for `children`
//         also the nested children; at every direct call, the argument at the
//         parameter's position, or for a property its member.
//     A MEMBER of an object value is the LAST member written under that name
//     (a property or a shorthand property; a spread before or after it does
//     not hide it), in an object literal or a same-module `const` initialized
//     to one; a member only a spread or a computed key can give is not read.
//     A value written as absent (`undefined`, `void 0`, an empty JSX
//     expression) is no value: JavaScript applies the default. When the call
//     reading (stage 2) reads the function, only that call is its use and the
//     defaults apply in that call as JavaScript applies them (an absent
//     argument takes the whole default, an absent member the property's
//     default), so a default that names another parameter (`(a, b = a)`) reads
//     that call's value; otherwise each default is read once on its own. A
//     value given at a use that is itself a parameter of the function around
//     it is followed the same way (a chain of wrappers inside the module).
//     Each use site, or default, whose value contains an application element
//     is ONE CROSSING. The reading as a table is in
//     scripts/audit/extension-coupling-gates.md (class 4, stage 3).
//     Every JavaScript file is read with JSX, as Next's build reads it.
//     Nothing else is a finding.
//     Key `<file> :: setup :: <SDK export name>`, with its count: one for each
//     element given application content in place, plus one for each use site
//     or default of the module that gives an element application content
//     through a forwarded parameter (a second ordinary use of a wrapper raises
//     the count).
//     NEXT STAGE (not read): a forwarded parameter whose function is used in
//     ANOTHER module (an exported component; bindings followed across files:
//     the schema-config form's status column, the generic form's `aside`
//     given by its setup shape, cinatra#5468); any other value that is not a
//     JSX element (strings, numbers, calls of imported functions such as a
//     factory, imported values, string concatenation); an awaited call;
//     `createElement` calls; a component passed as a prop and drawn as a tag
//     (`<Body />` where `Body` is a parameter); a setup page drawn without the
//     SDK modules.
//     STATED LIMITS: of a forwarded parameter, these are not read: a whole
//     parameter at a JSX use (it is the props object) and so its nested
//     children; a rest parameter or a parameter after one; a nested
//     destructuring pattern; a property read two levels deep (`p.a.body`);
//     the USES of a function wrapped in a call (`memo(...)`, `forwardRef(...)`;
//     its defaults are read); a spread attribute or a spread argument at a use
//     site; a use through an alias of the function; a member only a spread or
//     a computed key gives; the member of an object value that is neither an
//     object literal nor a same-module `const` of one (a call, a parameter of
//     the caller); a value that is undefined only at run time (only
//     `undefined` and `void` written as such are absent); and, outside the
//     call reading, another parameter a default names (`(a, b = a)`): there
//     the default is read once on its own, not per use, so that parameter has
//     no value.
//     Of a call, only a direct call of a function declaration
//     or a `const` arrow function of the module is read: a `const` function
//     expression, a function reached through an alias or held in a property
//     or a parameter, and an array method (`.map`, `.flatMap`, `[].concat`)
//     are not; a call that leads back into a function already on the call
//     path (recursion) gives no finding from that edge (a call inside a
//     returned value is not read: the reading is one level deep); an alias of an SDK
//     component (`const Page = ConnectorSetupPage`), spread attributes, a dynamic import or require of
//     the SDK modules, a setup page drawn without the SDK modules (next stage), a `let` or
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
// because then only a wider reading of the gate can make it appear, while a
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
import { join, dirname, relative } from "node:path";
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

const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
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
  // One forwarded-parameter object per parameter and prop name, for the same reason.
  const forwards = new Map();
  const valueDeclarationsOf = (identifier) => {
    const parent = identifier.parent;
    const symbol =
      parent && ts.isShorthandPropertyAssignment(parent) && parent.name === identifier
        ? checker.getShorthandAssignmentValueSymbol(parent)
        : checker.getSymbolAtLocation(identifier);
    return (symbol?.declarations ?? []).filter((d) => !isTypeOnlyDeclaration(d));
  };
  const forwardOf = (parameter, propName, propertyDefault) => {
    const fn = parameter.parent;
    if (!fn || !(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return null;
    // A leading TypeScript `this` parameter is erased: it takes no argument and no position.
    const own = ownParameters(fn);
    const index = own.indexOf(parameter);
    if (index < 0 || own.slice(0, index + 1).some((p) => p.dotDotDotToken)) return null;
    const key = `${parameter.pos}|${propName ?? ""}|${propertyDefault?.pos ?? ""}`;
    if (!forwards.has(key)) {
      forwards.set(key, { fn, index, propName, propertyDefault, wholeDefault: parameter.initializer ?? null });
    }
    return forwards.get(key);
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
     * The parameter a content value names, or null (stage 3, the forwarded
     * reading): a whole parameter (`body`, positional), a property of a
     * destructured first-level pattern (`{ aside }`, prop `aside`) or a
     * property read of a plain parameter (`p.body`, `p?.body`, `p["body"]`,
     * prop `body`), of a function declaration, an arrow function or a
     * function expression wherever it stands (also as the argument of a call
     * such as `memo(...)`). A leading TypeScript `this` parameter is skipped.
     * The receiver of `p.body` and `p["body"]`, and the key of `p["body"]`,
     * are read through parentheses and casts (`(p as Props).body`, `p!.body`).
     * Returns { fn, index, propName, propertyDefault, wholeDefault }:
     * `propName` is null for a whole parameter; `propertyDefault` is the
     * default of a destructured property (`{ body = … }`); `wholeDefault` is
     * the default of the whole parameter (`p = …`, `{ body } = …`).
     */
    parameterOf(node) {
      if (ts.isIdentifier(node)) {
        const decls = valueDeclarationsOf(node);
        if (decls.length !== 1) return null;
        const decl = decls[0];
        if (ts.isParameter(decl) && ts.isIdentifier(decl.name) && !decl.dotDotDotToken) {
          return forwardOf(decl, null, null);
        }
        if (
          ts.isBindingElement(decl) &&
          !decl.dotDotDotToken &&
          ts.isObjectBindingPattern(decl.parent) &&
          ts.isParameter(decl.parent.parent)
        ) {
          const key = decl.propertyName ?? decl.name;
          if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) return null;
          return forwardOf(decl.parent.parent, key.text, decl.initializer ?? null);
        }
        return null;
      }
      // `p.body`, `p?.body` and `p["body"]` of a plain parameter, the receiver
      // and the key read through parentheses and casts.
      const elementKey = ts.isElementAccessExpression(node) ? unwrapExpression(node.argumentExpression) : null;
      const propertyName = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : elementKey && ts.isStringLiteralLike(elementKey)
          ? elementKey.text
          : null;
      const receiver = propertyName !== null ? unwrapExpression(node.expression) : null;
      if (receiver && ts.isIdentifier(receiver)) {
        const decls = valueDeclarationsOf(receiver);
        if (decls.length !== 1) return null;
        const decl = decls[0];
        if (ts.isParameter(decl) && ts.isIdentifier(decl.name) && !decl.dotDotDotToken) {
          return forwardOf(decl, propertyName, null);
        }
      }
      return null;
    },
  };
}

/** The parameters of a function that take arguments: a leading TypeScript `this` parameter is erased. */
function ownParameters(fn) {
  const params = fn.parameters;
  const first = params[0];
  return first && ts.isIdentifier(first.name) && first.name.text === "this"
    ? params.slice(1)
    : params;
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
 * (`packagesChanged`). Without a reference nothing is admitted.
 */
export function baseAdmission(repoRoot, ref) {
  if (!ref) return { packagesChanged: false, isUnchangedAtBase: () => false };
  if (!workspacePackagesUnchangedAtRef(repoRoot, ref)) return { packagesChanged: true, isUnchangedAtBase: () => false };
  return { packagesChanged: false, isUnchangedAtBase: (rel) => fileUnchangedAtRef(repoRoot, ref, rel) };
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
  ctx.readingCall = { fn, call };
  try {
    return withBoundUse(ctx, fn, call, () => anyContains(ownReturnedValues(fn), ctx, seen));
  } finally {
    ctx.readingCall = null;
  }
}

/**
 * Does any of `values` contain an application element? Every value is read
 * (no short cut), so the forwarded reading records each use site it reaches.
 */
function anyContains(values, ctx, seen) {
  let found = false;
  for (const value of values) if (containsApplicationElement(value, ctx, seen)) found = true;
  return found;
}

/** The JSX elements (opening and self-closing) and calls of one module: the places a function of it is used. */
function useSitesOfModule(sf) {
  const sites = [];
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node) || ts.isCallExpression(node)) sites.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return sites;
}

/** Does `name` (a JSX tag or a callee) resolve in the module to the function `fn`? */
function namesFunction(name, fn, ctx) {
  const expr = unwrapExpression(name);
  if (!expr || !ts.isIdentifier(expr)) return false;
  return (ctx.bindings.get(expr) ?? []).some(
    (entry) =>
      (entry.kind === "declared" && entry.node === fn) ||
      (entry.kind === "variable" && unwrapExpression(entry.initializer) === fn),
  );
}

/**
 * The member `name` of an object value, read through parentheses, casts and
 * same-module constants: `{ value }` for the LAST member written under that
 * name (a property or a shorthand property; a spread before or after it does
 * not hide it), `{ absent: true }` when the literal writes no such member (or
 * writes it as `undefined` or `void`) and holds no spread or computed key,
 * and `{ unknown: true }` otherwise (a member only a spread or a computed key
 * can give, a method or accessor, a value that is not an object literal or a
 * constant of one, such as a call).
 */
function objectMemberOf(node, name, ctx, seen) {
  const expr = unwrapExpression(node);
  if (!expr) return { unknown: true };
  if (ts.isObjectLiteralExpression(expr)) {
    let open = false;
    for (let i = expr.properties.length - 1; i >= 0; i--) {
      const prop = expr.properties[i];
      const key = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) ? prop.name.text : null;
      if (key === null) {
        open = true;
        continue;
      }
      if (key !== name) continue;
      if (ts.isPropertyAssignment(prop)) return isAbsentValue(prop.initializer) ? { absent: true } : { value: prop.initializer };
      if (ts.isShorthandPropertyAssignment(prop)) return { value: prop.name };
      return { unknown: true };
    }
    return open ? { unknown: true } : { absent: true };
  }
  if (ts.isIdentifier(expr)) {
    const entry = (ctx.bindings.get(expr) ?? []).find((e) => e.kind === "variable" && e.initializer);
    if (!entry) return { unknown: true };
    let member = { unknown: true };
    followOnce(seen, entry, () => {
      member = objectMemberOf(entry.initializer, name, ctx, seen);
      return false;
    });
    return member;
  }
  return { unknown: true };
}

/**
 * The values one use site gives a forwarded parameter. At a JSX use of the
 * function (its first parameter is the props): the attribute of that prop
 * name, and for `children` also the nested children. At a direct call: the
 * argument at the parameter's position, or for a prop its member
 * (objectMemberOf). A value written as absent is no value. When `bound` (the
 * call reading reads this very use), the defaults apply as JavaScript applies
 * them: an absent argument takes the whole-parameter default (for a prop,
 * that default's member), and an absent member takes the property's default.
 * Unbound, the defaults are read once on their own (readForwardedParameter).
 * A spread argument at or before the position gives nothing (its position
 * cannot be told).
 */
function valuesAtUseSite(site, forward, ctx, seen, bound) {
  if (ts.isCallExpression(site)) {
    const args = site.arguments.slice(0, forward.index + 1);
    if (args.some((a) => ts.isSpreadElement(a))) return [];
    const arg = args[forward.index];
    const given = Boolean(arg) && !isAbsentValue(arg);
    if (forward.propName === null) {
      if (given) return [arg];
      return bound && forward.wholeDefault ? [forward.wholeDefault] : [];
    }
    const object = given ? arg : bound ? forward.wholeDefault : null;
    if (!object) return bound && forward.propertyDefault ? [forward.propertyDefault] : [];
    const member = objectMemberOf(object, forward.propName, ctx, seen);
    if (member.value) return [member.value];
    return member.absent && bound && forward.propertyDefault ? [forward.propertyDefault] : [];
  }
  if (forward.index !== 0 || forward.propName === null) return [];
  const values = [];
  for (const attribute of site.attributes.properties) {
    if (
      ts.isJsxAttribute(attribute) &&
      ts.isIdentifier(attribute.name) &&
      attribute.name.text === forward.propName &&
      attribute.initializer &&
      !isAbsentValue(attribute.initializer)
    ) {
      values.push(attribute.initializer);
    }
  }
  if (forward.propName === "children" && ts.isJsxOpeningElement(site)) values.push(...site.parent.children);
  return values;
}

/**
 * Is a given value written as an absent one: the identifier `undefined`, a
 * `void` expression (`void 0`) or an empty JSX expression? JavaScript then
 * applies the parameter's default, as for an argument that is not given. A
 * value that is undefined only at run time is not told (stated limit).
 */
function isAbsentValue(node) {
  if (ts.isJsxExpression(node) && !node.expression) return true;
  const expr = unwrapExpression(ts.isJsxExpression(node) ? node.expression : node);
  if (!expr) return true;
  return (ts.isIdentifier(expr) && expr.text === "undefined") || ts.isVoidExpression(expr);
}

/** Read `read()` with the function `fn` bound to one use `site` (null: no use, so its parameters have no value). */
function withBoundUse(ctx, fn, site, read) {
  ctx.bound ??= new Map();
  const had = ctx.bound.has(fn);
  const before = ctx.bound.get(fn);
  ctx.bound.set(fn, site);
  try {
    return read();
  } finally {
    if (had) ctx.bound.set(fn, before);
    else ctx.bound.delete(fn);
  }
}

/**
 * The forwarded reading (stage 3): a content value that names a parameter of
 * a function of the module is read where the MODULE gives that parameter its
 * value: its defaults, and every use of the function in the module (a JSX use
 * or a direct call; valuesAtUseSite). The defaults are read for every
 * function, also one written as the argument of a call such as `memo(...)`:
 * the property's default (`{ body = … }`), and the whole-parameter default
 * (`p = …`, `{ body } = …`) whole, or for a prop its member (objectMemberOf).
 * The uses are read only of a function declaration or of a function held
 * directly by a `const` (namesFunction). When the function is bound to one use
 * (the call reading reads that call), only that use gives it values, and an
 * absent value there (not given, `undefined`, `void 0`) takes the defaults in
 * that use, so a default that names another parameter reads that use's value.
 * Unbound, the defaults are read once on their own, bound to no use: another
 * parameter a default names has no value there. Each use site (or default) whose value contains an
 * application element is recorded in `ctx.sites`, one crossing each; a value
 * that is itself a parameter of the function around it is followed the same
 * way (a chain of wrappers). The value of the parameter is never direct
 * content: this returns false.
 */
function readForwardedParameter(expr, ctx, seen) {
  if (!ctx.sites || !ctx.bindings.parameterOf) return false;
  const forward = ctx.bindings.parameterOf(expr);
  if (!forward) return false;
  ctx.bound ??= new Map();
  followOnce(seen, forward, () => {
    const give = (site, value) => {
      if (containsApplicationElement(value, ctx, seen)) ctx.sites.add(site);
    };
    if (ctx.bound.has(forward.fn)) {
      const site = ctx.bound.get(forward.fn);
      if (!site) return false;
      for (const value of valuesAtUseSite(site, forward, ctx, seen, true)) give(site, value);
      return false;
    }
    withBoundUse(ctx, forward.fn, null, () => {
      if (forward.propertyDefault) give(forward.propertyDefault, forward.propertyDefault);
      if (forward.wholeDefault && forward.propName === null) give(forward.wholeDefault, forward.wholeDefault);
      if (forward.wholeDefault && forward.propName !== null) {
        const member = objectMemberOf(forward.wholeDefault, forward.propName, ctx, seen);
        if (member.value) give(member.value, member.value);
      }
    });
    ctx.useSites ??= useSitesOfModule(forward.fn.getSourceFile());
    for (const site of ctx.useSites) {
      const name = ts.isCallExpression(site) ? site.expression : site.tagName;
      if (!namesFunction(name, forward.fn, ctx)) continue;
      for (const value of valuesAtUseSite(site, forward, ctx, seen, false)) give(site, value);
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
    if (entries.length === 0) return readForwardedParameter(expr, ctx, seen);
    return entries.some(
      (entry) =>
        entry.kind === "variable" &&
        Boolean(entry.initializer) &&
        followOnce(seen, entry, () => containsApplicationElement(entry.initializer, ctx, seen)),
    );
  }
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) return readForwardedParameter(expr, ctx, seen);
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

/** Class 4 elements in one module that the application gives setup content, as Map<SDK export, count>. */
export function setupPageMounts(rel, text, { workspacePackages = new Set() } = {}) {
  const found = new Map();
  if (!CONNECTOR_SETUP_PAGE_MODULES.some((specifier) => text.includes(specifier))) return found;
  const sf = parse(rel, text);
  const bindings = moduleBindings(sf);
  const ctx = { bindings, workspacePackages, readingCall: null, sites: null, useSites: null, bound: new Map() };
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
        // each use site of the module that gives content through a forwarded
        // parameter (stage 3).
        ctx.sites = new Set();
        const direct = anyContains(values, ctx, new Set());
        const crossings = (direct ? 1 : 0) + ctx.sites.size;
        ctx.sites = null;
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
 * { ceilings: {file: count}, setup: {key: count}, recordedFiles }. THE SET OF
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
  const setup = {};
  for (const rel of [...recordedFiles].sort()) {
    if (!isInScope(rel) || isExemptFile(rel)) continue;
    if (!existsSync(join(repoRoot, rel))) continue;
    ceilings[rel] = countTopLevelValueNames(readFileSync(join(repoRoot, rel), "utf8"), rel);
  }
  const workspacePackages = options.workspacePackages ?? workspacePackageNames(repoRoot);
  for (const rel of [...files].sort()) {
    if (!isInScope(rel) || isExemptFile(rel)) continue;
    // Scan the worktree truth: a file deleted but still in the index is gone.
    if (!existsSync(join(repoRoot, rel))) continue;
    const text = readFileSync(join(repoRoot, rel), "utf8");
    for (const [name, n] of setupPageMounts(rel, text, { workspacePackages })) setup[`${rel} :: setup :: ${name}`] = n;
  }
  return { ceilings, setup, recordedFiles };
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
  return isUnchangedAtBase(fileOfKey(key));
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
  const { packagesChanged, isUnchangedAtBase } = baseAdmission(REPO_ROOT, baseRef);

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
