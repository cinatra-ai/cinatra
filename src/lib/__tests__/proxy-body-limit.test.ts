// @vitest-environment node
/**
 * The proxy and the request bodies (cinatra#7212).
 *
 * When the proxy runs for an address, Next.js keeps a copy of the request body
 * for it and cuts that copy, WITHOUT an error, at
 * `experimental.proxyClientMaxBodySize` (10 MB by default). The route handler
 * then reads the cut body. A route that accepts more must therefore stand
 * outside the proxy's matcher.
 *
 * The limits are read from the route files, not from a list kept here: every
 * constant or property of a route file whose name says it is a byte count, and
 * every such constant a route file imports.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { config, proxy } from "../../proxy";

const SRC = path.resolve(__dirname, "../..");
const APP = path.join(SRC, "app");
const BYTE_NAME = /bytes|size/i;

let proxyLimit = 0;
let proxyRunsFor: (address: string) => boolean = () => true;

beforeAll(async () => {
  // Next's testing entry expects the global its own server sets.
  (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage ??= AsyncLocalStorage;
  const { unstable_doesMiddlewareMatch } = await import("next/experimental/testing/server");
  proxyRunsFor = (url) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
  const { defaultConfig } = await import("next/dist/server/config-shared");
  proxyLimit = Number(defaultConfig.experimental?.proxyClientMaxBodySize);
});

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
}

/** The value of a number written as a literal, a product, a sum or a shift. */
function numberOf(node: ts.Expression): number | null {
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return numberOf(node.expression);
  if (!ts.isBinaryExpression(node)) return null;
  const left = numberOf(node.left);
  const right = numberOf(node.right);
  if (left === null || right === null) return null;
  switch (node.operatorToken.kind) {
    case ts.SyntaxKind.AsteriskToken:
      return left * right;
    case ts.SyntaxKind.PlusToken:
      return left + right;
    case ts.SyntaxKind.LessThanLessThanToken:
      return left * 2 ** right;
    default:
      return null;
  }
}

type Limit = { name: string; bytes: number };

const CONSTANT = /^[A-Z][A-Z0-9_]*$/;

function limitsDeclaredIn(source: ts.SourceFile): Limit[] {
  const found: Limit[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) &&
      node.initializer &&
      BYTE_NAME.test(node.name.getText(source))
    ) {
      const bytes = numberOf(node.initializer);
      if (bytes !== null) found.push({ name: node.name.getText(source), bytes });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function fileOfImport(from: string, specifier: string): string | null {
  const base = specifier.startsWith("@/")
    ? path.join(SRC, specifier.slice(2))
    : specifier.startsWith(".")
      ? path.resolve(path.dirname(from), specifier)
      : null;
  if (!base) return null;
  return (
    [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((file) => fs.existsSync(file)) ??
    null
  );
}

function constantsOf(source: ts.SourceFile): string[] {
  return source.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => statement.declarationList.declarations)
    .map((declaration) => declaration.name.getText(source))
    .filter((name) => CONSTANT.test(name));
}

/** Byte limits a route file imports; `unread` names every byte constant, its own
 *  or imported, whose number cannot be read here. */
function limitsImportedBy(file: string, source: ts.SourceFile): { limits: Limit[]; unread: string[] } {
  const limits: Limit[] = [];
  const own = limitsDeclaredIn(source).map((entry) => entry.name);
  const unread = constantsOf(source).filter((name) => BYTE_NAME.test(name) && !own.includes(name));
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const name = (element.propertyName ?? element.name).text;
      if (!CONSTANT.test(name) || !BYTE_NAME.test(name)) continue;
      const target = fileOfImport(file, statement.moduleSpecifier.text);
      const limit = target && limitsDeclaredIn(parse(target)).find((entry) => entry.name === name);
      if (limit) limits.push(limit);
      else unread.push(name);
    }
  }
  return { limits, unread };
}

function routeFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : routeFiles(full);
    return /^route\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** A sample address of a route file; a dynamic segment becomes `x`. */
function addressOf(file: string): string {
  const segments = path
    .relative(APP, path.dirname(file))
    .split(path.sep)
    .filter((segment) => segment && !/^\(.*\)$/.test(segment))
    .map((segment) => (segment.startsWith("[") ? "x" : segment));
  return `/${segments.join("/")}`;
}

const routes = routeFiles(APP).map((file) => {
  const source = parse(file);
  const imported = limitsImportedBy(file, source);
  return {
    address: addressOf(file),
    limits: [...limitsDeclaredIn(source), ...imported.limits],
    unread: imported.unread,
  };
});

/** The addresses the matcher leaves out by name, read from the matcher itself. */
const leftOut = [...config.matcher.join("|").matchAll(/(?<=[!|])api\/[^|$]+(?=\$)/g)].map(
  ([address]) => `/${address}`,
);

describe("request bodies and the proxy (cinatra#7212)", () => {
  it("reads the limit of the proxy and the limits of the routes", () => {
    expect(proxyLimit).toBe(10 * 1024 * 1024);
    // A value of its own in the configuration would make the default read here wrong.
    expect(fs.readFileSync(path.resolve(SRC, "../next.config.ts"), "utf8")).not.toMatch(
      /(proxy|middleware)ClientMaxBodySize/,
    );
    expect(routes.flatMap((route) => route.unread.map((name) => `${route.address}: ${name}`))).toEqual([]);
    expect(routes.find((route) => route.address === "/api/artifacts/upload")?.limits).toContainEqual({
      name: "MAX_UPLOAD_BYTES",
      bytes: 50 * 1024 * 1024,
    });
  });

  it("runs the proxy for no route that accepts more than the proxy lets through", () => {
    const cut = routes.flatMap((route) =>
      route.limits
        .filter((limit) => limit.bytes > proxyLimit && proxyRunsFor(route.address))
        .map((limit) => `${route.address}: ${limit.name} = ${limit.bytes}`),
    );
    expect(cut).toEqual([]);
  });

  it("leaves out exactly the named addresses, with or without a query", () => {
    expect(leftOut).toEqual(["/api/artifacts/upload", "/api/cli/extensions/submit"]);
    for (const address of leftOut) {
      expect(proxyRunsFor(address)).toBe(false);
      expect(proxyRunsFor(`${address}?x=1`)).toBe(false);
      expect(proxyRunsFor(`${address}/x`)).toBe(true);
      expect(proxyRunsFor(`${address}s`)).toBe(true);
      expect(proxyRunsFor(`/x${address}`)).toBe(true);
    }
    for (const address of ["/", "/chat", "/api/cli/agents/import", "/api/artifacts/x/edit"]) {
      expect(proxyRunsFor(address)).toBe(true);
    }
  });

  it("leaves out only addresses the guard passes on untouched", async () => {
    expect(leftOut.length).toBeGreaterThan(0);
    for (const address of leftOut) {
      for (const method of ["GET", "POST"]) {
        const answer = await proxy(new NextRequest(`http://localhost:3000${address}`, { method }));
        expect([address, method, answer.status, [...answer.headers]]).toEqual([
          address,
          method,
          200,
          [["x-middleware-next", "1"]],
        ]);
      }
    }
  });
});
