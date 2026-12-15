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
// The two tables may also only be READ elsewhere in runtime.ts (`.has(...)` on the
// set, `TABLE[key]` on the labels); an `.add`, an assignment, or passing a table to
// a function is refused, since it would change the table where the declaration
// reading does not see it.
//
// Not read (stated limits): other code in runtime.ts that decides on a tool name
// without using the two tables (for example a name comparison of its own), and
// whether a registered handler is actually served at run time.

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

const HIDDEN_START = "const HIDDEN_TOOL_NAMES = new Set([";
const LABELS_START = "const TOOL_ACTION_LABELS: Record<string, string> = {";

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

function topLevelVariable(sf: ts.SourceFile, name: string): ts.Expression {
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
  const initializer = found[0].initializer;
  if (!initializer) refuse(`${name} has no initializer`);
  return unwrap(initializer);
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
    refuse("the initializer of HIDDEN_TOOL_NAMES is not `new Set([...])` with one array literal");
  }
  const args = initializer.arguments;
  if (!args || args.length !== 1) {
    refuse("the initializer of HIDDEN_TOOL_NAMES is not `new Set([...])` with one array literal");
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
    refuse("the initializer of TOOL_ACTION_LABELS is not an object literal");
  }
  return objectKeys(initializer, "TOOL_ACTION_LABELS");
}

/**
 * The two tables may only be READ elsewhere in the file: `HIDDEN_TOOL_NAMES.has(...)`
 * and `TOOL_ACTION_LABELS[...]` outside an assignment. Any other use (an `.add`, an
 * assignment to a key, passing the table to a function) is a way to change what the
 * table holds that the declaration reading above would not see, so it is refused.
 */
function assertTablesAreOnlyRead(source: string): void {
  const isAssignmentTarget = (node: ts.Node): boolean => {
    const parent = node.parent;
    if (ts.isBinaryExpression(parent)) {
      return (
        parent.left === node &&
        parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      );
    }
    return (
      ts.isDeleteExpression(parent) ||
      ts.isPrefixUnaryExpression(parent) ||
      ts.isPostfixUnaryExpression(parent)
    );
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      (node.text === "HIDDEN_TOOL_NAMES" || node.text === "TOOL_ACTION_LABELS")
    ) {
      const parent = node.parent;
      const isDeclaration = ts.isVariableDeclaration(parent) && parent.name === node;
      const isHas =
        node.text === "HIDDEN_TOOL_NAMES" &&
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        parent.name.text === "has" &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent;
      const isRead =
        node.text === "TOOL_ACTION_LABELS" &&
        ts.isElementAccessExpression(parent) &&
        parent.expression === node &&
        !isAssignmentTarget(parent);
      if (!isDeclaration && !isHas && !isRead) {
        refuse(`${node.text} has a use other than its declaration and a read (${parent.getText()})`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(source));
}

/** Every key of the object literal a handler factory function returns. */
function readHandlerKeys(source: string, functionNames: string[]): Set<string> {
  const sf = parse(source);
  const keys = new Set<string>();
  for (const functionName of functionNames) {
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
  assertTablesAreOnlyRead(sources.runtime);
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

function withInserted(source: string, marker: string, insert: string): string {
  expect(source.split(marker).length - 1, `${marker} occurs once`).toBe(1);
  return source.replace(marker, () => `${marker}\n${insert}`);
}

function withReplaced(source: string, marker: string, replacement: string): string {
  expect(source.split(marker).length - 1, `${marker} occurs once`).toBe(1);
  return source.replace(marker, () => replacement);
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
      runtimeWith(withInserted(runtimeSource, LABELS_START, insert));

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
      const renamed = withReplaced(
        runtimeSource,
        "const TOOL_ACTION_LABELS: Record<string, string> = {",
        "const TOOL_LABELS: Record<string, string> = {",
      );
      expect(() => assertTablesHoldCoreToolsOnly(runtimeWith(renamed))).toThrow(
        /TOOL_ACTION_LABELS is declared 0 times/,
      );
    });

    it("an initializer that is not the plain object literal", () => {
      const built = withReplaced(
        runtimeSource,
        "const TOOL_ACTION_LABELS: Record<string, string> = {",
        "const TOOL_ACTION_LABELS: Record<string, string> = buildLabels({",
      );
      expect(() => assertTablesHoldCoreToolsOnly(runtimeWith(built))).toThrow(
        /initializer of TOOL_ACTION_LABELS is not an object literal/,
      );
    });
  });

  describe("the hidden set refuses", () => {
    const FOREIGN = /acme_widget_publish/;
    const insertIntoHidden = (insert: string) =>
      runtimeWith(withInserted(runtimeSource, HIDDEN_START, insert));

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
      const renamed = withReplaced(
        runtimeSource,
        "const HIDDEN_TOOL_NAMES = new Set([",
        "const HIDDEN_NAMES = new Set([",
      );
      expect(() => assertTablesHoldCoreToolsOnly(runtimeWith(renamed))).toThrow(
        /HIDDEN_TOOL_NAMES is declared 0 times/,
      );
    });

    it("an initializer that is not `new Set([...])`", () => {
      const built = withReplaced(
        runtimeSource,
        "const HIDDEN_TOOL_NAMES = new Set([",
        "const HIDDEN_TOOL_NAMES = makeSet([",
      );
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

  describe("a change of the tables from outside their declarations is refused", () => {
    const appended = (statement: string) => runtimeWith(`${runtimeSource}\n${statement}\n`);

    it("an `.add` on the hidden set", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(appended('HIDDEN_TOOL_NAMES.add("acme_widget_publish");')),
      ).toThrow(/has a use other than its declaration and a read/);
    });

    it("an assignment to a key of the label table", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(
          appended('TOOL_ACTION_LABELS["acme_widget_publish"] = "Widget published";'),
        ),
      ).toThrow(/has a use other than its declaration and a read/);
    });

    it("the label table passed to a function", () => {
      expect(() =>
        assertTablesHoldCoreToolsOnly(
          appended('Object.assign(TOOL_ACTION_LABELS, { acme_widget_publish: "Widget published" });'),
        ),
      ).toThrow(/has a use other than its declaration and a read/);
    });
  });

  describe("the handler maps", () => {
    it("turn the test red when an agents handler is removed or renamed while its metadata stays", () => {
      const renamed = withReplaced(
        agentsHandlersSource,
        "    agent_run_list: (req) =>",
        "    agent_run_list_renamed: (req) =>",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, agentsHandlers: renamed }),
      ).toThrow(/without an agents handler|no core handler map registers/);
      expect(agentMetadataKeys.has("agent_run_list")).toBe(true);
    });

    it("turn the test red when a skills handler is renamed", () => {
      const renamed = withReplaced(
        skillsHandlersSource,
        '    "skills_catalog_list": async',
        '    "skills_catalog_list_renamed": async',
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, skillsHandlers: renamed }),
      ).toThrow(/no core handler map registers|without a skills handler/);
    });

    it("are still read when a skills handler key is unquoted or single-quoted", () => {
      const unquoted = withReplaced(
        skillsHandlersSource,
        '    "skills_catalog_list": async',
        "    skills_catalog_list: async",
      );
      const singleQuoted = withReplaced(
        unquoted,
        '    "skills_installed_get": async',
        "    'skills_installed_get': async",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, skillsHandlers: singleQuoted }),
      ).not.toThrow();
    });

    it("refuse a spread in the skills handler map", () => {
      const spread = withInserted(
        skillsHandlersSource,
        "export function createSkillsPrimitiveHandlers() {\n  return {",
        "    ...OTHER_HANDLERS,",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, skillsHandlers: spread }),
      ).toThrow(/has a spread/);
    });

    it("refuse a spread in an agents handler map", () => {
      const spread = withReplaced(
        agentsHandlersSource,
        "  return {\n    agent_compile: (req) =>",
        "  return {\n    ...OTHER_HANDLERS,\n    agent_compile: (req) =>",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, agentsHandlers: spread }),
      ).toThrow(/has a spread/);
    });

    it("refuse a computed key in the skills handler map", () => {
      const computed = withReplaced(
        skillsHandlersSource,
        '    "skills_catalog_list": async',
        "    [SOME_NAME]: async",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, skillsHandlers: computed }),
      ).toThrow(/computed key that is not a literal/);
    });
  });
});
