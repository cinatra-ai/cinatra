#!/usr/bin/env node
// Surface / lifecycle border check (cinatra#5941, stage 1; epic cinatra#5056).
//
// THE RULE. The lifecycle is core's: a closed set of card kinds
// (`LIFECYCLE_CARD_KINDS`) and moments (`LIFECYCLE_MOMENTS`) in
// packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts. A surface
// of step data (the choice or form surface an agent's flow declares, published
// by the A2UI adapter and drawn by the shared surface mount) fills only the body
// of the agent input card (`agent_hitl_screen`), at the moment the agent pauses
// to ask (`hitl`): a mid-run step or a setup question (a required start input
// the agent declares; the run states it as the `hitl` moment). A pause of
// another lifecycle class (a context ask, an artifact review, a host-inserted
// publish gate) keeps core's card. One function answers it for the run, by the run's own predicates:
// `pauseMayCarryStepSurface` (packages/agents/src/hitl-gate-submit.ts), with a
// ruling for every card kind and every moment (`STEP_SURFACE_CARD_RULING`,
// `STEP_SURFACE_MOMENT_RULING`). This check holds that both ends ask it.
//
// WHAT IT READS (core only; no extension, no word list, no recorded list). The
// full statement, with its limits, is in surface-lifecycle-border.md.
//   - The closed sets: the string elements of the array literals
//     `LIFECYCLE_CARD_KINDS` and `LIFECYCLE_MOMENTS` in lifecycle-cards.ts.
//   - The ruling: the property names of the object literals
//     `STEP_SURFACE_CARD_RULING` and `STEP_SURFACE_MOMENT_RULING`, and the body
//     of the function `pauseMayCarryStepSurface`, in hitl-gate-submit.ts.
//   - The publishing side, in every non-test `.ts`/`.tsx` file under `src/` and
//     `packages/*/src/`: each `new A2UiAdapter(…)` and each `….onInterrupt(…)`
//     call.
//   - The mount side, in the same files: the function `selectGateSurface` and
//     each JSX element `<GateSurfaceMount …>`.
//
// WHAT IT REFUSES.
//   R1 A card kind or moment of the closed set without a ruling, a ruling for a
//      kind or moment the set does not hold, or a function that reads neither
//      ruling.
//   R2 An adapter given a form reader (its fifth argument) that does not call
//      `pauseMayCarryStepSurface`.
//   R3 An `onInterrupt` call that passes a choice (a sixth argument) outside the
//      then-branch of an `if` (or the true branch of a `?:`) whose condition
//      calls the function. A call that hands on a choice it received as a
//      parameter of its own function (a forwarding adapter) decides nothing and
//      is not read.
//   R4 A `selectGateSurface` that can return a surface before an `if` that
//      calls the function and returns.
//   R5 A `<GateSurfaceMount>` whose `surface` is not a call of
//      `selectGateSurface` or a constant of the same file initialised by one.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const GATE = "surface-lifecycle-border";
export const LIFECYCLE_REL = "packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts";
export const RULING_REL = "packages/agents/src/hitl-gate-submit.ts";
export const FUNCTION_NAME = "pauseMayCarryStepSurface";
export const CARD_RULING = "STEP_SURFACE_CARD_RULING";
export const MOMENT_RULING = "STEP_SURFACE_MOMENT_RULING";

const CODE_FILE_RE = /\.(?:ts|tsx)$/;
const DECLARATION_RE = /\.d\.ts$/;
const TEST_PATH_RE =
  /(?:\.(?:test|spec)\.tsx?$|(?:^|\/)(?:__tests__|__fixtures__|__mocks__|__stubs__|tests?|mocks?|fixtures?)\/)/;

/** Is the repo-relative path a file the publishing and mount rules read? */
export function isScanFile(rel) {
  if (!CODE_FILE_RE.test(rel) || DECLARATION_RE.test(rel)) return false;
  if (!(rel.startsWith("src/") || /^packages\/[^/]+\/src\//.test(rel))) return false;
  if (rel.split("/").some((p) => p === "node_modules" || p === ".next" || p === "dist")) return false;
  return !TEST_PATH_RE.test(rel);
}

/** The repository's files as a map of path to text: git's view of `src/` and `packages/`. */
export function readTree(repoRoot = REPO_ROOT) {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src/", "packages/"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  const tree = new Map();
  for (const rel of files) {
    if (rel !== LIFECYCLE_REL && rel !== RULING_REL && !isScanFile(rel)) continue;
    const abs = join(repoRoot, rel);
    if (existsSync(abs)) tree.set(rel, readFileSync(abs, "utf8"));
  }
  return tree;
}

function parse(rel, text) {
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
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

/** Does the subtree call the ruling function (by its name, also as `x.pauseMayCarryStepSurface(…)`)? */
function callsFunction(node) {
  let found = false;
  visit(node, (n) => {
    if (found || !ts.isCallExpression(n)) return;
    const callee = unwrap(n.expression);
    if ((ts.isIdentifier(callee) && callee.text === FUNCTION_NAME) || (ts.isPropertyAccessExpression(callee) && callee.name.text === FUNCTION_NAME)) found = true;
  });
  return found;
}

function isNamed(expr, name) {
  const e = unwrap(expr);
  return (ts.isIdentifier(e) && e.text === name) || (ts.isPropertyAccessExpression(e) && e.name.text === name);
}

function enclosingFunction(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p)) return p;
  }
  return null;
}

/** Is `node` inside the then-branch of an `if`, or the true branch of a `?:`, whose condition calls the function? */
function guardedByFunction(node) {
  let child = node;
  for (let p = node.parent; p; child = p, p = p.parent) {
    if (ts.isIfStatement(p) && p.thenStatement === child && callsFunction(p.expression)) return true;
    if (ts.isConditionalExpression(p) && p.whenTrue === child && callsFunction(p.condition)) return true;
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && p.right === child && callsFunction(p.left)) return true;
  }
  return false;
}

const where = (sf, node) => `${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;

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

  // R2-R5: the publishing and the mount side.
  for (const [rel, text] of [...tree.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!isScanFile(rel)) continue;
    if (!/\bA2UiAdapter\b|\bonInterrupt\b|\bselectGateSurface\b|\bGateSurfaceMount\b/.test(text)) continue;
    const sf = parse(rel, text);
    const selectorConsts = new Set();
    visit(sf, (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isCallExpression(unwrap(n.initializer)) && isNamed(unwrap(n.initializer).expression, "selectGateSurface")) {
        const list = n.parent;
        if (ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0) selectorConsts.add(n.name.text);
      }
    });
    visit(sf, (n) => {
      // R2
      if (ts.isNewExpression(n) && isNamed(n.expression, "A2UiAdapter")) {
        const reader = n.arguments?.[4];
        if (reader && !callsFunction(reader)) refusals.push(`R2 ${where(sf, n)} an A2UiAdapter is given a form reader that does not ask ${FUNCTION_NAME}`);
      }
      // R3
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(unwrap(n.expression)) && unwrap(n.expression).name.text === "onInterrupt" && n.arguments.length >= 6) {
        const choice = unwrap(n.arguments[5]);
        const fn = enclosingFunction(n);
        const forwarded =
          ts.isIdentifier(choice) && fn !== null && fn.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === choice.text);
        const absent = ts.isIdentifier(choice) && choice.text === "undefined";
        if (!forwarded && !absent && !guardedByFunction(n)) refusals.push(`R3 ${where(sf, n)} onInterrupt publishes a choice outside a branch that asks ${FUNCTION_NAME}`);
      }
      // R4
      if (ts.isFunctionDeclaration(n) && n.name?.text === "selectGateSurface" && n.body) {
        let guardEnd = -1;
        let firstSurfaceReturn = -1;
        visit(n.body, (m) => {
          if (guardEnd < 0 && ts.isIfStatement(m) && callsFunction(m.expression)) {
            let returns = false;
            visit(m.thenStatement, (r) => {
              if (ts.isReturnStatement(r)) returns = true;
            });
            if (returns) guardEnd = m.getEnd();
          }
          if (firstSurfaceReturn < 0 && ts.isReturnStatement(m) && m.expression) {
            const e = unwrap(m.expression);
            if (!(ts.isIdentifier(e) && e.text === "undefined")) firstSurfaceReturn = m.getStart(sf);
          }
        });
        if (guardEnd < 0 || (firstSurfaceReturn >= 0 && firstSurfaceReturn < guardEnd)) {
          refusals.push(`R4 ${where(sf, n)} selectGateSurface can return a surface before it asks ${FUNCTION_NAME}`);
        }
      }
      // R5
      if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && isNamed(n.tagName, "GateSurfaceMount")) {
        const attr = n.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === "surface");
        const expr = attr && ts.isJsxAttribute(attr) && attr.initializer && ts.isJsxExpression(attr.initializer) ? unwrap(attr.initializer.expression) : null;
        const ok =
          expr !== null &&
          ((ts.isCallExpression(expr) && isNamed(expr.expression, "selectGateSurface")) || (ts.isIdentifier(expr) && selectorConsts.has(expr.text)));
        if (!ok) refusals.push(`R5 ${where(sf, n)} a GateSurfaceMount draws a surface that selectGateSurface did not select`);
      }
    });
  }
  return refusals;
}

export function main({ repoRoot = REPO_ROOT, out = console } = {}) {
  const refusals = checkTree(readTree(repoRoot));
  if (refusals.length) {
    out.error(`[${GATE}] FAIL — a surface of step data can reach a pause of another lifecycle class (cinatra#5941):`);
    for (const r of refusals) out.error(`  ${r}`);
    out.error(`[${GATE}] Fix: ask ${FUNCTION_NAME} (${RULING_REL}) where the run publishes and where a screen mounts a surface, and rule on every card kind and moment. See scripts/audit/surface-lifecycle-border.md.`);
    return 1;
  }
  out.log(`[${GATE}] OK — every card kind and moment is ruled on; every form reader, published choice and surface mount asks ${FUNCTION_NAME}.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
