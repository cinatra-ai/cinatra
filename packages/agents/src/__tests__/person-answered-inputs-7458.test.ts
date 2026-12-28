/**
 * cinatra#7458 — which doors may record a setup answer as the person's own. Only the signed-in person's Continue and the
 * website widget's Continue do. Every other change of the inputs drops the record of a value it changes. A start that brings its inputs (the run tool, the chat's named start, another service, a
 * schedule, a copy) and every other answer road leave the record alone.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../../../..");
const sources = ["src", ...readdirSync(join(ROOT, "packages")).map((name) => `packages/${name}/src`)].flatMap((dir) => {
  try {
    return readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" }).map((file) => join(dir, file));
  } catch { return []; }
}).filter((file) => /\.tsx?$/.test(file) && !/__tests__|\.test\.|node_modules/.test(file))
  .map((file) => ({ file, text: readFileSync(join(ROOT, file), "utf8") }));
const naming = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();

describe("the record of a person's setup answers", () => {
  /** Every node of a module, with the name of the function it stands in. */
  const nodesOf = (file: string) => {
    const found: Array<[ts.Node, string]> = [];
    const visit = (node: ts.Node, inside: string) => {
      const own = ts.isFunctionLike(node) && node.name ? node.name.getText()
        : ts.isVariableDeclaration(node) && node.initializer && ts.isFunctionLike(node.initializer) ? node.name.getText() : inside;
      found.push([node, own]);
      ts.forEachChild(node, (child) => visit(child, own));
    };
    visit(ts.createSourceFile(file, sources.find((source) => source.file === file)!.text, ts.ScriptTarget.Latest, true), "");
    return found;
  };
  /** The nodes of `files` of the given kind, one entry for each, as `file function`. */
  const places = (files: string[], is: (node: ts.Node) => boolean) => files.flatMap((file) =>
    nodesOf(file).filter(([node]) => is(node)).map(([, inside]) => `${file} ${inside}`)).sort();
  /** A value given to the column: a member of an object, an assignment, or the column's name in a statement. */
  const gives = (column: string, sqlName: string) => (node: ts.Node) =>
    ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && node.name.getText().replace(/["'`]/g, "") === column) ||
    (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      (ts.isPropertyAccessExpression(node.left) ? node.left.name.text === column
        : ts.isElementAccessExpression(node.left) && node.left.argumentExpression.getText().includes(column))) ||
    ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && node.getText().includes(sqlName));
  const HELPER = "packages/agents/src/person-answered-inputs.ts runInputsWrite";
  const RESUME = "packages/agents/src/resume-run-from-setup-approval.ts resumeRunFromSetupApproval";
  const CORRECT = "packages/agents/src/store.ts updateAgentRunInputParams";

  it("is given a value by the one helper that writes it with the inputs, and by nothing else", () => {
    // red-first-expect: every place that gives the record a value
    expect(places(naming(/personAnsweredInputs|person_answered_inputs/), gives("personAnsweredInputs", "person_answered_inputs")),
      "every place that gives the record a value").toEqual([
      HELPER,
      // The column's declaration: its member and its name in SQL.
      "packages/agents/src/schema.ts ", "packages/agents/src/schema.ts ",
      "src/lib/agent-run-created-at-schema.ts agentRunPersonAnsweredInputsSchemaQueries",
    ]);
    expect(places(naming(/runInputsWrite/), (node) => ts.isIdentifier(node) && node.text === "runInputsWrite" &&
      !ts.isImportSpecifier(node.parent) && !ts.isVariableDeclaration(node.parent))).toEqual([RESUME, CORRECT]);
    expect(naming(/personAnswers:/)).toEqual([
      "packages/agents/src/review-task-actions.ts",
      "packages/agents/src/run-action-decision-consumption.ts",
    ]);
  });

  it("goes along with every single change of the inputs of a run", () => {
    const setOfRuns = (node: ts.Node): node is ts.CallExpression => ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "set" && /\.update\(\s*agentRuns\s*\)$/.test(node.expression.expression.getText());
    const files = naming(/\bagentRuns\b/);
    // No write of a run names the inputs itself: each takes both columns from the helper.
    expect(places(files, (node) => setOfRuns(node) && /\binputParams\b/.test(node.arguments[0]!.getText()))).toEqual([]);
    expect(places(files, (node) => setOfRuns(node) && /\brunInputsWrite\(/.test(node.arguments[0]!.getText()))).toEqual([RESUME, CORRECT]);
    // A function that puts a change together before it writes it names no inputs at all.
    const whole = (node: ts.Node): ts.Node => ts.isSourceFile(node.parent) ? node : whole(node.parent);
    const prepared = (node: ts.Node) => setOfRuns(node) && !ts.isObjectLiteralExpression(node.arguments[0]!) &&
      !/^runInputsWrite\(/.test(node.arguments[0]!.getText());
    expect(places(files, prepared).length).toBeGreaterThan(0);
    expect(places(files, (node) => prepared(node) && /\binputParams\b/.test(whole(node).getText()))).toEqual([]);
    // No statement writes them.
    expect(places(naming(/input_params/), (node) => (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) &&
      /\bSET\b[^;]*\binput_params"?\s*=/i.test(node.getText()))).toEqual([]);
  });

  it("is asked for by the person's two doors alone", () => {
    const NAME = "approveReviewTaskInternal";
    /** How a module uses the approval: the eighth argument of each call as written, or the kind of any other use. */
    const uses = (file: string, name = NAME) => {
      const found: string[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isIdentifier(node) && node.text === name) {
          const callee = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
          const call = callee.parent;
          if (ts.isCallExpression(call) && call.expression === callee) {
            found.push(call.arguments.some(ts.isSpreadElement) ? "spread" : call.arguments[7]?.getText() ?? "none");
          } else if (!((ts.isImportSpecifier(node.parent) || ts.isExportSpecifier(node.parent)) && !node.parent.propertyName)) {
            found.push(ts.SyntaxKind[node.parent.kind]!);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(ts.createSourceFile(file, sources.find((source) => source.file === file)!.text, ts.ScriptTarget.Latest, true));
      return found;
    };
    const modules = naming(/\bapproveReviewTaskInternal\b/);
    expect(Object.fromEntries(modules.map((file) => [file, uses(file)]).filter(([, found]) => found!.length > 0))).toEqual({
      "packages/agents/src/actions.ts": ['"person"'],
      "packages/agents/src/agent-hitl-screen-submit.ts": ['"person"'],
      "packages/agents/src/mcp/handlers.ts": ["none"],
      "packages/agents/src/review-task-actions.ts": ["FunctionDeclaration"],
      "src/app/api/a2a/resume/route.ts": ["none"],
      // The lent Continue loads the function and calls it under another name.
      "src/lib/lifecycle/lent-action-mcp.ts": ["PropertyAccessExpression"],
    });
    expect(uses("src/lib/lifecycle/lent-action-mcp.ts", "approve").filter((use) => use !== "VariableDeclaration")).toEqual(["none"]);
  });
});
