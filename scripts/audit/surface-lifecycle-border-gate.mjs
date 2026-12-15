#!/usr/bin/env node
// Surface / lifecycle border check (cinatra#5941, stage 1; epic cinatra#5056).
//
// THE RULE. The lifecycle is core's: a closed set of card kinds
// (`LIFECYCLE_CARD_KINDS`) and moments (`LIFECYCLE_MOMENTS`) in
// packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts. A surface
// of step data (the choice or form surface an agent's flow declares) fills only
// the body of the agent input card (`agent_hitl_screen`), at the moment the
// agent pauses to ask (`hitl`): a mid-run step or a setup question. A pause of
// another lifecycle class (a context ask, an artifact review, a host-inserted
// publish gate) keeps core's card. Core's ruling answers it:
// `pauseMayCarryStepSurface` (packages/agents/src/hitl-gate-submit.ts), with a
// ruling for every card kind and every moment.
//
// BY CONSTRUCTION. The surface adapter is built with the ruling (a required
// constructor parameter) and asks it, with the facts the run hands
// `onInterrupt`, before every path that publishes a surface of step data. The
// shared mount takes the pause's facts (a required prop) and asks the ruling
// before it draws. So no call site can publish or draw for a ruled-out pause,
// whatever its shape, and this check reads only what construction cannot give.
// The full statement, with its limits, is in surface-lifecycle-border.md.
//
// WHAT IT READS AND REFUSES (core only; no extension, no word list, no list).
//   R1 The closed sets (the string elements of the two array literals) and the
//      ruling (the property names of `STEP_SURFACE_CARD_RULING` and
//      `STEP_SURFACE_MOMENT_RULING`, and the body of the ruling function):
//      refused when a kind or moment has no ruling, a ruling names one the set
//      does not hold, or the function reads neither ruling.
//   R2 The adapter, one file (packages/agent-ui-protocol/src/a2ui-adapter.ts),
//      read with the parser, four plain facts that do not depend on how a
//      guard is written: (a) the constructor takes a parameter typed
//      `StepSurfaceRuling`, and its default, if any, is a function of the file
//      that returns false; (b) the publish callback (the constructor parameter
//      typed as a function of one `A2UiMessage`) is called in exactly one
//      method of the class, the publishing function; (c) that function's first
//      statement is the one fixed form `if (<answer> !== true && <answer> !==
//      RUN_FRAME) return;` on its first parameter; (d) no call hands that
//      function a literal `true`, and no call inside `onInterrupt` hands it the
//      run's own frame.
//   R3 Every `new A2UiAdapter(…)` in production (`.ts`/`.tsx` under `src/` and
//      `packages/*/src/`, tests left out) must pass, as its ruling (the last,
//      sixth argument), core's function: an identifier or a namespace member
//      that resolves, through the file's imports, the modules' re-exports and
//      tsconfig's paths, to the function declared in hitl-gate-submit.ts.
//   R4 The mount, one file (packages/agents/src/agent-hitl-screen-card.tsx):
//      `GateSurfaceMount` must take a required prop `pause` and return before
//      it draws when the ruling, called with that prop, says no.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const GATE = "surface-lifecycle-border";
export const LIFECYCLE_REL = "packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts";
export const RULING_REL = "packages/agents/src/hitl-gate-submit.ts";
export const ADAPTER_REL = "packages/agent-ui-protocol/src/a2ui-adapter.ts";
export const CARD_REL = "packages/agents/src/agent-hitl-screen-card.tsx";
export const TSCONFIG_REL = "tsconfig.json";
export const FUNCTION_NAME = "pauseMayCarryStepSurface";
export const RULING_TYPE = "StepSurfaceRuling";
export const CARD_RULING = "STEP_SURFACE_CARD_RULING";
export const MOMENT_RULING = "STEP_SURFACE_MOMENT_RULING";
/** The position of the ruling among the adapter's constructor arguments (the last one). */
export const RULING_ARGUMENT = 5;
/** The name of the run's own frame in the adapter, the one answer that is not the ruling's. */
const RUN_FRAME = "RUN_FRAME";

const CODE_FILE_RE = /\.(?:ts|tsx)$/;
const DECLARATION_RE = /\.d\.ts$/;
const TEST_PATH_RE =
  /(?:\.(?:test|spec)\.tsx?$|(?:^|\/)(?:__tests__|__fixtures__|__mocks__|__stubs__|tests?|mocks?|fixtures?)\/)/;

/** Is the repo-relative path a production file the check reads? */
export function isScanFile(rel) {
  if (!CODE_FILE_RE.test(rel) || DECLARATION_RE.test(rel)) return false;
  if (!(rel.startsWith("src/") || /^packages\/[^/]+\/src\//.test(rel))) return false;
  if (rel.split("/").some((p) => p === "node_modules" || p === ".next" || p === "dist")) return false;
  return !TEST_PATH_RE.test(rel);
}

/** The repository's files as a map of path to text: git's view of `src/` and `packages/`, and tsconfig.json. */
export function readTree(repoRoot = REPO_ROOT) {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src/", "packages/"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  const tree = new Map();
  for (const rel of [...files, TSCONFIG_REL]) {
    if (rel !== TSCONFIG_REL && rel !== LIFECYCLE_REL && !isScanFile(rel)) continue;
    const abs = join(repoRoot, rel);
    if (existsSync(abs)) tree.set(rel, readFileSync(abs, "utf8"));
  }
  return tree;
}

const parsed = new Map();
function parse(rel, text) {
  const key = `${rel}\0${text.length}\0${text.slice(0, 64)}`;
  const hit = parsed.get(rel);
  if (hit && hit.key === key && hit.text === text) return hit.sf;
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  parsed.set(rel, { key, text, sf });
  return sf;
}

function visit(node, fn) {
  fn(node);
  ts.forEachChild(node, (child) => visit(child, fn));
}

const unwrap = (e) => {
  let x = e;
  while (x && (ts.isAsExpression(x) || ts.isSatisfiesExpression(x) || ts.isParenthesizedExpression(x) || ts.isNonNullExpression(x))) x = x.expression;
  return x;
};

/** The initializer of the top-level `const <name> = …` of a file, unwrapped. */
function constInitializer(sf, name) {
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return unwrap(d.initializer);
    }
  }
  return null;
}

function stringElements(sf, name) {
  const init = constInitializer(sf, name);
  if (!init || !ts.isArrayLiteralExpression(init)) return null;
  return init.elements.filter((e) => ts.isStringLiteralLike(e)).map((e) => e.text);
}

function propertyNames(sf, name) {
  const init = constInitializer(sf, name);
  if (!init || !ts.isObjectLiteralExpression(init)) return null;
  return init.properties
    .filter((p) => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)))
    .map((p) => p.name.text);
}

const where = (sf, node) => `${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;

// ---------------------------------------------------------------------------
// Module resolution with the parser (R3): relative paths and tsconfig's paths.
// ---------------------------------------------------------------------------

function readPaths(tree) {
  const text = tree.get(TSCONFIG_REL);
  if (text === undefined) return {};
  const json = ts.parseConfigFileTextToJson(TSCONFIG_REL, text);
  return json.config?.compilerOptions?.paths ?? {};
}

function withExtension(tree, base) {
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (tree.has(candidate)) return candidate;
  }
  return null;
}

function resolveSpecifier(tree, paths, fromRel, spec) {
  if (spec.startsWith(".")) return withExtension(tree, posix.normalize(posix.join(posix.dirname(fromRel), spec)));
  for (const [key, targets] of Object.entries(paths)) {
    const star = key.indexOf("*");
    let rest = null;
    if (star < 0 && key === spec) rest = "";
    else if (star >= 0 && spec.startsWith(key.slice(0, star)) && spec.endsWith(key.slice(star + 1))) rest = spec.slice(star, spec.length - (key.length - star - 1));
    if (rest === null) continue;
    for (const target of targets) {
      // A tsconfig target holds at most one `*`; every one is put back, as tsc does.
      const found = withExtension(tree, posix.normalize(target.split("*").join(rest)).replace(/^\.\//, ""));
      if (found) return found;
    }
  }
  return null;
}

/** Where an exported name of a module is declared: `{ rel, name }`, following re-exports. */
function resolveExport(tree, paths, rel, name, seen = new Set()) {
  const key = `${rel}#${name}`;
  if (seen.has(key)) return null;
  seen.add(key);
  const text = tree.get(rel);
  if (text === undefined) return null;
  const sf = parse(rel, text);
  for (const st of sf.statements) {
    const exported = ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && ts.isFunctionDeclaration(st) && st.name?.text === name) return { rel, name };
    if (exported && ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)) return { rel, name };
    if (ts.isExportDeclaration(st)) {
      const target = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? resolveSpecifier(tree, paths, rel, st.moduleSpecifier.text) : null;
      if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          if (el.name.text !== name) continue;
          const local = el.propertyName?.text ?? el.name.text;
          return target ? resolveExport(tree, paths, target, local, seen) : resolveLocal(tree, paths, rel, local, seen);
        }
      } else if (!st.exportClause && target) {
        const found = resolveExport(tree, paths, target, name, seen);
        if (found) return found;
      }
    }
  }
  return null;
}

/** Where a name used in a file is declared: a declaration of the file or an import of it. */
function resolveLocal(tree, paths, rel, name, seen = new Set()) {
  const text = tree.get(rel);
  if (text === undefined) return null;
  const sf = parse(rel, text);
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name?.text === name) return { rel, name };
    if (ts.isImportDeclaration(st) && st.importClause && ts.isStringLiteral(st.moduleSpecifier)) {
      const bindings = st.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (el.name.text !== name) continue;
          const target = resolveSpecifier(tree, paths, rel, st.moduleSpecifier.text);
          return target ? resolveExport(tree, paths, target, el.propertyName?.text ?? name, seen) : null;
        }
      }
    }
  }
  return null;
}

/** Does the expression name core's ruling function (an identifier or a namespace import's member)? */
function namesCoreRuling(tree, paths, rel, sf, expr) {
  const e = unwrap(expr);
  let found = null;
  if (ts.isIdentifier(e)) found = resolveLocal(tree, paths, rel, e.text);
  else if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause?.namedBindings || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const nb = st.importClause.namedBindings;
      if (ts.isNamespaceImport(nb) && nb.name.text === e.expression.text) {
        const target = resolveSpecifier(tree, paths, rel, st.moduleSpecifier.text);
        if (target) found = resolveExport(tree, paths, target, e.name.text);
      }
    }
  }
  return found !== null && found.rel === RULING_REL && found.name === FUNCTION_NAME;
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

const normalized = (node, sf) => node.getText(sf).replace(/\s+/g, " ").trim();

function checkAdapter(tree, refusals) {
  const text = tree.get(ADAPTER_REL);
  if (text === undefined) return refusals.push(`R2 ${ADAPTER_REL} is not in the tree: the adapter cannot be read`);
  const sf = parse(ADAPTER_REL, text);
  let cls = null;
  visit(sf, (n) => {
    if (ts.isClassDeclaration(n) && n.name?.text === "A2UiAdapter") cls = n;
  });
  if (cls === null) return refusals.push(`R2 ${ADAPTER_REL} declares no class A2UiAdapter`);
  const ctor = cls.members.find((m) => ts.isConstructorDeclaration(m));
  if (!ctor) return refusals.push(`R2 ${where(sf, cls)} the adapter has no constructor`);
  const paramOfType = (typeText) =>
    ctor.parameters.find((p) => p.type && ts.isTypeReferenceNode(p.type) && p.type.typeName.getText(sf) === typeText && ts.isIdentifier(p.name));
  // (a) The ruling: a constructor parameter typed StepSurfaceRuling whose
  // default, when it has one, is a function of this file that refuses.
  const ruling = paramOfType(RULING_TYPE);
  if (!ruling) return refusals.push(`R2 ${where(sf, cls)} the adapter's constructor takes no ruling (${RULING_TYPE})`);
  if (ruling.questionToken) refusals.push(`R2 ${where(sf, ruling)} the adapter's ruling may be left out without a default that refuses`);
  if (ruling.initializer) {
    const init = unwrap(ruling.initializer);
    const fn = ts.isIdentifier(init) ? sf.statements.find((st) => ts.isFunctionDeclaration(st) && st.name?.text === init.text) : null;
    const refuses = fn?.body?.statements.length === 1 && ts.isReturnStatement(fn.body.statements[0]) && fn.body.statements[0].expression?.kind === ts.SyntaxKind.FalseKeyword;
    if (!refuses) refusals.push(`R2 ${where(sf, ruling)} the adapter's ruling defaults to something other than a function of this file that returns false`);
  }
  // (b) The publish callback: the constructor parameter whose type is a
  // function of one A2UiMessage. It is called in exactly one method.
  const publishParam = ctor.parameters.find(
    (p) => ts.isIdentifier(p.name) && p.type && ts.isFunctionTypeNode(p.type) && p.type.parameters[0]?.type?.getText(sf) === "A2UiMessage",
  );
  if (!publishParam) return refusals.push(`R2 ${where(sf, ctor)} the adapter's constructor takes no publish callback`);
  const publishName = publishParam.name.text;
  const owners = new Map();
  visit(cls, (m) => {
    if (!ts.isCallExpression(m)) return;
    const c = unwrap(m.expression);
    if (!(ts.isPropertyAccessExpression(c) && c.expression.kind === ts.SyntaxKind.ThisKeyword && c.name.text === publishName)) return;
    let owner = m.parent;
    while (owner && !(ts.isMethodDeclaration(owner) || ts.isConstructorDeclaration(owner) || ts.isGetAccessor(owner) || ts.isSetAccessor(owner) || ts.isPropertyDeclaration(owner))) owner = owner.parent;
    const name = owner && ts.isMethodDeclaration(owner) && ts.isIdentifier(owner.name) ? owner.name.text : `(${owner ? ts.SyntaxKind[owner.kind] : "class"})`;
    if (!owners.has(name)) owners.set(name, { owner, at: m });
  });
  if (owners.size !== 1) {
    const where_ = [...owners.values()].map(({ at }) => where(sf, at)).join(", ");
    return refusals.push(`R2 ${ADAPTER_REL} the publish callback is called in ${owners.size} function(s) (${where_}): it must be called in exactly one publishing function`);
  }
  const [[emitName, { owner: emit }]] = [...owners.entries()];
  // (c) That function tests the ruling's answer first, in the one fixed form:
  //     if (<answer> !== true && <answer> !== RUN_FRAME) return;
  const answerParam = emit && ts.isMethodDeclaration(emit) ? emit.parameters[0] : null;
  const answer = answerParam && ts.isIdentifier(answerParam.name) ? answerParam.name.text : null;
  const first = emit?.body?.statements[0];
  const fixed =
    answer !== null &&
    first !== undefined &&
    ts.isIfStatement(first) &&
    !first.elseStatement &&
    normalized(first.expression, sf) === `${answer} !== true && ${answer} !== ${RUN_FRAME}` &&
    (ts.isReturnStatement(first.thenStatement) || (ts.isBlock(first.thenStatement) && first.thenStatement.statements.length === 1 && ts.isReturnStatement(first.thenStatement.statements[0])));
  if (!fixed) refusals.push(`R2 ${emit ? where(sf, emit) : ADAPTER_REL} the publishing function ${emitName} does not first refuse an answer that is not the ruling's yes (if (answer !== true && answer !== ${RUN_FRAME}) return;)`);
  // (d) No call hands it a yes the ruling did not give: a literal true, or the
  // run's own frame on a pause (inside onInterrupt).
  visit(cls, (m) => {
    if (!ts.isCallExpression(m)) return;
    const c = unwrap(m.expression);
    if (!(ts.isPropertyAccessExpression(c) && c.expression.kind === ts.SyntaxKind.ThisKeyword && c.name.text === emitName)) return;
    const arg = m.arguments[0] ? unwrap(m.arguments[0]) : null;
    if (arg && arg.kind === ts.SyntaxKind.TrueKeyword) refusals.push(`R2 ${where(sf, m)} a surface is handed to ${emitName} with a literal yes, not the ruling's answer`);
    let inInterrupt = false;
    for (let p = m.parent; p; p = p.parent) if (ts.isMethodDeclaration(p) && ts.isIdentifier(p.name) && p.name.text === "onInterrupt") inInterrupt = true;
    if (inInterrupt && arg && ts.isIdentifier(arg) && arg.text === RUN_FRAME) refusals.push(`R2 ${where(sf, m)} a pause's surface is handed to ${emitName} as the run's own frame`);
  });
}

function checkConstructions(tree, refusals) {
  const paths = readPaths(tree);
  for (const [rel, text] of [...tree.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!isScanFile(rel) || !/\bA2UiAdapter\b/.test(text)) continue;
    const sf = parse(rel, text);
    visit(sf, (n) => {
      if (!ts.isNewExpression(n)) return;
      const callee = unwrap(n.expression);
      const named = (ts.isIdentifier(callee) && callee.text === "A2UiAdapter") || (ts.isPropertyAccessExpression(callee) && callee.name.text === "A2UiAdapter");
      if (!named) return;
      const ruling = n.arguments?.[RULING_ARGUMENT];
      if (!ruling || !namesCoreRuling(tree, paths, rel, sf, ruling)) {
        refusals.push(`R3 ${where(sf, n)} an A2UiAdapter is built without core's ruling (${FUNCTION_NAME} of ${RULING_REL})`);
      }
    });
  }
}

function checkMount(tree, refusals) {
  const text = tree.get(CARD_REL);
  if (text === undefined) return refusals.push(`R4 ${CARD_REL} is not in the tree: the mount cannot be read`);
  const sf = parse(CARD_REL, text);
  let fn = null;
  visit(sf, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === "GateSurfaceMount") fn = n;
  });
  if (fn === null || !fn.body) return refusals.push(`R4 ${CARD_REL} declares no function GateSurfaceMount`);
  const props = fn.parameters[0];
  const member = props?.type && ts.isTypeLiteralNode(props.type) ? props.type.members.find((m) => ts.isPropertySignature(m) && m.name.getText(sf) === "pause") : null;
  if (!member) return refusals.push(`R4 ${where(sf, fn)} GateSurfaceMount takes no prop pause`);
  if (member.questionToken) refusals.push(`R4 ${where(sf, member)} GateSurfaceMount's prop pause is optional`);
  const asks = fn.body.statements.some(
    (st) =>
      ts.isIfStatement(st) &&
      ts.isPrefixUnaryExpression(st.expression) &&
      st.expression.operator === ts.SyntaxKind.ExclamationToken &&
      ts.isCallExpression(unwrap(st.expression.operand)) &&
      unwrap(unwrap(st.expression.operand).expression).getText(sf) === FUNCTION_NAME &&
      unwrap(st.expression.operand).arguments.some((a) => unwrap(a).getText(sf) === "pause") &&
      (ts.isReturnStatement(st.thenStatement) || (ts.isBlock(st.thenStatement) && st.thenStatement.statements.some((s) => ts.isReturnStatement(s)))),
  );
  if (!asks) refusals.push(`R4 ${where(sf, fn)} GateSurfaceMount does not return before drawing when ${FUNCTION_NAME}(pause) says no`);
}

/**
 * Check a tree (a map of repo-relative path to text). Returns the refusals, each
 * `R<n> <file>:<line> <reason>`; an empty list is a pass.
 */
export function checkTree(tree) {
  const refusals = [];
  const lifecycleText = tree.get(LIFECYCLE_REL);
  const rulingText = tree.get(RULING_REL);
  if (lifecycleText === undefined) return [`R1 ${LIFECYCLE_REL} is not in the tree: the closed set cannot be read`];
  if (rulingText === undefined) return [`R1 ${RULING_REL} is not in the tree: the ruling cannot be read`];

  // R1: the closed set and the ruling.
  const life = parse(LIFECYCLE_REL, lifecycleText);
  const ruling = parse(RULING_REL, rulingText);
  for (const [setName, rulingName] of [
    ["LIFECYCLE_CARD_KINDS", CARD_RULING],
    ["LIFECYCLE_MOMENTS", MOMENT_RULING],
  ]) {
    const set = stringElements(life, setName);
    const ruled = propertyNames(ruling, rulingName);
    if (set === null) {
      refusals.push(`R1 ${LIFECYCLE_REL} ${setName} is not an array literal of strings: the closed set cannot be read`);
      continue;
    }
    if (ruled === null) {
      refusals.push(`R1 ${RULING_REL} ${rulingName} is not an object literal: no ruling on ${setName}`);
      continue;
    }
    for (const k of set) if (!ruled.includes(k)) refusals.push(`R1 ${RULING_REL} ${rulingName} has no ruling on "${k}" of ${setName}`);
    for (const k of ruled) if (!set.includes(k)) refusals.push(`R1 ${RULING_REL} ${rulingName} rules on "${k}", which ${setName} does not hold`);
  }
  let fnBody = null;
  visit(ruling, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === FUNCTION_NAME) fnBody = n.body ?? null;
  });
  if (fnBody === null) refusals.push(`R1 ${RULING_REL} declares no function ${FUNCTION_NAME}`);
  else {
    const text = fnBody.getText(ruling);
    for (const name of [CARD_RULING, MOMENT_RULING]) {
      if (!new RegExp(`\\b${name}\\b`).test(text)) refusals.push(`R1 ${RULING_REL} ${FUNCTION_NAME} does not read ${name}`);
    }
  }

  checkAdapter(tree, refusals);
  checkConstructions(tree, refusals);
  checkMount(tree, refusals);
  return refusals;
}

export function main({ repoRoot = REPO_ROOT, out = console } = {}) {
  const refusals = checkTree(readTree(repoRoot));
  if (refusals.length) {
    out.error(`[${GATE}] FAIL — a surface of step data can reach a pause of another lifecycle class (cinatra#5941):`);
    for (const r of refusals) out.error(`  ${r}`);
    out.error(`[${GATE}] Fix: build the surface adapter with ${FUNCTION_NAME} (${RULING_REL}) and let it and the mount ask it; rule on every card kind and moment. See scripts/audit/surface-lifecycle-border.md.`);
    return 1;
  }
  out.log(`[${GATE}] OK — every card kind and moment is ruled on; the adapter and the mount ask ${FUNCTION_NAME}, and every adapter is built with it.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
