// The chat runtime's two tool-name tables (the hidden set and the action
// labels in ../runtime.ts) hold core's own tools only (cinatra#4514).
//
// Whether an extension's tool is hidden in the chat, and the text shown for its
// completed call, belong to that tool's own declaration. So every name in the
// two tables must be a tool core itself registers. This is an allow-list, not a
// check against a list of extension names: any name that is not core's own
// fails, whoever registers it and whatever it is called.
//
// Both tables are module-private, so this reads the source. It does NOT read it
// with a regular expression: it parses the file with the TypeScript compiler,
// finds the two declarations by name, and reads every element of the set's array
// literal and every property of the label object literal structurally (an
// identifier key, a string key, a numeric key, a bracketed string or plain
// template key). It REFUSES, with a failing test, whatever it cannot name
// statically: a computed key that is not a literal, a spread, a method, a
// shorthand property, a set element that is not a string literal, a declaration
// that is missing or moved, or an initializer that is not the plain literal
// form. A refactor of the product tables (a computed key, a spread alias, a
// helper that builds the table) therefore turns this test red instead of being
// read as empty; it is not a stated limit.
//
// Where core's own names come from:
// - A tool is registered when its name is a key of a HANDLER map: the agents
//   package registers the keys of its two handler maps (the metadata is only
//   consulted for a description), and the skills package registers the keys of
//   its handler map. The test reads those keys from the handler source with the
//   same structural reader and refuses the forms it cannot read.
// - Every agents name in the tables must have BOTH a handler and an entry in the
//   agents package's tool metadata (imported by relative path), so a handler
//   that is removed or renamed while stale metadata stays turns this test red.
// - The skills names are WRITTEN in this test (SKILLS_TOOLS below), and each one
//   must be a key of the skills handler map.
// - The expected tables are WRITTEN out below as well, so a name added to either
//   table fails even when it is a registered core tool.
//
// The initializer of each table may be the plain literal, optionally wrapped in
// parentheses, `as const`, `satisfies ...` or `Object.freeze(...)` (ordinary
// hardening of a constant). Any other wrapper cannot be read, so it fails.
//
// The two tables may also not be WRITTEN to elsewhere in runtime.ts: a direct
// write is refused, and whether a use writes is decided by the operator, never by
// the kind of the parent node. Every other use is a read and stays green: a lookup
// in any position (`!` `+` `-` `~` `typeof` `void`, comparisons, `in`, a call
// argument, a template span, a conditional, a spread, `?.[key]`, a non-null `!`, a
// cast, parentheses), a set method that is not a writer, `Object.keys(TABLE)`,
// `new Set(SET)`, `{ ...TABLE }`, passing, returning or exporting a table.
// - Direct writes (refused): `.add`, `.delete`, `.clear` on the set; an assignment
//   operator (`=` and every compound and logical one) with the access on its LEFT
//   side; `++` and `--`; `delete`; a `for (... in/of ...)` target; an array or
//   object destructuring target of an assignment. Parentheses, casts and a
//   non-null `!` around the access do not hide a write.
// - Only an identifier that REFERS to a table counts: the property name of a member
//   access, a property key of an object literal or a type, a label, and a name that
//   a parameter or a local declaration shadows inside a function or block are not
//   the table and are skipped.
//
// Stated limit: a table that is handed to other code, copied or aliased can gain a
// name there; this test reads the table's own declaration and the direct writes to
// it. Also not read: other code in runtime.ts that decides on a tool name without
// using the two tables (for example a name comparison of its own), and whether a
// registered handler is actually served at run time.

import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  AGENT_BUILDER_TOOL_META,
  AGENTS_TOOL_META,
} from "../../../../packages/agents/src/mcp/schemas";

const runtimeSource = readFileSync(new URL("../runtime.ts", import.meta.url), "utf8");
const agentsHandlersSource = readFileSync(
  new URL("../../../../packages/agents/src/mcp/handlers.ts", import.meta.url),
  "utf8",
);
const skillsHandlersSource = readFileSync(
  new URL("../../../../packages/skills/src/mcp/handlers.ts", import.meta.url),
  "utf8",
);

// Core's own skills tools that the tables name (written here, on purpose).
const SKILLS_TOOLS = [
  "skills_catalog_list",
  "skills_installed_list",
  "skills_installed_get",
  "skills_installed_resolve_for_agent",
];

// The exact content of each table, all of it core's own tools.
const EXPECTED_HIDDEN = [
  ...SKILLS_TOOLS,
  "agent_run_list",
  "agent_run_messages_list",
];

const EXPECTED_LABELS = [
  "agent_source_list",
  "agent_source_read",
  "agent_source_write",
  "agent_source_write_files",
  "agent_source_validate",
  "agent_source_compile",
  "agent_source_publish",
];

const AGENTS_HANDLER_FUNCTIONS = [
  "createAgentsPrimitiveHandlers",
  "createAgentBuilderPrimitiveHandlers",
];
const SKILLS_HANDLER_FUNCTIONS = ["createSkillsPrimitiveHandlers"];

// ---------------------------------------------------------------------------
// The structural reader. Every refusal is a thrown Error that names what it
// could not read.
// ---------------------------------------------------------------------------

function refuse(message: string): never {
  throw new Error(`cannot be read statically: ${message}`);
}

function parse(source: string): ts.SourceFile {
  return ts.createSourceFile("read.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function unwrap(node: ts.Expression): ts.Expression {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    return unwrap(node.expression);
  }
  return node;
}

function topLevelDeclaration(sf: ts.SourceFile, name: string): ts.VariableDeclaration {
  const found: ts.VariableDeclaration[] = [];
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
        found.push(declaration);
      }
    }
  }
  if (found.length !== 1) {
    refuse(`${name} is declared ${found.length} times at the top level of the file (expected once)`);
  }
  if (!found[0].initializer) refuse(`${name} has no initializer`);
  return found[0];
}

function topLevelVariable(sf: ts.SourceFile, name: string): ts.Expression {
  return unwrapInitializer(topLevelDeclaration(sf, name).initializer!);
}

const WRAPPER_NOTE =
  "the test reads the plain literal, optionally in parentheses, `as const`, `satisfies ...` or `Object.freeze(...)`; any other wrapper hides the names, so it cannot read them";

/** The table's literal, through parentheses, casts, `satisfies` and `Object.freeze(...)`. */
function unwrapInitializer(node: ts.Expression): ts.Expression {
  const inner = unwrap(node);
  if (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    ts.isIdentifier(inner.expression.expression) &&
    inner.expression.expression.text === "Object" &&
    inner.expression.name.text === "freeze" &&
    inner.arguments.length === 1
  ) {
    return unwrapInitializer(inner.arguments[0]);
  }
  return inner;
}

function topLevelFunction(sf: ts.SourceFile, name: string): ts.Block {
  const found = sf.statements.filter(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  );
  if (found.length !== 1) {
    refuse(`function ${name} is declared ${found.length} times at the top level of the file (expected once)`);
  }
  const body = found[0].body;
  if (!body) refuse(`function ${name} has no body`);
  return body;
}

function propertyKey(name: ts.PropertyName, what: string): string {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    const inner = unwrap(name.expression);
    if (
      ts.isStringLiteral(inner) ||
      ts.isNoSubstitutionTemplateLiteral(inner) ||
      ts.isNumericLiteral(inner)
    ) {
      return inner.text;
    }
    refuse(`${what} has a computed key that is not a literal (${inner.getText()})`);
  }
  refuse(`${what} has a key of kind ${ts.SyntaxKind[name.kind]}`);
}

function objectKeys(object: ts.ObjectLiteralExpression, what: string): string[] {
  const keys: string[] = [];
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property)) {
      keys.push(propertyKey(property.name, what));
    } else if (ts.isShorthandPropertyAssignment(property)) {
      refuse(`${what} has a shorthand property (${property.name.text})`);
    } else if (ts.isSpreadAssignment(property)) {
      refuse(`${what} has a spread (${property.getText()})`);
    } else if (
      ts.isMethodDeclaration(property) ||
      ts.isGetAccessorDeclaration(property) ||
      ts.isSetAccessorDeclaration(property)
    ) {
      refuse(`${what} has a method or accessor (${property.name.getText()})`);
    } else {
      refuse(`${what} has a member of kind ${ts.SyntaxKind[(property as ts.Node).kind]}`);
    }
  }
  return keys;
}

/** Every name in the set declared by `const HIDDEN_TOOL_NAMES = new Set([...])`. */
function readHiddenSet(source: string): string[] {
  const initializer = topLevelVariable(parse(source), "HIDDEN_TOOL_NAMES");
  if (
    !ts.isNewExpression(initializer) ||
    !ts.isIdentifier(initializer.expression) ||
    initializer.expression.text !== "Set"
  ) {
    refuse(
      `the initializer of HIDDEN_TOOL_NAMES is not \`new Set([...])\` with one array literal (${WRAPPER_NOTE})`,
    );
  }
  const args = initializer.arguments;
  if (!args || args.length !== 1) {
    refuse(
      `the initializer of HIDDEN_TOOL_NAMES is not \`new Set([...])\` with one array literal (${WRAPPER_NOTE})`,
    );
  }
  const argument = unwrap(args[0]);
  if (!ts.isArrayLiteralExpression(argument)) {
    refuse("the argument of `new Set(...)` for HIDDEN_TOOL_NAMES is not an array literal");
  }
  return argument.elements.map((element) => {
    const value = ts.isExpression(element) ? unwrap(element) : element;
    if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text;
    refuse(`an element of HIDDEN_TOOL_NAMES is not a string literal (${element.getText()})`);
  });
}

/** Every key of the object literal declared as `const TOOL_ACTION_LABELS = {...}`. */
function readLabelKeys(source: string): string[] {
  const initializer = topLevelVariable(parse(source), "TOOL_ACTION_LABELS");
  if (!ts.isObjectLiteralExpression(initializer)) {
    refuse(`the initializer of TOOL_ACTION_LABELS is not an object literal (${WRAPPER_NOTE})`);
  }
  return objectKeys(initializer, "TOOL_ACTION_LABELS");
}

/**
 * The way up from an expression through the wrappers that do not change what it
 * is: parentheses, a cast, `satisfies`, a non-null `!`. Returns the outermost one.
 */
function climb(node: ts.Node): ts.Node {
  const parent = node.parent;
  if (
    parent &&
    (ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isTypeAssertionExpression(parent) ||
      ts.isSatisfiesExpression(parent) ||
      ts.isNonNullExpression(parent)) &&
    parent.expression === node
  ) {
    return climb(parent);
  }
  return node;
}

/**
 * Is this access (a table member or element, wrappers included) the thing a
 * statement writes to? Decided by the operator, never by the kind of the parent
 * node: `++` and `--` write, `!` `+` `-` `~` `typeof` `void` read; an assignment
 * operator (`=` and every compound and logical one) writes only when the access
 * is its LEFT side; `delete` writes; so does a `for (... in/of ...)` target and
 * an array or object destructuring target of an assignment.
 */
function isWriteTarget(access: ts.Node): boolean {
  let outer = climb(access);
  for (;;) {
    const parent = outer.parent;
    if (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent)) {
      outer = climb(parent);
    } else if (ts.isSpreadAssignment(parent)) {
      outer = climb(parent.parent);
    } else if (ts.isPropertyAssignment(parent) && parent.initializer === outer) {
      outer = climb(parent.parent);
    } else {
      break;
    }
  }
  const parent = outer.parent;
  if (ts.isBinaryExpression(parent)) {
    return (
      parent.left === outer &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    );
  }
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    return (
      parent.operator === ts.SyntaxKind.PlusPlusToken ||
      parent.operator === ts.SyntaxKind.MinusMinusToken
    );
  }
  if (ts.isDeleteExpression(parent)) return true;
  if (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) {
    return parent.initializer === outer;
  }
  return false;
}

const SET_WRITE_MEMBERS = new Set(["add", "delete", "clear"]);
const TABLE_NAMES = ["HIDDEN_TOOL_NAMES", "TOOL_ACTION_LABELS"];

/** The names a binding (an identifier or a destructuring pattern) declares. */
function boundNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) boundNames(element.name, out);
  }
}

/**
 * The names a node declares for its own scope: a function's parameters, the
 * declarations directly in a block, a loop's declarations, a catch variable. A
 * table name declared there is another variable for the scope's whole body.
 */
function scopeNames(node: ts.Node): Set<string> {
  const names = new Set<string>();
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    for (const parameter of node.parameters) boundNames(parameter.name, names);
    if (ts.isFunctionExpression(node) && node.name) names.add(node.name.text);
  } else if (ts.isBlock(node) || ts.isModuleBlock(node)) {
    for (const statement of node.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          boundNames(declaration.name, names);
        }
      } else if (
        (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
        statement.name
      ) {
        names.add(statement.name.text);
      }
    }
  } else if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    for (const declaration of node.initializer.declarations) boundNames(declaration.name, names);
  } else if (ts.isCatchClause(node) && node.variableDeclaration) {
    boundNames(node.variableDeclaration.name, names);
  }
  return names;
}

/**
 * Does this identifier REFER to a variable? Not when it is the property name of a
 * member access, a property key of an object literal, a type or a class, a key in
 * a destructuring pattern, a qualified name's right part, or a label.
 */
function refersToVariable(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if (
    (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) &&
    parent.label === node
  ) {
    return false;
  }
  return true;
}

/**
 * The two tables may not be WRITTEN to elsewhere in the file, so a name cannot
 * enter them where the declaration reading above does not see it:
 * - the set: `.add`, `.delete`, `.clear` write; every other member is a read;
 * - the labels: a `TABLE[key]` or `TABLE.key` that is a write target (see
 *   isWriteTarget) writes; any other use of it is a read;
 * - the table assigned to itself (`TABLE = ...`, `[TABLE] = ...`) writes.
 * Every other use is a read and is allowed, a table handed on, copied or aliased
 * included (the stated limit in the header). Only an identifier that refers to the
 * table counts (see refersToVariable and scopeNames).
 */
function assertNoDirectWrites(source: string): void {
  const written = (name: string, where: ts.Node): never =>
    refuse(`${name} is written to outside its declaration (${where.getText()})`);
  const checkUse = (node: ts.Identifier): void => {
    const name = node.text;
    const declaration = node.parent;
    if (ts.isVariableDeclaration(declaration) && declaration.name === node) return;
    const base = climb(node);
    const holder = base.parent;
    if (
      (ts.isPropertyAccessExpression(holder) || ts.isElementAccessExpression(holder)) &&
      holder.expression === base
    ) {
      if (name === "HIDDEN_TOOL_NAMES") {
        let member: string | undefined;
        if (ts.isPropertyAccessExpression(holder)) {
          member = holder.name.text;
        } else if (
          ts.isStringLiteral(holder.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(holder.argumentExpression)
        ) {
          member = holder.argumentExpression.text;
        }
        if (member !== undefined && SET_WRITE_MEMBERS.has(member)) written(name, holder);
      }
      if (isWriteTarget(holder)) written(name, holder);
      return;
    }
    if (isWriteTarget(base)) written(name, base.parent);
  };
  const visit = (node: ts.Node, shadowed: ReadonlySet<string>): void => {
    let inner = shadowed;
    if (!ts.isSourceFile(node)) {
      const own = scopeNames(node);
      const hit = TABLE_NAMES.filter((name) => own.has(name));
      if (hit.length > 0) inner = new Set([...shadowed, ...hit]);
    }
    if (
      ts.isIdentifier(node) &&
      TABLE_NAMES.includes(node.text) &&
      !inner.has(node.text) &&
      refersToVariable(node)
    ) {
      checkUse(node);
    }
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  visit(parse(source), new Set());
}

/** Every key of the object literal a handler factory function returns. */
function readHandlerKeys(source: string, functionNames: string[]): Set<string> {
  const sf = parse(source);
  const keys = new Set<string>();
  for (const functionName of functionNames) {
    try {
      const body = topLevelFunction(sf, functionName);
      const returns = body.statements.filter(ts.isReturnStatement);
      if (returns.length !== 1 || !returns[0].expression) {
        refuse(`${functionName} does not have exactly one top-level return of a value`);
      }
      const returned = unwrap(returns[0].expression);
      if (!ts.isObjectLiteralExpression(returned)) {
        refuse(`${functionName} does not return an object literal`);
      }
      for (const key of objectKeys(returned, functionName)) keys.add(key);
    } catch (error) {
      throw new Error(
        `${(error as Error).message}. This test reads the tools a handler map registers from its source: ` +
          `keep ${functionName} a function at the top level of its file with one \`return { key: handler, ... }\` ` +
          "of a plain object literal, or extend the reader in this test to the new form.",
      );
    }
  }
  return keys;
}

// ---------------------------------------------------------------------------
// The assertion. It takes the three sources so the tests below can run it on
// modified COPIES of the text without touching a product file.
// ---------------------------------------------------------------------------

type Sources = { runtime: string; agentsHandlers: string; skillsHandlers: string };

const REAL: Sources = {
  runtime: runtimeSource,
  agentsHandlers: agentsHandlersSource,
  skillsHandlers: skillsHandlersSource,
};

const agentMetadataKeys = new Set([
  ...Object.keys(AGENT_BUILDER_TOOL_META),
  ...Object.keys(AGENTS_TOOL_META),
]);

/** Throws unless both tables hold exactly core's own registered tools. */
function assertTablesHoldCoreToolsOnly(sources: Sources): void {
  assertNoDirectWrites(sources.runtime);
  const hidden = readHiddenSet(sources.runtime);
  const labels = readLabelKeys(sources.runtime);
  const agentHandlers = readHandlerKeys(sources.agentsHandlers, AGENTS_HANDLER_FUNCTIONS);
  const skillsHandlers = readHandlerKeys(sources.skillsHandlers, SKILLS_HANDLER_FUNCTIONS);

  expect(hidden.length, "the hidden set was read").toBeGreaterThan(0);
  expect(labels.length, "the label table was read").toBeGreaterThan(0);
  expect(agentHandlers.size, "the agents handler keys were read").toBeGreaterThan(0);
  expect(skillsHandlers.size, "the skills handler keys were read").toBeGreaterThan(0);

  const names = [...hidden, ...labels];

  const notRegistered = names.filter(
    (name) => !agentHandlers.has(name) && !skillsHandlers.has(name),
  );
  expect(notRegistered, "names in the tables that no core handler map registers").toEqual([]);

  const agentNames = names.filter((name) => !SKILLS_TOOLS.includes(name));
  const noHandler = agentNames.filter((name) => !agentHandlers.has(name));
  expect(noHandler, "agents names in the tables without an agents handler").toEqual([]);
  const noMetadata = agentNames.filter((name) => !agentMetadataKeys.has(name));
  expect(noMetadata, "agents names in the tables without agents tool metadata").toEqual([]);

  const noSkillsHandler = SKILLS_TOOLS.filter((name) => !skillsHandlers.has(name));
  expect(noSkillsHandler, "written skills names without a skills handler").toEqual([]);

  expect([...hidden].sort(), "the hidden set").toEqual([...EXPECTED_HIDDEN].sort());
  expect([...labels].sort(), "the label table").toEqual([...EXPECTED_LABELS].sort());
}

// Modified COPIES of a source text for the self-tests below. They are made with the
// parser, never by matching the exact text of a declaration, so an ordinary edit of
// a product file (a wrapper, a type annotation, a reformat) cannot break them.

function splice(source: string, start: number, end: number, text: string): string {
  return source.slice(0, start) + text + source.slice(end);
}

function tableLiteral(
  sf: ts.SourceFile,
  tableName: string,
): ts.ObjectLiteralExpression | ts.ArrayLiteralExpression {
  const initializer = topLevelVariable(sf, tableName);
  if (ts.isObjectLiteralExpression(initializer)) return initializer;
  if (ts.isNewExpression(initializer) && initializer.arguments?.length === 1) {
    const argument = unwrap(initializer.arguments[0]);
    if (ts.isArrayLiteralExpression(argument)) return argument;
  }
  throw new Error(`${tableName} is not a literal table in the source under test`);
}

/** A copy with `insert` right after the opening bracket of the table's literal. */
function withInsertedInTable(source: string, tableName: string, insert: string): string {
  const sf = parse(source);
  const at = tableLiteral(sf, tableName).getStart(sf) + 1;
  return splice(source, at, at, `\n${insert}`);
}

/** A copy whose table declaration has another name. */
function withRenamedTable(source: string, tableName: string, newName: string): string {
  const sf = parse(source);
  const declaration = topLevelDeclaration(sf, tableName);
  return splice(source, declaration.name.getStart(sf), declaration.name.getEnd(), newName);
}

/** A copy whose table initializer is wrapped as `<before>initializer<after>`. */
function withWrappedInitializer(
  source: string,
  tableName: string,
  before: string,
  after: string,
): string {
  const sf = parse(source);
  const initializer = topLevelDeclaration(sf, tableName).initializer!;
  return splice(
    source,
    initializer.getStart(sf),
    initializer.getEnd(),
    `${before}${initializer.getText(sf)}${after}`,
  );
}

function handlerLiteral(sf: ts.SourceFile, functionName: string): ts.ObjectLiteralExpression {
  const body = topLevelFunction(sf, functionName);
  const returned = body.statements.find(ts.isReturnStatement)?.expression;
  const literal = returned ? unwrap(returned) : undefined;
  if (!literal || !ts.isObjectLiteralExpression(literal)) {
    throw new Error(`${functionName} does not return an object literal in the source under test`);
  }
  return literal;
}

/** A copy of a handler source with `insert` right after the opening brace of the returned map. */
function withInsertedInHandlerMap(source: string, functionName: string, insert: string): string {
  const sf = parse(source);
  const at = handlerLiteral(sf, functionName).getStart(sf) + 1;
  return splice(source, at, at, `\n${insert}`);
}

/** A copy of a handler source whose key `key` is written as `keyText`. */
function withHandlerKeyWritten(
  source: string,
  functionName: string,
  key: string,
  keyText: string,
): string {
  const sf = parse(source);
  const property = handlerLiteral(sf, functionName).properties.find(
    (candidate): candidate is ts.PropertyAssignment =>
      ts.isPropertyAssignment(candidate) && propertyKey(candidate.name, functionName) === key,
  );
  expect(property, `${key} is a key of ${functionName}`).toBeDefined();
  return splice(source, property!.name.getStart(sf), property!.name.getEnd(), keyText);
}

function runtimeWith(runtime: string): Sources {
  return { ...REAL, runtime };
}

describe("runtime tool-name tables hold core's own tools only", () => {
  it("the hidden set and the label table are exactly core's own tools", () => {
    expect(() => assertTablesHoldCoreToolsOnly(REAL)).not.toThrow();
  });

  it("reads every element and every key of the two tables", () => {
    expect(readHiddenSet(runtimeSource).sort()).toEqual([...EXPECTED_HIDDEN].sort());
    expect(readLabelKeys(runtimeSource).sort()).toEqual([...EXPECTED_LABELS].sort());
  });

  it.each([...EXPECTED_HIDDEN.filter((name) => !SKILLS_TOOLS.includes(name)), ...EXPECTED_LABELS])(
    "%s has an agents handler and agents tool metadata",
    (name) => {
      expect(readHandlerKeys(agentsHandlersSource, AGENTS_HANDLER_FUNCTIONS).has(name)).toBe(true);
      expect(agentMetadataKeys.has(name)).toBe(true);
    },
  );

  it.each(SKILLS_TOOLS)("%s is a key of the skills handler map", (name) => {
    expect(readHandlerKeys(skillsHandlersSource, SKILLS_HANDLER_FUNCTIONS).has(name)).toBe(true);
  });

  describe("the label table refuses", () => {
    const FOREIGN = /acme_widget_publish/;
    const insertIntoLabels = (insert: string) =>
      runtimeWith(withInsertedInTable(runtimeSource, "TOOL_ACTION_LABELS", insert));

    it("an unquoted key", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoLabels('  acme_widget_publish: "Widget published",')),
      ).toThrow(FOREIGN);
    });

    it("a double-quoted key", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoLabels('  "acme_widget_publish": "Widget published",')),
      ).toThrow(FOREIGN);
    });

    it("a single-quoted key", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoLabels("  'acme_widget_publish': \"Widget published\",")),
      ).toThrow(FOREIGN);
    });

    it("a template-literal key in brackets", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(
          insertIntoLabels('  [`acme_widget_publish`]: "Widget published",'),
        ),
      ).toThrow(FOREIGN);
    });

    it("a numeric key", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoLabels('  7: "Widget published",')),
      ).toThrow(/'7'/);
    });

    it("a spread", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoLabels("  ...EXTRA_LABELS,")),
      ).toThrow(/has a spread/);
    });

    it("a computed key that is not a literal", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoLabels('  [SOME_NAME]: "Widget published",')),
      ).toThrow(/computed key that is not a literal/);
    });

    it("a template-literal key with a substitution in brackets", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(
          insertIntoLabels('  [`acme_$' + '{"widget"}_publish`]: "Widget published",'),
        ),
      ).toThrow(/computed key that is not a literal/);
    });

    it("a method", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoLabels("  acme_widget_publish() { return 'x'; },")),
      ).toThrow(/has a method or accessor/);
    });

    it("a shorthand property", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoLabels("  acme_widget_publish,")),
      ).toThrow(/has a shorthand property/);
    });

    it("a declaration that was renamed or moved", () => {
      const renamed = withRenamedTable(runtimeSource, "TOOL_ACTION_LABELS", "TOOL_LABELS");
      expect(() => assertTablesHoldCoreToolsOnly(runtimeWith(renamed))).toThrow(
        /TOOL_ACTION_LABELS is declared 0 times/,
      );
    });

    it("an initializer that is not the plain object literal", () => {
      const built = withWrappedInitializer(
        runtimeSource,
        "TOOL_ACTION_LABELS",
        "buildLabels(",
        ")",
      );
      expect(() => assertTablesHoldCoreToolsOnly(runtimeWith(built))).toThrow(
        /initializer of TOOL_ACTION_LABELS is not an object literal/,
      );
    });
  });

  describe("the hidden set refuses", () => {
    const FOREIGN = /acme_widget_publish/;
    const insertIntoHidden = (insert: string) =>
      runtimeWith(withInsertedInTable(runtimeSource, "HIDDEN_TOOL_NAMES", insert));

    it("a double-quoted name", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoHidden('  "acme_widget_publish",')),
      ).toThrow(FOREIGN);
    });

    it("a single-quoted name", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoHidden("  'acme_widget_publish',")),
      ).toThrow(FOREIGN);
    });

    it("a template-literal name", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoHidden("  `acme_widget_publish`,")),
      ).toThrow(FOREIGN);
    });

    it("a spread element", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoHidden("  ...EXTRA_HIDDEN,")),
      ).toThrow(/not a string literal/);
    });

    it("an element that is not a string literal", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoHidden("  SOME_NAME,")),
      ).toThrow(/not a string literal/);
    });

    it("a declaration that was renamed or moved", () => {
      const renamed = withRenamedTable(runtimeSource, "HIDDEN_TOOL_NAMES", "HIDDEN_NAMES");
      expect(() => assertTablesHoldCoreToolsOnly(runtimeWith(renamed))).toThrow(
        /HIDDEN_TOOL_NAMES is declared 0 times/,
      );
    });

    it("an initializer that is not `new Set([...])`", () => {
      const built = withWrappedInitializer(runtimeSource, "HIDDEN_TOOL_NAMES", "makeSet(", ")");
      expect(() => assertTablesHoldCoreToolsOnly(runtimeWith(built))).toThrow(
        /initializer of HIDDEN_TOOL_NAMES is not `new Set/,
      );
    });

    it("a registered core tool that is not one of the written names", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(insertIntoHidden('  "agents_list",')),
      ).toThrow(/the hidden set/);
    });
  });

  describe("uses of the tables outside their declarations", () => {
    // The leading `;` keeps a statement that starts with `[` or `(` a statement of its own.
    const appended = (statement: string) => runtimeWith(`${runtimeSource}\n;${statement}\n`);

    const READS = [
      "const r = !TOOL_ACTION_LABELS[toolName];",
      "const r = +TOOL_ACTION_LABELS[toolName];",
      "const r = -TOOL_ACTION_LABELS[toolName];",
      "const r = ~TOOL_ACTION_LABELS[toolName];",
      "const r = typeof TOOL_ACTION_LABELS[toolName];",
      "const r = void TOOL_ACTION_LABELS[toolName];",
      'const r = TOOL_ACTION_LABELS[toolName] === "x";',
      "const r = toolName in TOOL_ACTION_LABELS;",
      "const r = f(TOOL_ACTION_LABELS[toolName]);",
      "const r = `${TOOL_ACTION_LABELS[toolName]}`;",
      'const r = c ? TOOL_ACTION_LABELS[toolName] : "";',
      "const r = [...TOOL_ACTION_LABELS[toolName]];",
      "const r = TOOL_ACTION_LABELS?.[toolName];",
      "const r = TOOL_ACTION_LABELS[toolName]!;",
      "const r = (TOOL_ACTION_LABELS[toolName])!;",
      "const r = TOOL_ACTION_LABELS[toolName] as string;",
      "const r = (TOOL_ACTION_LABELS as Record<string, string>)[toolName];",
      "const r = TOOL_ACTION_LABELS[toolName] satisfies string;",
      "let x = 1; x = TOOL_ACTION_LABELS[toolName];",
      'let x = 1; x += TOOL_ACTION_LABELS[toolName] ?? "z";',
      "const r = TOOL_ACTION_LABELS.agent_source_list;",
      "const r = TOOL_ACTION_LABELS.hasOwnProperty(toolName);",
      "const r = [TOOL_ACTION_LABELS[toolName]];",
      "type Keys = keyof typeof TOOL_ACTION_LABELS;",
      "for (const key in TOOL_ACTION_LABELS) { f(key); }",
      "const r = HIDDEN_TOOL_NAMES.has(toolName);",
      "const r = !HIDDEN_TOOL_NAMES.has(toolName);",
      "const r = HIDDEN_TOOL_NAMES.size;",
      "HIDDEN_TOOL_NAMES.forEach((name) => f(name));",
      "const r = [...HIDDEN_TOOL_NAMES];",
      "for (const name of HIDDEN_TOOL_NAMES) { f(name); }",
      "const r = [...HIDDEN_TOOL_NAMES.values()];",
      "const r = (HIDDEN_TOOL_NAMES as Set<string>).has(toolName);",
    ];

    const WRITES = [
      'TOOL_ACTION_LABELS[toolName] = "x";',
      'TOOL_ACTION_LABELS.acme_widget_publish = "x";',
      'TOOL_ACTION_LABELS[toolName] += "x";',
      'TOOL_ACTION_LABELS[toolName] ||= "x";',
      'TOOL_ACTION_LABELS[toolName] &&= "x";',
      'TOOL_ACTION_LABELS[toolName] ??= "x";',
      '(TOOL_ACTION_LABELS[toolName]) = "x";',
      'TOOL_ACTION_LABELS[toolName]! = "x";',
      '(TOOL_ACTION_LABELS as Record<string, string>)[toolName] = "x";',
      "TOOL_ACTION_LABELS[toolName]++;",
      "--TOOL_ACTION_LABELS[toolName];",
      "delete TOOL_ACTION_LABELS[toolName];",
      "delete (TOOL_ACTION_LABELS[toolName]);",
      "for (TOOL_ACTION_LABELS[toolName] of xs) { f(); }",
      '[TOOL_ACTION_LABELS[toolName]] = ["x"];',
      '({ a: TOOL_ACTION_LABELS[toolName] } = { a: "x" });',
      "[...TOOL_ACTION_LABELS[toolName]] = xs;",
      'HIDDEN_TOOL_NAMES.add("acme_widget_publish");',
      'HIDDEN_TOOL_NAMES.delete("agent_run_list");',
      "HIDDEN_TOOL_NAMES.clear();",
      '(HIDDEN_TOOL_NAMES as Set<string>).add("acme_widget_publish");',
      "HIDDEN_TOOL_NAMES.size = 0;",
      'HIDDEN_TOOL_NAMES["add"]("acme_widget_publish");',
      "TOOL_ACTION_LABELS = {};",
      "HIDDEN_TOOL_NAMES = new Set();",
    ];

    // Ordinary reads of the whole table or set: allowed (see the stated limit in the header).
    const HANDED_ON = [
      "const r = Object.keys(TOOL_ACTION_LABELS);",
      "const r = Object.entries(TOOL_ACTION_LABELS);",
      "const r = Object.values(TOOL_ACTION_LABELS);",
      "const alias = TOOL_ACTION_LABELS;",
      "const alias = HIDDEN_TOOL_NAMES;",
      'const copy = { ...TOOL_ACTION_LABELS, other: "x" };',
      "const copy = new Set(HIDDEN_TOOL_NAMES);",
      "f(HIDDEN_TOOL_NAMES);",
      "f(TOOL_ACTION_LABELS);",
      "const o = { TOOL_ACTION_LABELS };",
      "function get() { return HIDDEN_TOOL_NAMES; }",
      "export { HIDDEN_TOOL_NAMES };",
      "export { TOOL_ACTION_LABELS };",
    ];

    // Not a write by this test's reading: a set member that is not a writer is a read.
    const OTHER_SET_MEMBERS = [
      "HIDDEN_TOOL_NAMES.acme();",
      "const r = HIDDEN_TOOL_NAMES[0];",
      'const r = HIDDEN_TOOL_NAMES["has"](toolName);',
      "const r = HIDDEN_TOOL_NAMES[member];",
    ];

    // An identifier that is not the table: skipped, whatever is done with it.
    const NOT_THE_TABLE = [
      "foo.HIDDEN_TOOL_NAMES = x;",
      'foo.TOOL_ACTION_LABELS["a"] = "x";',
      "const o = { HIDDEN_TOOL_NAMES: 1, TOOL_ACTION_LABELS: 2 };",
      "type T = { TOOL_ACTION_LABELS: string; HIDDEN_TOOL_NAMES: Set<string> };",
      "class C { TOOL_ACTION_LABELS = {}; }",
      "const { HIDDEN_TOOL_NAMES: renamed } = o;",
      'function f(HIDDEN_TOOL_NAMES: Set<string>) { HIDDEN_TOOL_NAMES.add("x"); }',
      'const g = (TOOL_ACTION_LABELS: Record<string, string>) => { TOOL_ACTION_LABELS["a"] = "x"; };',
      'function h() { const TOOL_ACTION_LABELS: Record<string, string> = {}; TOOL_ACTION_LABELS["a"] = "x"; }',
      'function i({ HIDDEN_TOOL_NAMES }: { HIDDEN_TOOL_NAMES: Set<string> }) { HIDDEN_TOOL_NAMES.add("x"); }',
      'if (c) { let HIDDEN_TOOL_NAMES = new Set<string>(); HIDDEN_TOOL_NAMES.add("x"); }',
      'for (const TOOL_ACTION_LABELS of xs) { TOOL_ACTION_LABELS["a"] = "x"; }',
      'try { f(); } catch (TOOL_ACTION_LABELS) { TOOL_ACTION_LABELS["a"] = "x"; }',
      "HIDDEN_TOOL_NAMES: for (;;) { break HIDDEN_TOOL_NAMES; }",
    ];

    // A write in a scope that does NOT shadow the table it writes to.
    const NOT_SHADOWED = [
      'function f(other: string) { HIDDEN_TOOL_NAMES.add("x"); }',
      'function f() { const x = 1; TOOL_ACTION_LABELS["a"] = "x"; }',
      'function f(TOOL_ACTION_LABELS: string) { HIDDEN_TOOL_NAMES.add("x"); }',
      'function f() { const HIDDEN_TOOL_NAMES = 1; } HIDDEN_TOOL_NAMES.add("x");',
    ];

    it.each(READS)("stays green for the read %s", (statement) => {
      expect(() => assertTablesHoldCoreToolsOnly(appended(statement))).not.toThrow();
    });

    it.each(WRITES)("refuses the write %s", (statement) => {
      expect(() => assertTablesHoldCoreToolsOnly(appended(statement))).toThrow(
        /is written to outside its declaration/,
      );
    });

    it.each(HANDED_ON)("stays green when a table is handed on: %s", (statement) => {
      expect(() => assertTablesHoldCoreToolsOnly(appended(statement))).not.toThrow();
    });

    it.each(OTHER_SET_MEMBERS)("stays green for the set member read %s", (statement) => {
      expect(() => assertTablesHoldCoreToolsOnly(appended(statement))).not.toThrow();
    });

    it.each(NOT_THE_TABLE)("skips an identifier that is not the table: %s", (statement) => {
      expect(() => assertTablesHoldCoreToolsOnly(appended(statement))).not.toThrow();
    });

    it.each(NOT_SHADOWED)("still refuses a write where nothing shadows: %s", (statement) => {
      expect(() => assertTablesHoldCoreToolsOnly(appended(statement))).toThrow(
        /is written to outside its declaration/,
      );
    });

    it("documents the stated limit: a table aliased and then written through the alias is not caught", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(
          appended('const alias = TOOL_ACTION_LABELS; alias["acme_widget_publish"] = "x";'),
        ),
      ).not.toThrow();
    });
  });

  describe("the initializer of a table", () => {
    const labelsWith = (initializer: string) => `const TOOL_ACTION_LABELS = ${initializer};`;
    const hiddenWith = (initializer: string) => `const HIDDEN_TOOL_NAMES = ${initializer};`;

    it.each([
      '{ "a": "x", b: "y" }',
      '{ "a": "x", b: "y" } as const',
      '{ "a": "x", b: "y" } satisfies Record<string, string>',
      'Object.freeze({ "a": "x", b: "y" })',
      'Object.freeze({ "a": "x", b: "y" } as const)',
      'Object.freeze({ "a": "x", b: "y" }) as Readonly<Record<string, string>>',
      '({ "a": "x", b: "y" })',
    ])("reads the label keys of %s", (initializer) => {
      expect(readLabelKeys(labelsWith(initializer))).toEqual(["a", "b"]);
    });

    it.each([
      'new Set(["a", "b"])',
      'new Set(["a", "b"] as const)',
      'new Set<string>(["a", "b"])',
      'Object.freeze(new Set(["a", "b"]))',
      '(new Set(["a", "b"]) satisfies ReadonlySet<string>)',
    ])("reads the hidden names of %s", (initializer) => {
      expect(readHiddenSet(hiddenWith(initializer))).toEqual(["a", "b"]);
    });

    it.each([
      "buildLabels({ a: 'x' })",
      "Object.assign({}, { a: 'x' })",
      "Object.freeze(buildLabels({ a: 'x' }))",
      "Object.freeze({ a: 'x' }, extra)",
      "Object.create(null)",
    ])("refuses %s as a label initializer and says why", (initializer) => {
      expect(() => readLabelKeys(labelsWith(initializer))).toThrow(
        /initializer of TOOL_ACTION_LABELS is not an object literal \(the test reads the plain literal/,
      );
    });

    it.each(["makeSet(['a'])", "Object.freeze(makeSet(['a']))", "new Map([['a', 1]])"])(
      "refuses %s as a hidden-set initializer and says why",
      (initializer) => {
        expect(() => readHiddenSet(hiddenWith(initializer))).toThrow(
          /initializer of HIDDEN_TOOL_NAMES is not `new Set\(\[\.\.\.\]\)`.*any other wrapper hides the names/,
        );
      },
    );
  });

  describe("the handler maps", () => {
    it("turn the test red when an agents handler is removed or renamed while its metadata stays", () => {
      const renamed = withHandlerKeyWritten(
        agentsHandlersSource,
        "createAgentBuilderPrimitiveHandlers",
        "agent_run_list",
        "agent_run_list_renamed",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, agentsHandlers: renamed }),
      ).toThrow(/without an agents handler|no core handler map registers/);
      expect(agentMetadataKeys.has("agent_run_list")).toBe(true);
    });

    it("turn the test red when a skills handler is renamed", () => {
      const renamed = withHandlerKeyWritten(
        skillsHandlersSource,
        "createSkillsPrimitiveHandlers",
        "skills_catalog_list",
        '"skills_catalog_list_renamed"',
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, skillsHandlers: renamed }),
      ).toThrow(/no core handler map registers|without a skills handler/);
    });

    it("are still read when a skills handler key is unquoted or single-quoted", () => {
      const unquoted = withHandlerKeyWritten(
        skillsHandlersSource,
        "createSkillsPrimitiveHandlers",
        "skills_catalog_list",
        "skills_catalog_list",
      );
      const singleQuoted = withHandlerKeyWritten(
        unquoted,
        "createSkillsPrimitiveHandlers",
        "skills_installed_get",
        "'skills_installed_get'",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, skillsHandlers: singleQuoted }),
      ).not.toThrow();
    });

    it("refuse a spread in the skills handler map", () => {
      const spread = withInsertedInHandlerMap(
        skillsHandlersSource,
        "createSkillsPrimitiveHandlers",
        "...OTHER_HANDLERS,",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, skillsHandlers: spread }),
      ).toThrow(/has a spread/);
    });

    it("refuse a spread in an agents handler map", () => {
      const spread = withInsertedInHandlerMap(
        agentsHandlersSource,
        "createAgentBuilderPrimitiveHandlers",
        "...OTHER_HANDLERS,",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, agentsHandlers: spread }),
      ).toThrow(/has a spread/);
    });

    it("say what to do when a handler map cannot be read", () => {
      const spread = withInsertedInHandlerMap(
        agentsHandlersSource,
        "createAgentBuilderPrimitiveHandlers",
        "...OTHER_HANDLERS,",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, agentsHandlers: spread }),
      ).toThrow(/keep createAgentBuilderPrimitiveHandlers a function at the top level.*extend the reader/);
    });

    it("refuse a computed key in the skills handler map", () => {
      const computed = withHandlerKeyWritten(
        skillsHandlersSource,
        "createSkillsPrimitiveHandlers",
        "skills_catalog_list",
        "[SOME_NAME]",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, skillsHandlers: computed }),
      ).toThrow(/computed key that is not a literal/);
    });
  });
});
