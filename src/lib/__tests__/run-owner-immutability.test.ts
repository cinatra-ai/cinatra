// cinatra#7661 — run ownership and limits are fixed at creation.
// red-first-pin: checks run updates separately from template updates
// red-first-pin: keeps the owner and limit out of agent_runs updates

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

function runUpdatePayloads(source: string): string[] {
  const file = ts.createSourceFile("writer.ts", source, ts.ScriptTarget.Latest);
  const payloads: string[] = [];

  function calls(node: ts.Node, method: string): node is ts.CallExpression & { expression: ts.PropertyAccessExpression } {
    return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === method;
  }

  function visit(node: ts.Node) {
    if (calls(node, "set")) {
      const update = node.expression.expression;
      if (calls(update, "update") && update.arguments.length === 1 && update.arguments[0].getText(file) === "agentRuns") {
        for (const arg of node.arguments) payloads.push(arg.getText(file));
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(file);
  return payloads;
}

describe("run ownership is immutable", () => {
  it("checks run updates separately from template updates", () => {
    const source = "db.update(agentTemplates).set({ ownerId }).where(filter); db.update(agentRuns).set({ limitId })";
    expect(runUpdatePayloads(source)).toEqual(["{ limitId }"]);
  });

  it("keeps the owner and limit out of agent_runs updates", () => {
    const dir = "packages/agents/src";
    const files = readdirSync(dir).filter((name) => name.endsWith(".ts"));
    const writers = [...files.map((name) => join(dir, name)), "src/lib/drizzle-store.ts"];
    const column = /\b(?:ownerLevel|ownerId|limitLevel|limitId|owner_level|owner_id|limit_level|limit_id)\b/;
    let count = 0;
    for (const file of writers) {
      for (const payload of runUpdatePayloads(readFileSync(file, "utf8"))) {
        count++;
        expect(payload, file).not.toMatch(column);
      }
    }
    expect(count).toBeGreaterThan(10);
  });
});
