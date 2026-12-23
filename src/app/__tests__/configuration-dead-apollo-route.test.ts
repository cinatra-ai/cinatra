// cinatra#4519. The old Apollo address under configuration redirected to an
// address that answers not found: the Apollo connector ships no settings page.
// The redirect route and the shell title for the two addresses were removed.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const APP_DIR = resolve(__dirname, "..");

// Visits every node of the syntax tree of a file under `src`.
function visitSource(file: string, visit: (node: ts.Node) => void) {
  const path = resolve(APP_DIR, "..", file);
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const walk = (node: ts.Node) => {
    visit(node);
    ts.forEachChild(node, walk);
  };
  walk(source);
}

// Every /configuration path the shell's title list matches on.
function titlePaths(): string[] {
  const paths: string[] = [];
  visitSource("components/app-shell.tsx", (node) => {
    if (
      ts.isStringLiteralLike(node) &&
      node.text.startsWith("/configuration/") &&
      ts.findAncestor(
        node,
        (parent) => ts.isVariableDeclaration(parent) && parent.name.getText() === "pageHeaders",
      )
    ) {
      paths.push(node.text);
    }
  });
  return paths;
}

// The slugs of /configuration/llm/<slug> that are sent on to another page: by
// the route's own `apiSlug === "..."` branches, or by a registry case that
// returns the connector setup redirect.
function redirectedLlmSlugs(): Set<string> {
  const slugs = new Set<string>();
  visitSource("app/configuration/llm/[apiSlug]/page.tsx", (node) => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
      node.left.getText() === "apiSlug" &&
      ts.isStringLiteralLike(node.right)
    ) {
      slugs.add(node.right.text);
    }
  });
  visitSource("app/plugins-registry.tsx", (node) => {
    if (
      ts.isCaseClause(node) &&
      ts.isStringLiteralLike(node.expression) &&
      node.statements.some(
        (statement) =>
          ts.isReturnStatement(statement) &&
          statement.expression?.getText().startsWith("redirectToConnectorSetup("),
      )
    ) {
      slugs.add(node.expression.text);
    }
  });
  return slugs;
}

describe("configuration: the dead Apollo addresses stay removed", () => {
  const paths = titlePaths();
  const redirected = redirectedLlmSlugs();
  const isServed = (path: string) => {
    if (existsSync(resolve(APP_DIR, `.${path}`, "page.tsx"))) return true;
    const slug = /^\/configuration\/llm\/([^/]+)$/.exec(path)?.[1];
    return slug !== undefined && redirected.has(slug);
  };

  it("has no route folder for the old Apollo address", () => {
    expect(existsSync(resolve(APP_DIR, "configuration/apps/apollo"))).toBe(false);
  });

  it("reads the live title paths", () => {
    expect(paths).toEqual(
      expect.arrayContaining(["/configuration/llm/gmail", "/configuration/apps/gmail"]),
    );
  });

  it("gives a shell title to no configuration path that no page serves", () => {
    expect(paths.filter((path) => !isServed(path))).toEqual([]);
  });
});
