#!/usr/bin/env node
// CI gate: THE PASSTHROUGH ROUTE NAMES NO TOOL OF AN INSTALLED EXTENSION (cinatra#4513).
//
// The agents passthrough route (src/app/api/agents/passthrough/) admits a flow step's tool
// call, reshapes its input and its answer, and converts a failed answer into an error. Where
// it does any of that BY THE NAME of one extension's tool, the extension's knowledge lives in
// core. This check finds those names by where the code matches the tool name. The names that
// stand on main when the check lands are recorded once, each with its issue, and that record
// only shrinks.
//
// WHAT IS READ (the stated scope): every `.ts` file directly in src/app/api/agents/passthrough/
// (not its folders, not declaration files, not the test, spec, fixture and story files of the
// core/extension border gate's isTestOrToolingName), with the TypeScript parser. The tool name
// of the request is the identifier `tool` or a property `.tool` (the route reads `body.tool`
// into `tool`; the provenance module takes `tool` as its parameter). A set or a table is the
// declaration its identifier resolves to in its own lexical scope (the nearest enclosing
// binding), so a same-named declaration in a sibling function is not read. Four positions:
//   (1) admission set: each name that can reach a set, a Map or a list of the same file whose
//       `.has(<tool name>)` the file calls;
//   (2) input shaper table: each name that can reach a table of the same file that the file READS
//       as `<table>[<tool name>]` (a plain assignment to it, a `delete` of it and an update whose
//       value is not used are writes, not reads).
//   ONE reading serves both, inside one file (`namesReaching`). It takes a declaration's
//   initializer and every write to it: an assignment of any operator, `.add(...)` and a Map's
//   `.set(...)` (also chained), `.push(...)` and `.unshift(...)`, `Object.assign` with it as the
//   target, and `<name>.<key> =` or `<name>[<key>] =`. In each of those it follows: an array, a
//   Set, a Map's entry pairs, an object literal's keys, a spread, `concat`, `Object.assign`, and
//   an identifier of the same file, read the same way (a circle ends it). A name is a string, a
//   template without expressions or a same-file `const` of one of these.
//   A copy (`new Set`, `new Map`, a spread, `concat`, an `Object.assign` source) takes what was
//   written before it: a write further down in the same function, or in the file for a copy made
//   there, does not reach that copy.
//   A name is counted once for each place it is written, also when that place reaches two sets.
//   (3) tool comparison: each string compared (`===`, `!==`, `==`, `!=`) with the tool name, and
//       each `case` string of a `switch` on it;
//   (4) shape value: each string compared with, or a `case` string of a `switch` on, the field
//       `_shape` or `result_shape` (the two shape fields of a passthrough step's data, as the
//       core/extension border gate names them).
//
// A TOOL OF AN INSTALLED EXTENSION. A name at (1), (2) or (3) is one when it carries the leading
// words (two or more) of a package that a committed extension lock pins, read by the same
// functions the core/extension border gate uses for its passthrough rule (loadPackUniverse over
// cinatra-required-extensions.lock.json and cinatra-dev-extensions.lock.json, packNameTokens,
// admissionCrossesBorder): for the package `@scope/email-outreach-agent` a name holding
// `email_outreach` as whole `_`-separated words. No list of words is kept here. A value at (4) is
// one whatever its text: a shape value is the opt-in of one flow; a generic shaper of the route
// reads no discriminator. A recorded name stays an item while it stands at its position, also
// when its package leaves the locks, so an unpinned package does not hide a name core still holds.
//
// JUDGMENT: an item not on the list fails; a listed item that is gone fails (remove its entry);
// a listed item that stands more often than its count fails as widened, less often until its
// count is lowered. Against the base branch (scripts/audit/lib/floor-base-guard.mjs,
// PASSTHROUGH_EXTENSION_TOOL_NAMES_BASE, else the pull request's base branch) a new entry or a
// raised count fails. A base that holds neither this script nor its list is the change that
// introduces the check.
//
// STATED LIMITS of the one reading, forms the passthrough code does not use:
//   - A has call on a call result, as in allowed.add(name).has(tool), registers no admission set.
//   - An element assigned under a string index, as in list["0"] = name, is not read into a list.
//   - Object.assign onto a list, as in Object.assign(list, { 0: name }), is not read into the list.
//   - A Map built from a Set of entry pairs, as in new Map(new Set([[name, value]])), gives no keys.
//
// NOT READ (stated limits): a tool name held in a variable other than `tool` or a `.tool` property;
// a set or a table declared in another file (the generic lists the route spreads or imports from
// src/lib; the border gate reads the sets among them); in the one reading, any other expression (an
// import, a parameter, a function's result, `Array.from`, `.keys()`, `Object.entries` and its
// siblings, a conditional, `??` or `||`, a pair held in a variable); a write through another name of
// the declaration, by a bracketed method name or through `splice`; a name built at run time; a tool
// named after a domain word that no pinned package name carries (for example the plan tool of the
// campaign test send); files outside the folder (the agents tool table in packages/agents, which
// the border gate reads); deliberate disguise.
//
// DATA (beside this script): passthrough-extension-tool-names-gate.recorded.json,
//   `entries`: { file, position, name, count, issue }.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import tsDefault from "typescript";

import {
  admissionCrossesBorder,
  isTestOrToolingName,
  loadPackUniverse,
  packNameTokens,
} from "../ci/core-extension-border-gate.mjs";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
const TAG = "[passthrough-extension-tool-names]";
export const RECORDED_REL = "scripts/audit/passthrough-extension-tool-names-gate.recorded.json";
export const GATE_REL = "scripts/audit/passthrough-extension-tool-names-gate.mjs";
export const FOLDER_REL = "src/app/api/agents/passthrough";
const BASE_VAR = "PASSTHROUGH_EXTENSION_TOOL_NAMES_BASE";

export const POSITIONS = ["admission set", "input shaper table", "tool comparison", "shape value"];
const SHAPE_FIELDS = new Set(["_shape", "result_shape"]);
const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

function unwrap(node) {
  let n = node;
  while (
    n &&
    (ts.isParenthesizedExpression(n) ||
      ts.isAsExpression(n) ||
      ts.isSatisfiesExpression(n) ||
      ts.isTypeAssertionExpression(n) ||
      ts.isNonNullExpression(n))
  ) {
    n = n.expression;
  }
  return n;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

function stringOf(node) {
  const n = unwrap(node);
  return n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null;
}

/** The request's tool name: the identifier `tool` or a property access `.tool`. */
function isToolName(node) {
  const n = unwrap(node);
  if (!n) return false;
  if (ts.isIdentifier(n)) return n.text === "tool";
  return ts.isPropertyAccessExpression(n) && n.name.text === "tool";
}

/** A shape field: a property `._shape` / `.result_shape`, or `x["_shape"]` / `x["result_shape"]`. */
function isShapeField(node) {
  const n = unwrap(node);
  if (!n) return false;
  if (ts.isPropertyAccessExpression(n)) return SHAPE_FIELDS.has(n.name.text);
  if (ts.isElementAccessExpression(n)) return SHAPE_FIELDS.has(stringOf(n.argumentExpression) ?? "");
  return false;
}

/** The files the check reads: the `.ts` files directly in the folder, without declaration files and without
 *  the test, spec, fixture and story files of the border gate's isTestOrToolingName. */
export function passthroughFiles(repoRoot) {
  const dir = join(repoRoot, FOLDER_REL);
  if (!existsSync(dir)) return null;
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".ts") && !d.name.endsWith(".d.ts") && !isTestOrToolingName(d.name))
    .map((d) => `${FOLDER_REL}/${d.name}`)
    .sort();
}

/** Every name the file matches the tool name or a shape field against, as { position, name, line }. */
export function namesInFile(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = [];
  const add = (position, name, node) =>
    out.push({ position, name, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });

  // Same-file variable declarations, each with the scope node that holds its binding. A name bound by a
  // destructuring pattern shadows as well, with no declaration to read (an empty list).
  const byScope = new Map();
  walk(sf, (n) => {
    if (!ts.isVariableDeclaration(n)) return;
    const scope = bindingScope(n);
    if (!scope) return;
    const names = byScope.get(scope) ?? new Map();
    byScope.set(scope, names);
    if (ts.isIdentifier(n.name)) {
      const list = names.get(n.name.text) ?? [];
      list.push(n);
      names.set(n.name.text, list);
      return;
    }
    const patternNames = (b) => {
      if (ts.isIdentifier(b)) {
        if (!names.has(b.text)) names.set(b.text, []);
      } else if (ts.isObjectBindingPattern(b) || ts.isArrayBindingPattern(b)) {
        for (const e of b.elements) if (!ts.isOmittedExpression(e)) patternNames(e.name);
      }
    };
    patternNames(n.name);
  });
  // The declarations an identifier resolves to: the nearest enclosing scope that binds its name. A
  // parameter, a catch variable, a function, class, enum or import of that name binds it too, and holds
  // no same-file variable to read (an empty answer).
  const resolve = (id) => {
    const name = id.text;
    for (let s = id.parent; s; s = s.parent) {
      const own = byScope.get(s)?.get(name);
      if (own) return own;
      if (bindsOtherwise(s, name)) return [];
    }
    return [];
  };
  const memberName = (el) => {
    const s = stringOf(el);
    if (s !== null) return s;
    const e = unwrap(el);
    if (!e || !ts.isIdentifier(e)) return null;
    for (const d of resolve(e)) {
      const isConst = ts.isVariableDeclarationList(d.parent) && (d.parent.flags & ts.NodeFlags.Const) !== 0;
      const v = isConst && d.initializer ? stringOf(d.initializer) : null;
      if (v !== null) return v;
    }
    return null;
  };

  const sets = new Set();
  const tables = new Set();
  walk(sf, (n) => {
    // (1) `<set>.has(<tool name>)`
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "has" &&
      ts.isIdentifier(unwrap(n.expression.expression)) &&
      n.arguments.length === 1 &&
      isToolName(n.arguments[0])
    ) {
      for (const d of resolve(unwrap(n.expression.expression))) sets.add(d);
    }
    // (2) `<table>[<tool name>]`, read
    if (ts.isElementAccessExpression(n) && ts.isIdentifier(unwrap(n.expression)) && isToolName(n.argumentExpression) && isRead(n)) {
      for (const d of resolve(unwrap(n.expression))) tables.add(d);
    }
    // (3) and (4): equality comparisons with a string.
    if (ts.isBinaryExpression(n) && EQUALITY.has(n.operatorToken.kind)) {
      for (const [a, b] of [
        [n.left, n.right],
        [n.right, n.left],
      ]) {
        const s = stringOf(b);
        if (s === null) continue;
        if (isToolName(a)) add("tool comparison", s, b);
        else if (isShapeField(a)) add("shape value", s, b);
      }
    }
    if (ts.isSwitchStatement(n)) {
      const position = isToolName(n.expression) ? "tool comparison" : isShapeField(n.expression) ? "shape value" : null;
      if (position) {
        for (const clause of n.caseBlock.clauses) {
          if (!ts.isCaseClause(clause)) continue;
          const s = stringOf(clause.expression);
          if (s !== null) add(position, s, clause.expression);
        }
      }
    }
  });

  // Each written name counts once per position, also when its place reaches two sets or tables.
  const written = { "admission set": new Set(), "input shaper table": new Set() };
  const addWritten = (position, name, node) => {
    if (name === null || written[position].has(node)) return;
    written[position].add(node);
    add(position, name, node);
  };
  /** The call `<receiver>.<method>(...)`, as { receiver, method, args }, else null. */
  const methodCall = (n) =>
    n && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
      ? { receiver: unwrap(n.expression.expression), method: n.expression.name.text, args: n.arguments }
      : null;
  /** The identifier a chain of `.add(...)` / `.set(...)` calls starts from, else null. */
  const chainRoot = (n) => {
    let e = n;
    for (let c = methodCall(e); c && (c.method === "add" || c.method === "set"); c = methodCall(e)) e = c.receiver;
    return e && ts.isIdentifier(e) ? e : null;
  };
  /** `Object.assign(...)`'s arguments, else null. */
  const assignArgs = (n) => {
    const c = methodCall(n);
    return c && c.method === "assign" && c.receiver && ts.isIdentifier(c.receiver) && c.receiver.text === "Object" ? c.args : null;
  };

  // What the file writes into each declaration after it is declared.
  const writesOf = new Map();
  const record = (target, write) => {
    const id = target && unwrap(target);
    if (!id || !ts.isIdentifier(id)) return;
    for (const d of resolve(id)) {
      if (!writesOf.has(d)) writesOf.set(d, []);
      writesOf.get(d).push(write);
    }
  };
  walk(sf, (n) => {
    const call = methodCall(n);
    if (call && (call.method === "add" || call.method === "set") && call.args[0]) record(chainRoot(n), { node: n, member: call.args[0] });
    if (call && (call.method === "push" || call.method === "unshift")) record(call.receiver, { node: n, items: [...call.args] });
    const args = assignArgs(n);
    if (args && args[0]) record(args[0], { node: n, sources: args.slice(1), copy: n });
    if (!isAssignment(n)) return;
    const left = unwrap(n.left);
    if (ts.isIdentifier(left)) record(left, { node: n, sources: [n.right] });
    else if (ts.isPropertyAccessExpression(left)) record(left.expression, { node: n, at: left.name, key: left.name.text, value: n.right });
    else if (ts.isElementAccessExpression(left)) {
      record(left.expression, { node: n, at: left.argumentExpression, key: memberName(left.argumentExpression), value: n.right });
    }
  });

  /** Whether `write` comes after `copy` has taken its values: further down, in the function (or the file) the
   *  copy stands in. A write outside the function of the copy may run before that function does. */
  const isAfterCopy = (write, copy) => {
    let scope = copy.parent;
    while (scope && !isFunctionScope(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
    return write.pos >= copy.end && write.end <= scope.end;
  };

  // ONE reading for every set, Map and table: all literal names that can reach a declaration in this
  // file - from its initializer and from every write to it, and the same again for each identifier
  // either of them takes from. `kind` is what is held: "values" (a set or a list), "entries" (a Map
  // or a list of pairs), "keys" (a table). `copy` is the expression that copied the declaration's
  // values, when one did: a write after it does not reach that copy. `seen` ends a circle.
  const namesReaching = (position, decl, kind, seen, copy = null) => {
    const step = seen.get(decl) ?? new Set();
    const mark = `${kind}@${copy ? copy.pos : ""}`;
    if (step.has(mark)) return;
    seen.set(decl, step.add(mark));
    const add = (name, node) => addWritten(position, name, node);

    /** The items of an array literal or of a `push`. */
    const items = (list, as, from) => {
      for (const el of list) {
        if (ts.isOmittedExpression(el)) continue;
        if (ts.isSpreadElement(el)) take(el.expression, as, el);
        else if (as === "values") add(memberName(el), el);
        else if (as === "keys") take(el, as, from);
        else {
          const pair = unwrap(el);
          if (pair && ts.isArrayLiteralExpression(pair) && pair.elements[0]) add(memberName(pair.elements[0]), pair.elements[0]);
        }
      }
    };
    /** What an expression hands over; `from` is the copy it is read for, if any. */
    const take = (expr, as, from = null) => {
      const e = unwrap(expr);
      if (!e) return;
      if (ts.isIdentifier(e)) {
        for (const d of resolve(e)) namesReaching(position, d, as, seen, from);
        return;
      }
      if (ts.isSpreadElement(e)) {
        take(e.expression, as, e);
        return;
      }
      if (ts.isArrayLiteralExpression(e)) {
        items(e.elements, as, from);
        return;
      }
      if (ts.isObjectLiteralExpression(e)) {
        if (as !== "keys") return;
        for (const p of e.properties) {
          if (ts.isSpreadAssignment(p)) take(p.expression, as, p);
          else if (p.name) add(ts.isComputedPropertyName(p.name) ? memberName(p.name.expression) : propertyKey(p.name), p.name);
        }
        return;
      }
      if (ts.isNewExpression(e) && ts.isIdentifier(e.expression)) {
        const first = e.arguments?.[0];
        if (first && e.expression.text === "Set") take(first, "values", e);
        if (first && e.expression.text === "Map") take(first, "entries", e);
        return;
      }
      const all = assignArgs(e);
      if (all) {
        // The first argument is the object that is handed back; the others are copied onto it.
        all.forEach((a, i) => take(a, as, i === 0 ? from : e));
        return;
      }
      const call = methodCall(e);
      if (call && call.method === "concat") {
        take(call.receiver, as, e);
        for (const a of call.args) {
          const name = as === "values" ? memberName(a) : null;
          if (name !== null) add(name, a);
          else take(a, as, e);
        }
        return;
      }
      if (call && (call.method === "add" || call.method === "set")) {
        take(call.receiver, as, from);
        if (call.args[0] && as !== "keys") add(memberName(call.args[0]), call.args[0]);
      }
    };

    if (decl.initializer) take(decl.initializer, kind, copy);
    for (const write of writesOf.get(decl) ?? []) {
      if (copy && isAfterCopy(write.node, copy)) continue;
      if (write.sources) for (const source of write.sources) take(source, kind, write.copy ?? copy);
      else if (write.items) items(write.items, kind, copy);
      else if (write.member) {
        if (kind !== "keys") add(memberName(write.member), write.member);
      } else if (kind === "keys") add(write.key, write.at);
      else if (write.key === null) items([write.value], kind, copy);
    }
  };

  for (const decl of sets) namesReaching("admission set", decl, "values", new Map());
  for (const decl of tables) namesReaching("input shaper table", decl, "keys", new Map());
  return { names: out, sets: sets.size, tables: tables.size };
}

const isAssignment = (n) =>
  ts.isBinaryExpression(n) &&
  n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
  n.operatorToken.kind <= ts.SyntaxKind.LastAssignment;

/** Whether the value of an expression is thrown away: a statement of its own, `void`, a `for` header's
 *  initializer or incrementor, or a place in a comma, `&&`, `||`, `??` or conditional whose value is. */
function isThrownAway(expr) {
  let e = expr;
  for (let p = e.parent; p; e = p, p = p.parent) {
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p)) return true;
    if (ts.isForStatement(p)) return p.initializer === e || p.incrementor === e;
    if (unwrap(p) !== p) continue;
    if (ts.isConditionalExpression(p) && p.condition !== e) continue;
    if (ts.isBinaryExpression(p)) {
      const operator = p.operatorToken.kind;
      if (operator === ts.SyntaxKind.CommaToken) {
        if (p.left === e) return true;
        continue;
      }
      if (p.right === e && SHORT_CIRCUIT.has(operator)) continue;
    }
    return false;
  }
  return false;
}

/** Whether `<table>[<tool name>]` reads the table by that name. A plain assignment to it, a `delete` of it
 *  and an update whose result is thrown away (`counts[tool] += 1;`, `void counts[tool]++`) only write it. */
function isRead(access) {
  let e = access;
  while (e.parent && unwrap(e.parent) === access) e = e.parent;
  const p = e.parent;
  if (ts.isDeleteExpression(p)) return false;
  if (isAssignment(p) && p.left === e) return p.operatorToken.kind !== ts.SyntaxKind.EqualsToken && !isThrownAway(p);
  const updates =
    (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) &&
    (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken);
  return !(updates && isThrownAway(p));
}

const SHORT_CIRCUIT = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

/** A property name as text: an identifier, a string, or a computed key of a string or a template without expressions. */
function propertyKey(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return stringOf(name.expression);
  return null;
}

const isFunctionScope = (n) =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isConstructorDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) ||
  ts.isSetAccessorDeclaration(n) ||
  ts.isClassStaticBlockDeclaration(n);

const isBlockScope = (n) =>
  ts.isSourceFile(n) ||
  ts.isBlock(n) ||
  ts.isModuleBlock(n) ||
  ts.isCaseBlock(n) ||
  ts.isForStatement(n) ||
  ts.isForInStatement(n) ||
  ts.isForOfStatement(n) ||
  isFunctionScope(n);

/** The node whose scope holds a variable's binding: the nearest block for `let`/`const`, the nearest function
 *  (or the file) for `var`. */
function bindingScope(decl) {
  const list = decl.parent;
  if (!list || !ts.isVariableDeclarationList(list)) return null;
  const blockScoped = (list.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0;
  for (let s = list.parent; s; s = s.parent) {
    if (blockScoped ? isBlockScope(s) : isFunctionScope(s) || ts.isSourceFile(s)) return s;
  }
  return null;
}

/** Whether a scope node binds `name` by something other than a variable declaration: a parameter, a catch
 *  variable, or a function, class, enum or import declared directly in it. */
function bindsOtherwise(scope, name) {
  const bindsName = (b) => {
    if (!b) return false;
    if (ts.isIdentifier(b)) return b.text === name;
    if (ts.isObjectBindingPattern(b) || ts.isArrayBindingPattern(b)) {
      return b.elements.some((e) => !ts.isOmittedExpression(e) && bindsName(e.name));
    }
    return false;
  };
  if (isFunctionScope(scope) && scope.parameters?.some((p) => bindsName(p.name))) return true;
  if ((ts.isFunctionExpression(scope) || ts.isClassExpression(scope)) && scope.name?.text === name) return true;
  if (ts.isCatchClause(scope) && bindsName(scope.variableDeclaration?.name)) return true;
  const statements = ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope) ? scope.statements : null;
  if (!statements) return false;
  return statements.some((st) => {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name?.text === name) {
      return true;
    }
    if (ts.isImportDeclaration(st) && st.importClause) {
      const c = st.importClause;
      if (c.name?.text === name) return true;
      const nb = c.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) return nb.name.text === name;
      if (nb && ts.isNamedImports(nb)) return nb.elements.some((e) => e.name.text === name);
    }
    return false;
  });
}

const keyOf = (e) => `${e.file} :: ${e.position} :: ${e.name}`;

/** Read the folder: every item, with what was read. */
export function scan(repoRoot, recordedEntries = []) {
  const errors = [];
  const files = passthroughFiles(repoRoot);
  if (files === null || !files.includes(`${FOLDER_REL}/route.ts`)) {
    return { items: [], errors: [`${FOLDER_REL}/route.ts is not there`], counts: { filesRead: 0, sets: 0, tables: 0 } };
  }
  let tokens;
  try {
    tokens = packNameTokens(loadPackUniverse(repoRoot).pinnedPacks);
  } catch (err) {
    return { items: [], errors: [err.message], counts: { filesRead: 0, sets: 0, tables: 0 } };
  }
  const recorded = new Set(recordedEntries.map(keyOf));
  const counts = new Map();
  let sets = 0;
  let tables = 0;
  for (const file of files) {
    const r = namesInFile(file, readFileSync(join(repoRoot, file), "utf8"));
    sets += r.sets;
    tables += r.tables;
    for (const { position, name, line } of r.names) {
      const key = keyOf({ file, position, name });
      const token = position === "shape value" ? "" : admissionCrossesBorder(name, tokens);
      if (token === null && !recorded.has(key)) continue;
      const c = counts.get(key) ?? { file, position, name, count: 0, lines: [] };
      c.count += 1;
      c.lines.push(line);
      counts.set(key, c);
    }
  }
  if (sets === 0) errors.push(`no admission set was read in ${FOLDER_REL} (no \`<set>.has(tool)\` over a same-file set)`);
  if (tables === 0) errors.push(`no input shaper table was read in ${FOLDER_REL} (no \`<table>[tool]\` over a same-file table)`);
  const items = [...counts.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  return { items, errors, counts: { filesRead: files.length, sets, tables } };
}

/** Problems of the recorded list's form. */
export function dataProblems(doc) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.entries)) return ["the list has no `entries` array"];
  const out = [];
  const seen = new Set();
  for (const [i, e] of doc.entries.entries()) {
    const at = `entries[${i}]`;
    if (!e || typeof e !== "object") {
      out.push(`${at} is not an object`);
      continue;
    }
    if (typeof e.file !== "string" || typeof e.name !== "string" || !POSITIONS.includes(e.position)) {
      out.push(`${at} needs a file, a name and a position (${POSITIONS.join(", ")})`);
    }
    if (!Number.isInteger(e.count) || e.count < 1) out.push(`${at} needs a whole count of at least 1`);
    if (typeof e.issue !== "string" || !/^cinatra#\d+$/.test(e.issue)) out.push(`${at} needs its issue (cinatra#<n>)`);
    const k = keyOf(e);
    if (seen.has(k)) out.push(`${at} is recorded twice: ${k}`);
    seen.add(k);
  }
  return out;
}

/** The growth of the list against its base copy: a new entry or a raised count. A shrink is no growth. */
export function recordedGrowth(base, head) {
  const b = new Map((Array.isArray(base?.entries) ? base.entries : []).map((e) => [keyOf(e), e]));
  const out = [];
  for (const e of Array.isArray(head?.entries) ? head.entries : []) {
    const be = b.get(keyOf(e));
    if (!be) out.push(`${keyOf(e)} (new)`);
    else if (e.count > be.count) out.push(`${keyOf(e)} (count ${be.count} -> ${e.count})`);
  }
  return out.sort();
}

/** Compare the items with the list. */
export function judge(items, entries) {
  const listed = new Map(entries.map((e) => [keyOf(e), e]));
  const seen = new Set();
  const newItems = [];
  const widened = [];
  const narrowed = [];
  for (const it of items) {
    const k = keyOf(it);
    seen.add(k);
    const e = listed.get(k);
    const where = `${it.file}:${it.lines.join(",")}`;
    if (!e) newItems.push(`${k} (${where})`);
    else if (it.count > e.count) widened.push(`${k} (count ${e.count} -> ${it.count}; ${where})`);
    else if (it.count < e.count) narrowed.push(`${k} (count ${e.count} -> ${it.count})`);
  }
  const gone = entries.filter((e) => !seen.has(keyOf(e))).map(keyOf);
  return { newItems, widened, narrowed, gone };
}

/** Run the whole check on one tree. Returns { ok, lines, counts }; failures start with FAIL. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  const fail = (title, items, mark) => {
    if (!items.length) return;
    lines.push(`${TAG} FAIL — ${title}:`);
    for (const i of items) lines.push(`  ${mark} ${i}`);
  };
  const recordedPath = join(repoRoot, RECORDED_REL);
  if (!existsSync(recordedPath)) return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} must exist.`], counts: null };
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(recordedPath, "utf8"));
  } catch (err) {
    return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} does not parse: ${err.message}`], counts: null };
  }
  const shape = dataProblems(recorded);
  if (shape.length) {
    fail(`${RECORDED_REL} is not well formed`, shape, "!");
    return { ok: false, lines, counts: null };
  }

  const guard = compareFloorWithBase({
    gate: "passthrough-extension-tool-names",
    envVar: BASE_VAR,
    floorPath: RECORDED_REL,
    headFloor: recorded,
    parse: (text) => JSON.parse(text),
    grown: recordedGrowth,
    repoRoot,
    env,
  });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    // The change that introduces this check: neither the check nor its list is on the base.
    const notOnBase = (path) => {
      const r = readFileAtBase(repoRoot, guard.ref, path);
      return !r.ok && r.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(RECORDED_REL)) {
      guardOk = true;
      lines.push(
        `${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${RECORDED_REL} ` +
          "(the change that introduces the check); the recorded list is not compared on this run.",
      );
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);

  const found = scan(repoRoot, recorded.entries);
  fail("the check cannot read what it needs (a reading error is never a pass)", found.errors, "!");
  const v = judge(found.items, recorded.entries);
  fail(
    "the passthrough names a tool of an installed extension and the name is not on the list (serve the step " +
      "through the generic roads: a declared step of the extension's own registration, or a generic host tool)",
    v.newItems,
    "+",
  );
  fail("a listed name stands more often than its entry (the list only shrinks)", v.widened, "+");
  fail(`a listed name is gone (remove its entry from ${RECORDED_REL})`, v.gone, "-");
  fail(`a listed name stands less often than its entry (lower its count in ${RECORDED_REL})`, v.narrowed, "-");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const counts = { ...found.counts, items: found.items.length, recorded: recorded.entries.length };
  lines.push(
    `${TAG} ${ok ? "OK" : "FAILED"} — files read ${counts.filesRead}; admission sets ${counts.sets}, shaper tables ` +
      `${counts.tables}; items ${counts.items}; recorded ${counts.recorded}. See ${GATE_REL} (cinatra#4513).`,
  );
  return { ok, lines, counts };
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--root");
  const repoRoot = at >= 0 && args[at + 1] ? args[at + 1] : REPO_ROOT;
  if (args.includes("--census")) {
    const f = scan(repoRoot);
    const entries = f.items.map(({ file, position, name, count }) => ({ file, position, name, count, issue: "cinatra#4513" }));
    console.log(JSON.stringify({ entries, errors: f.errors, counts: f.counts }, null, 2));
    return;
  }
  const result = runCheck({ repoRoot });
  for (const line of result.lines) (line.includes("FAIL") ? console.error : console.log)(line);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
