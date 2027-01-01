// cinatra#4519. The connector branches of the plugins registry were removed: a
// connector's setup page is served by the generic connector setup route. One
// branch stays, because the Email page still links to its address.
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

  it("keeps the Email page redirect", () => {
    expect(labels).toContain("gmail");
  });

  it.each(["apollo", "drupal", "github", "youtube"])("has no switch case for %s", (slug) => {
    expect(labels).not.toContain(slug);
  });

  it.each(["apollo-connector", "drupal-mcp-connector", "github-connector", "youtube-connector"])(
    "does not name %s",
    (name) => {
      expect(source).not.toContain(name);
    },
  );
});
