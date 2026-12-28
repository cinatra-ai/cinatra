/**
 * cinatra#7458 — which doors may record a setup answer as the person's own. Only the signed-in person's Continue and the
 * website widget's Continue do. A start that brings its inputs (the run tool, the chat's named start, another service, a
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
  it("is written by the resume of the setup form alone", () => {
    // red-first-expect: the only modules that name the record
    expect(naming(/personAnsweredInputs|person_answered_inputs/), "the only modules that name the record").toEqual([
      "packages/agents/src/resume-run-from-setup-approval.ts",
      "packages/agents/src/run-action-decision-consumption.ts",
      "packages/agents/src/schema.ts",
      "src/lib/agent-run-created-at-schema.ts",
    ]);
    expect(naming(/personAnswers:/)).toEqual([
      "packages/agents/src/review-task-actions.ts",
      "packages/agents/src/run-action-decision-consumption.ts",
    ]);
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
