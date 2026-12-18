// The chat runtime's two tool-name tables (the hidden set and the action
// labels in ../runtime.ts) hold core's own tools only.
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
// template key). The initializer may be the plain literal, optionally wrapped in
// parentheses, `as const`, `satisfies ...` or `Object.freeze(...)`. The test
// REFUSES, with a failing test, whatever it cannot name statically: a computed
// key that is not a literal, a spread, a method, a shorthand property, a set
// element that is not a string literal, a declaration that is missing or moved,
// or an initializer that is not one of those forms. A refactor of the product
// tables that hides the names therefore turns this test red instead of being
// read as empty.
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
// Limit: This test reads the two tables' declarations. A line elsewhere that adds
// a name to a table after its declaration (for example `HIDDEN_TOOL_NAMES.add(...)`)
// is not read.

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

function topLevelVariable(sf: ts.SourceFile, name: string): ts.Expression {
  return unwrapInitializer(topLevelDeclaration(sf, name).initializer!);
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

// ---------------------------------------------------------------------------
// Modified COPIES of a source text for the self-tests below. They are made with
// the parser, never by matching the exact text of a declaration, so an ordinary
// edit of a product file (a wrapper, a type annotation, a reformat) cannot break
// them.
// ---------------------------------------------------------------------------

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
      const built = withWrappedInitializer(runtimeSource, "TOOL_ACTION_LABELS", "buildLabels(", ")");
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

    it("keeps the real tables green when they are wrapped in `Object.freeze`", () => {
      const frozen = withWrappedInitializer(
        withWrappedInitializer(runtimeSource, "TOOL_ACTION_LABELS", "Object.freeze(", ")"),
        "HIDDEN_TOOL_NAMES",
        "Object.freeze(",
        ")",
      );
      expect(() => assertTablesHoldCoreToolsOnly(runtimeWith(frozen))).not.toThrow();
      expect(() =>
        assertTablesHoldCoreToolsOnly(
          runtimeWith(withInsertedInTable(frozen, "TOOL_ACTION_LABELS", "  acme_widget_publish: 'x',")),
        ),
      ).toThrow(/acme_widget_publish/);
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

    it("refuse a spread in an agents handler map and say what to do", () => {
      const spread = withInsertedInHandlerMap(
        agentsHandlersSource,
        "createAgentBuilderPrimitiveHandlers",
        "...OTHER_HANDLERS,",
      );
      expect(() =>
        assertTablesHoldCoreToolsOnly({ ...REAL, agentsHandlers: spread }),
      ).toThrow(/has a spread.*keep createAgentBuilderPrimitiveHandlers a function at the top level.*extend the reader/);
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
