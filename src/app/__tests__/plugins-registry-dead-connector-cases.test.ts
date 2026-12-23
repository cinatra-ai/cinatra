// cinatra#4519. Two connector branches of the plugins registry could not change
// what a request got and were removed. One loaded a settings-page module that
// its connector no longer ships, so it answered the same as the default branch.
// The other sat behind a redirect that the `[apiSlug]` route makes before it
// calls the registry. Both connectors are served by the generic connector
// setup route.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const source = readFileSync(resolve(__dirname, "../plugins-registry.tsx"), "utf8");

// Every string label of every switch case in the file, read from the syntax
// tree, so the quote style and the spacing of a label do not matter.
function switchCaseLabels(code: string): string[] {
  const file = ts.createSourceFile(
    "plugins-registry.tsx",
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const labels: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCaseClause(node) && ts.isStringLiteralLike(node.expression)) {
      labels.push(node.expression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return labels;
}

describe("plugins registry: the dead connector branches stay removed", () => {
  const labels = switchCaseLabels(source);

  it("reads the live switch cases", () => {
    expect(labels).toEqual(expect.arrayContaining(["github", "gmail", "youtube"]));
  });

  it.each(["apollo", "drupal"])("has no switch case for %s", (slug) => {
    expect(labels).not.toContain(slug);
  });

  it.each(["apollo-connector", "drupal-mcp-connector"])("does not name %s", (name) => {
    expect(source).not.toContain(name);
  });
});
